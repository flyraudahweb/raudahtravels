import {
  Router,
  type Request,
  type Response,
  type RequestHandler,
} from "express";
import { getAuth } from "@clerk/express";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import multer from "multer";
import { z } from "zod";
import { activeBookingProfile } from "../lib/bookingAccess";
import { BUCKET_NAME, getFromR2, r2Client, uploadToR2 } from "../lib/r2";
import { logger } from "../lib/logger";

const router = Router();
const prefix = "/admin/document-library";
const permissions = [
  "view",
  "upload",
  "edit",
  "delete",
  "download",
  "folders",
  "share",
  "manage",
] as const;
type Permission = (typeof permissions)[number];
type Actor = { id: string; superAdmin: boolean };
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Store = typeof db | Transaction;
type Item = {
  id: string;
  department_id: string;
  parent_id: string | null;
  kind: "folder" | "file";
  name: string;
  version: number;
  deleted_at: Date | null;
  purge_started_at: Date | null;
};

class LibraryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const accessDenied = () =>
  new LibraryError(403, "You do not have permission for this department.");
const missing = () => new LibraryError(404, "Document or folder unavailable.");
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/);
const name = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[^\x00-\x1f\x7f/\\]+$/);
const metadata = z
  .object({
    category: z.string().trim().max(80).default(""),
    notes: z.string().trim().max(3000).default(""),
    tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
    bookingKind: z.enum(["ota", "package"]).nullable().default(null),
    bookingId: key.nullable().default(null),
    customerId: key.nullable().default(null),
    paymentId: key.nullable().default(null),
    passenger: z.string().trim().max(180).nullable().default(null),
  })
  .refine(
    (value) =>
      Boolean(value.bookingKind) === Boolean(value.bookingId) &&
      (!value.paymentId || Boolean(value.bookingId)) &&
      (!value.passenger || Boolean(value.bookingId)),
    "Select a booking for the passenger or payment.",
  );
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 1,
    fileSize: 12 * 1024 * 1024,
    fields: 1,
    fieldSize: 24 * 1024,
    parts: 3,
  },
}).single("file");

function endpoint(
  handler: (req: Request, res: Response, actor: Actor) => Promise<unknown>,
): RequestHandler {
  return async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const { userId } = getAuth(req);
      if (!userId) throw new LibraryError(401, "Sign in to continue.");
      const profile = await activeBookingProfile(userId);
      if (!profile || !["staff", "admin", "super_admin"].includes(profile.role))
        throw accessDenied();
      if (req.method !== "GET" && req.get("Sec-Fetch-Site") === "cross-site")
        throw accessDenied();
      await handler(req, res, {
        id: profile.id,
        superAdmin: profile.role === "super_admin",
      });
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof LibraryError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      if (
        error instanceof z.ZodError ||
        error instanceof SyntaxError ||
        error instanceof multer.MulterError
      ) {
        res.status(400).json({
          error:
            error instanceof multer.MulterError &&
            error.code === "LIMIT_FILE_SIZE"
              ? "The file limit is 12 MB."
              : "Check the document fields and try again.",
        });
        return;
      }
      if ((error as { cause?: { code?: string } })?.cause?.code === "23505") {
        res
          .status(409)
          .json({ error: "A record with this name already exists here." });
        return;
      }
      logger.warn(
        { code: (error as { cause?: { code?: string } })?.cause?.code },
        "Document library request failed",
      );
      res
        .status(503)
        .json({ error: "The document library is temporarily unavailable." });
    }
  };
}

async function grants(
  store: Store,
  actor: Actor,
  department: string,
  lock = false,
) {
  const record = await store.execute<{
    id: string;
    permissions: Permission[] | null;
  }>(sql`
    SELECT d.id, m.permissions FROM document_departments d
    LEFT JOIN document_department_members m ON m.department_id=d.id AND m.profile_id=${actor.id}
    WHERE d.id=${department} ${lock ? sql`FOR UPDATE OF d` : sql``}
  `);
  if (!record.rows[0]) throw accessDenied();
  // Serialize folder changes and permission revocations. Re-read membership after acquiring the lock.
  if (lock && !actor.superAdmin) return grants(store, actor, department);
  return actor.superAdmin
    ? [...permissions]
    : (record.rows[0].permissions ?? []);
}

async function requireGrant(
  store: Store,
  actor: Actor,
  department: string,
  permission: Permission,
  lock = false,
) {
  const allowed = await grants(store, actor, department, lock);
  if (!allowed.includes(permission)) throw accessDenied();
}

async function audit(
  store: Store,
  actor: Actor,
  department: string,
  item: string | null,
  action: string,
  details = {},
) {
  await store.execute(sql`INSERT INTO document_library_activity (department_id,item_id,actor_id,action,details)
    VALUES (${department},${item},${actor.id},${action},${JSON.stringify(details)}::jsonb)`);
}

async function itemAt(store: Store, id: string, department?: string) {
  const result =
    await store.execute<Item>(sql`SELECT * FROM document_library_items
    WHERE id=${id} ${department ? sql`AND department_id=${department}` : sql``}`);
  if (!result.rows[0]) throw missing();
  return result.rows[0];
}

async function requireFolder(
  store: Store,
  department: string,
  id: string | null,
) {
  if (id === null) return;
  const item = await itemAt(store, id, department);
  if (item.kind !== "folder" || item.deleted_at) throw missing();
}

async function resolveLinks(store: Store, input: z.infer<typeof metadata>) {
  let customer = input.customerId;
  let reference: string | null = null;
  if (input.bookingKind && input.bookingId) {
    const { rows } = await store.execute<{
      customer_id: string | null;
      reference: string | null;
    }>(
      input.bookingKind === "package"
        ? sql`SELECT user_id AS customer_id, reference FROM bookings WHERE id=${input.bookingId}`
        : sql`SELECT p.id AS customer_id, b.reference FROM ota_bookings b
            LEFT JOIN profiles p ON p.clerk_user_id=b.clerk_user_id WHERE b.id=${input.bookingId}`,
    );
    if (!rows[0] || (customer && customer !== rows[0].customer_id))
      throw new LibraryError(400, "The booking does not match this customer.");
    customer = rows[0].customer_id;
    reference = rows[0].reference;
  }
  if (
    customer &&
    !(
      await store.execute(
        sql`SELECT id FROM profiles WHERE id=${customer}`,
      )
    ).rows.length
  )
    throw new LibraryError(400, "Customer unavailable.");
  if (
    input.paymentId &&
    !(
      await store.execute(
        input.bookingKind === "package"
          ? sql`SELECT id FROM payments WHERE id=${input.paymentId} AND booking_id=${input.bookingId}`
          : sql`SELECT id FROM ota_bookings WHERE id=${input.bookingId} AND paid_at IS NOT NULL
            AND (paid_payment_reference=${input.paymentId} OR (paid_payment_reference IS NULL AND reference=${input.paymentId}))`,
      )
    ).rows.length
  )
    throw new LibraryError(400, "The payment does not belong to this booking.");
  if (input.passenger) {
    const normalized = input.passenger.replace(/\s+/g, " ").toLowerCase();
    const { rows } = await store.execute(
      input.bookingKind === "package"
        ? sql`SELECT id FROM bookings WHERE (id=${input.bookingId} OR parent_booking_id=${input.bookingId})
        AND lower(regexp_replace(trim(full_name), '[[:space:]]+', ' ', 'g'))=${normalized}`
        : sql`SELECT b.id FROM ota_bookings b CROSS JOIN LATERAL jsonb_array_elements(b.travellers) t
        WHERE b.id=${input.bookingId} AND lower(regexp_replace(trim(concat_ws(' ', t->>'given_name', t->>'family_name')), '[[:space:]]+', ' ', 'g'))=${normalized}`,
    );
    if (rows.length !== 1)
      throw new LibraryError(
        400,
        "Enter a passenger name that matches one traveller on this booking.",
      );
  }
  return { customer, reference };
}

router.get(
  prefix + "/departments",
  endpoint(async (_req, res, actor) => {
    const rows = await db.execute(sql`SELECT d.id,d.name,
    CASE WHEN ${actor.superAdmin} THEN ${JSON.stringify(permissions)}::jsonb ELSE to_jsonb(m.permissions) END AS permissions
    FROM document_departments d LEFT JOIN document_department_members m ON m.department_id=d.id AND m.profile_id=${actor.id}
    WHERE ${actor.superAdmin} OR m.permissions @> ARRAY['view']::text[] ORDER BY d.name`);
    res.json({ departments: rows.rows, superAdmin: actor.superAdmin });
  }),
);

router.post(
  prefix + "/departments",
  endpoint(async (req, res, actor) => {
    if (!actor.superAdmin) throw accessDenied();
    const departmentName = name.max(80).parse(req.body?.name),
      id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`INSERT INTO document_departments (id,name) VALUES (${id},${departmentName})`,
      );
      await audit(tx, actor, id, null, "department_created");
    });
    res.status(201).json({ id });
  }),
);

router.get(
  prefix + "/:department/members",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    await requireGrant(db, actor, department, "manage");
    const { rows } =
      await db.execute(sql`SELECT p.id,p.full_name,p.email,coalesce(m.permissions,'{}') AS permissions
    FROM profiles p LEFT JOIN document_department_members m ON m.department_id=${department} AND m.profile_id=p.id
    WHERE p.role IN ('staff','admin') AND p.account_status='active' ORDER BY p.full_name,p.id`);
    res.json({ members: rows });
  }),
);

router.get(
  prefix + "/:department/share-targets",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    await requireGrant(db, actor, department, "share");
    const { rows } = await db.execute(
      sql`SELECT id,name FROM document_departments WHERE id<>${department} ORDER BY name`,
    );
    res.json({ departments: rows });
  }),
);

router.put(
  prefix + "/:department/members/:member",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department),
      member = key.parse(req.params.member);
    const next = [
      ...new Set(
        z
          .array(z.enum(permissions))
          .max(permissions.length)
          .parse(req.body?.permissions),
      ),
    ];
    if (next.length && !next.includes("view"))
      throw new LibraryError(
        400,
        "Enable View before assigning other permissions.",
      );
    await db.transaction(async (tx) => {
      const allowed = await grants(tx, actor, department, true);
      if (
        !allowed.includes("manage") ||
        (!actor.superAdmin &&
          (member === actor.id ||
            next.some(
              (value) => value === "manage" || !allowed.includes(value),
            )))
      )
        throw accessDenied();
      const { rows } = await tx.execute<{
        permissions: Permission[];
      }>(sql`SELECT permissions FROM document_department_members
      WHERE department_id=${department} AND profile_id=${member}`);
      if (!actor.superAdmin && rows[0]?.permissions.includes("manage"))
        throw accessDenied();
      const changed =
        await tx.execute(sql`INSERT INTO document_department_members(department_id,profile_id,permissions)
      SELECT ${department},id,ARRAY[${sql.join(
        next.map((value) => sql`${value}`),
        sql`,`,
      )}]::text[] FROM profiles
      WHERE id=${member} AND role IN ('admin','staff') AND account_status='active'
      ON CONFLICT (department_id,profile_id) DO UPDATE SET permissions=excluded.permissions RETURNING profile_id`);
      if (!changed.rows.length) throw missing();
      await audit(
        tx,
        actor,
        department,
        null,
        "department_permissions_updated",
        { member, permissions: next },
      );
    });
    res.json({ ok: true });
  }),
);

router.get(
  prefix + "/:department/items",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    const query = z
      .object({
        parent: key.optional(),
        q: z.string().trim().max(180).optional(),
        view: z
          .enum(["folder", "recent", "starred", "shared", "trash"])
          .default("folder"),
        type: z.enum(["pdf", "image", "document", "folder"]).optional(),
        sort: z
          .enum(["auto", "name", "newest", "updated", "size"])
          .default("auto"),
        after: z.string().date().optional(),
        before: z.string().date().optional(),
        staff: key.optional(),
        bookingKind: z.enum(["ota", "package"]).optional(),
        bookingId: key.optional(),
        customerId: key.optional(),
        paymentId: key.optional(),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      })
      .parse(req.query);
    const allowed = await grants(db, actor, department);
    if (
      !allowed.includes("view") ||
      (query.view === "trash" && !allowed.includes("delete"))
    )
      throw accessDenied();
    const parent = query.parent ?? null;
    await requireFolder(db, department, parent);
    const scope = [
      query.bookingId && sql`i.booking_id=${query.bookingId}`,
      query.bookingKind && sql`i.booking_kind=${query.bookingKind}`,
      query.customerId && sql`i.customer_id=${query.customerId}`,
      query.paymentId && sql`i.payment_id=${query.paymentId}`,
    ].filter(Boolean);
    const rawSearch = query.q?.toLowerCase() ?? "";
    const search = rawSearch.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
    const terms = search ? [...new Set(search.split(" "))] : [];
    const compactSearch = search?.replaceAll(" ", "");
    const nameText = sql`trim(regexp_replace(lower(i.name), '[^[:alnum:]]+', ' ', 'g'))`;
    const searchableText = sql`regexp_replace(lower(concat_ws(' ', i.name, i.reference, i.booking_id,
      i.payment_id, i.passenger, i.category, array_to_string(i.tags,' '), i.notes,
      customer.full_name, uploader.full_name)), '[^[:alnum:]]+', ' ', 'g')`;
    const exactReference = sql`${compactSearch ?? ""} IN (
      regexp_replace(lower(i.reference), '[^[:alnum:]]+', '', 'g'),
      regexp_replace(lower(i.booking_id), '[^[:alnum:]]+', '', 'g'),
      regexp_replace(lower(i.payment_id), '[^[:alnum:]]+', '', 'g')
    )`;
    const relevance = sql`CASE WHEN ${exactReference} OR ${nameText}=${search ?? ""} THEN 0
      WHEN strpos(${nameText}, ${search ?? ""})=1 THEN 1
      WHEN strpos(${nameText}, ${search ?? ""})>0 THEN 2 ELSE 3 END`;
    const sortOrder = {
      auto: search
        ? sql`${relevance}, i.kind DESC, lower(i.name), i.id`
        : query.view === "folder"
          ? sql`i.kind DESC, lower(i.name), i.id`
          : sql`i.updated_at DESC, i.id`,
      name: sql`i.kind DESC, lower(i.name), i.id`,
      newest: sql`i.created_at DESC, i.id`,
      updated: sql`i.updated_at DESC, i.id`,
      size: sql`v.size_bytes DESC NULLS LAST, i.kind DESC, lower(i.name), i.id`,
    }[query.sort];
    const filters = [
      query.view === "shared"
        ? sql`s.department_id IS NOT NULL`
        : sql`i.department_id=${department}`,
      query.view === "trash"
        ? sql`i.deleted_at IS NOT NULL`
        : sql`i.deleted_at IS NULL`,
      query.view === "starred" && sql`fav.profile_id IS NOT NULL`,
      query.view === "recent" && sql`i.kind='file'`,
      query.view === "folder" &&
        !rawSearch &&
        !scope.length &&
        !query.type &&
        !query.staff &&
        !query.after &&
        !query.before &&
        sql`i.parent_id IS NOT DISTINCT FROM ${parent}::text`,
      rawSearch &&
        (terms.length > 0
          ? sql`(${exactReference} OR NOT EXISTS (
          SELECT 1 FROM unnest(ARRAY[${sql.join(
            terms.map((term) => sql`${term}`),
            sql`, `,
          )}]::text[]) AS words(term)
          WHERE strpos(${searchableText}, words.term)=0
        ))`
          : sql`strpos(lower(i.name), ${rawSearch})>0`),
      query.type === "folder" && sql`i.kind='folder'`,
      query.type === "pdf" && sql`v.mime='application/pdf'`,
      query.type === "image" && sql`v.mime LIKE 'image/%'`,
      query.type === "document" &&
        sql`v.mime<>'application/pdf' AND v.mime NOT LIKE 'image/%'`,
      query.after && sql`i.created_at>=${query.after}::date`,
      query.before && sql`i.created_at<${query.before}::date+interval '1 day'`,
      query.staff && sql`i.uploaded_by=${query.staff}`,
      ...scope,
    ].filter(Boolean);
    const withinFolder =
      query.view === "folder" &&
      parent &&
      !scope.length &&
      (rawSearch || query.type || query.staff || query.after || query.before);
    if (withinFolder) filters.push(sql`i.id IN (SELECT id FROM descendants)`);
    const items = await db.execute(sql`${
      withinFolder
        ? sql`WITH RECURSIVE descendants AS (
        SELECT id FROM document_library_items WHERE department_id=${department} AND parent_id=${parent} AND deleted_at IS NULL
        UNION ALL SELECT child.id FROM document_library_items child JOIN descendants d ON child.parent_id=d.id
          WHERE child.department_id=${department} AND child.deleted_at IS NULL
      )`
        : sql``
    }
      SELECT i.*, d.name AS department_name, v.mime,v.size_bytes,
      customer.full_name AS customer_name, uploader.full_name AS uploader_name,
      CASE WHEN i.department_id=${department} THEN p.name END AS parent_name,
      fav.profile_id IS NOT NULL AS starred, s.download AS shared_download
    FROM document_library_items i INNER JOIN document_departments d ON d.id=i.department_id
    LEFT JOIN document_library_versions v ON v.item_id=i.id AND v.version=i.version
    LEFT JOIN document_library_shares s ON s.item_id=i.id AND s.department_id=${department}
    LEFT JOIN document_library_stars fav ON fav.item_id=i.id AND fav.profile_id=${actor.id}
    LEFT JOIN document_library_items p ON p.id=i.parent_id AND p.department_id=i.department_id AND p.deleted_at IS NULL
    LEFT JOIN profiles customer ON customer.id=i.customer_id LEFT JOIN profiles uploader ON uploader.id=i.uploaded_by
    WHERE ${sql.join(filters as ReturnType<typeof sql>[], sql` AND `)}
    ORDER BY ${sortOrder}
    LIMIT 61 OFFSET ${query.offset}`);
    const breadcrumbs = parent
      ? (
          await db.execute(sql`WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, name, 0 AS depth FROM document_library_items WHERE id=${parent}
      UNION ALL SELECT i.id,i.parent_id,i.name,a.depth+1 FROM document_library_items i JOIN ancestors a ON i.id=a.parent_id
    ) SELECT id,name FROM ancestors ORDER BY depth DESC`)
        ).rows
      : [];
    res.json({
      items: items.rows.slice(0, 60),
      hasMore: items.rows.length > 60,
      breadcrumbs,
    });
  }),
);

router.get(
  prefix + "/:department/activity",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    await requireGrant(db, actor, department, "manage");
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .parse(req.query.offset);
    const [events, usage] = await Promise.all([
      db.execute(sql`SELECT a.id::text,a.item_id,a.action,a.details,a.created_at,p.full_name AS actor_name,i.name
      FROM document_library_activity a LEFT JOIN profiles p ON p.id=a.actor_id LEFT JOIN document_library_items i ON i.id=a.item_id
      WHERE a.department_id=${department} ORDER BY a.id DESC LIMIT 61 OFFSET ${offset}`),
      db.execute(sql`SELECT count(DISTINCT i.id)::int AS files,count(v.version)::int AS versions,
      coalesce(sum(v.size_bytes),0)::text AS bytes,coalesce(sum(v.size_bytes) FILTER (WHERE i.deleted_at IS NOT NULL),0)::text AS trash_bytes
      FROM document_library_items i JOIN document_library_versions v ON v.item_id=i.id WHERE i.department_id=${department}`),
    ]);
    res.json({
      events: events.rows.slice(0, 60),
      hasMore: events.rows.length > 60,
      usage: usage.rows[0],
    });
  }),
);

router.get(
  prefix + "/:department/uploaders",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    await requireGrant(db, actor, department, "view");
    const { rows } =
      await db.execute(sql`SELECT DISTINCT p.id, p.full_name AS name
    FROM document_library_items i JOIN profiles p ON p.id=i.uploaded_by
    WHERE i.department_id=${department} ORDER BY name,p.id`);
    res.json({ staff: rows });
  }),
);

router.get(
  prefix + "/:department/folders/:id/info",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    const id = key.parse(req.params.id);
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .parse(req.query.offset);
    const pageSize = 25;
    const info = await db.transaction(async (tx) => {
      await requireGrant(tx, actor, department, "view", true);
      const folder = await itemAt(tx, id, department);
      if (folder.kind !== "folder" || folder.deleted_at) throw missing();
      const totals = await tx.execute<{
        files: number;
        folders: number;
        bytes: string;
      }>(sql`
        WITH RECURSIVE contents AS (
          SELECT id,kind,version FROM document_library_items
          WHERE department_id=${department} AND parent_id=${id} AND deleted_at IS NULL
          UNION ALL SELECT child.id,child.kind,child.version
          FROM document_library_items child JOIN contents parent ON parent.id=child.parent_id
          WHERE child.department_id=${department} AND child.deleted_at IS NULL
        ) SELECT count(*) FILTER (WHERE c.kind='file')::int AS files,
          count(*) FILTER (WHERE c.kind='folder')::int AS folders,
          coalesce(sum(v.size_bytes),0)::text AS bytes
        FROM contents c LEFT JOIN document_library_versions v ON v.item_id=c.id AND v.version=c.version`);
      const children =
        await tx.execute(sql`SELECT i.id,i.name,i.kind,v.size_bytes
        FROM document_library_items i LEFT JOIN document_library_versions v ON v.item_id=i.id AND v.version=i.version
        WHERE i.department_id=${department} AND i.parent_id=${id} AND i.deleted_at IS NULL
        ORDER BY i.kind DESC,lower(i.name),i.id LIMIT ${pageSize + 1} OFFSET ${offset}`);
      return {
        name: folder.name,
        ...totals.rows[0],
        items: children.rows.slice(0, pageSize),
        hasMore: children.rows.length > pageSize,
      };
    });
    res.json(info);
  }),
);

router.get(
  prefix + "/:department/folders",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    await requireGrant(db, actor, department, "view");
    const { rows } = await db.execute(sql`WITH RECURSIVE folders AS (
    SELECT id,name AS path FROM document_library_items WHERE department_id=${department}
      AND parent_id IS NULL AND kind='folder' AND deleted_at IS NULL
    UNION ALL SELECT i.id, f.path || ' / ' || i.name FROM document_library_items i JOIN folders f ON f.id=i.parent_id
      WHERE i.department_id=${department} AND i.kind='folder' AND i.deleted_at IS NULL
  ) SELECT id,path FROM folders ORDER BY lower(path),id`);
    res.json({ folders: rows });
  }),
);

router.post(
  prefix + "/:department/folders",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    const data = z.object({ name, parent: key.nullable() }).parse(req.body);
    const id = randomUUID();
    await db.transaction(async (tx) => {
      await requireGrant(tx, actor, department, "folders", true);
      await requireFolder(tx, department, data.parent);
      await tx.execute(sql`INSERT INTO document_library_items (id,department_id,parent_id,kind,name,uploaded_by)
      VALUES (${id},${department},${data.parent},'folder',${data.name},${actor.id})`);
      await audit(tx, actor, department, id, "folder_created", {
        parent: data.parent,
      });
    });
    res.status(201).json({ id });
  }),
);

function documentType(file: Express.Multer.File) {
  const bytes = file.buffer;
  const extension = file.originalname.split(".").pop()?.toLowerCase();
  if (extension === "pdf" && bytes.subarray(0, 5).toString() === "%PDF-")
    return "application/pdf";
  if (
    extension === "png" &&
    bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a"
  )
    return "image/png";
  if (
    ["jpg", "jpeg"].includes(extension ?? "") &&
    bytes.subarray(0, 3).toString("hex") === "ffd8ff"
  )
    return "image/jpeg";
  if (extension === "txt" || extension === "csv") {
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (decoded && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(decoded))
        return extension === "csv" ? "text/csv" : "text/plain";
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  throw new LibraryError(
    415,
    "Choose a valid PDF, JPEG, PNG, UTF-8 text or CSV file.",
  );
}

const downloadExtensions: Record<string, string[]> = {
  "application/pdf": ["pdf"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/png": ["png"],
  "text/plain": ["txt"],
  "text/csv": ["csv"],
};

function documentDownloadName(name: string, mime: string) {
  const supported = downloadExtensions[mime];
  if (!supported) return name;
  const extensionAt = name.lastIndexOf(".");
  const extension =
    extensionAt > 0 ? name.slice(extensionAt + 1).toLowerCase() : "";
  if (supported.includes(extension)) return name;
  const base = Object.values(downloadExtensions).some((extensions) =>
    extensions.includes(extension),
  )
    ? name.slice(0, extensionAt)
    : name;
  return `${base}.${supported[0]}`;
}

let activeUploads = 0;
router.post(
  [prefix + "/:department/files", prefix + "/:department/files/:id/versions"],
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    const existingId = key.optional().parse(req.params.id);
    await requireGrant(db, actor, department, "upload");
    if (existingId) await requireGrant(db, actor, department, "edit");
    if (activeUploads >= 3)
      throw new LibraryError(429, "Uploads are busy. Try again shortly.");
    activeUploads++;
    try {
      await new Promise<void>((resolve, reject) =>
        upload(req, res, (error) => (error ? reject(error) : resolve())),
      );
      if (!req.file) throw new LibraryError(400, "Choose a file to upload.");
      const file = req.file;
      const mime = documentType(file);
      const input = z
        .object({
          parent: key.nullable().default(null),
          meta: metadata.default(() => metadata.parse({})),
        })
        .parse(JSON.parse(String(req.body?.data ?? "{}")));
      const fileName = name.parse(file.originalname);
      const id = existingId ?? randomUUID();
      const storageKey =
        "document-library/" + department + "/" + id + "/" + randomUUID();
      try {
        await uploadToR2(
          storageKey,
          file.buffer,
          mime,
          undefined,
          AbortSignal.timeout(25000),
        );
        await db.transaction(async (tx) => {
          const allowed = await grants(tx, actor, department, true);
          if (
            !allowed.includes("upload") ||
            (existingId && !allowed.includes("edit"))
          )
            throw accessDenied();
          let version = 1;
          if (existingId) {
            const existing = await itemAt(tx, id, department);
            if (existing.kind !== "file" || existing.deleted_at)
              throw missing();
            version = existing.version + 1;
            await tx.execute(
              sql`UPDATE document_library_items SET version=${version},updated_at=now() WHERE id=${id}`,
            );
            await tx.execute(
              sql`DELETE FROM document_library_shares WHERE item_id=${id}`,
            );
          } else {
            await requireFolder(tx, department, input.parent);
            const meta = input.meta;
            const { customer, reference } = await resolveLinks(tx, meta);
            await tx.execute(sql`INSERT INTO document_library_items
          (id,department_id,parent_id,kind,name,category,notes,tags,booking_kind,booking_id,reference,customer_id,payment_id,passenger,version,uploaded_by)
          VALUES (${id},${department},${input.parent},'file',${fileName},${meta.category},${meta.notes},
            ARRAY[${sql.join(
              meta.tags.map((tag) => sql`${tag}`),
              sql`,`,
            )}]::text[],${meta.bookingKind},${meta.bookingId},${reference},${customer},${meta.paymentId},${meta.passenger},1,${actor.id})`);
          }
          await tx.execute(sql`INSERT INTO document_library_versions (item_id,version,storage_key,mime,size_bytes,uploaded_by)
        VALUES (${id},${version},${storageKey},${mime},${file.size},${actor.id})`);
          await audit(
            tx,
            actor,
            department,
            id,
            existingId ? "version_uploaded" : "document_uploaded",
            { version, bytes: file.size },
          );
        });
      } catch (error) {
        // Check the durable version before cleaning up after an uncertain database commit.
        try {
          if (
            !(
              await db.execute(
                sql`SELECT 1 FROM document_library_versions WHERE storage_key=${storageKey}`,
              )
            ).rows.length
          )
            await r2Client.send(
              new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: storageKey }),
              { abortSignal: AbortSignal.timeout(10000) },
            );
        } catch {
          logger.warn(
            { itemId: id },
            "Document library upload cleanup needs attention",
          );
        }
        throw error;
      }
      res.status(201).json({ id });
    } finally {
      activeUploads--;
    }
  }),
);

const operation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("rename"), name }),
  z.object({ action: z.literal("move"), parent: key.nullable() }),
  z.object({ action: z.literal("metadata"), meta: metadata }),
  z.object({ action: z.enum(["delete", "restore", "star", "unstar"]) }),
  z.object({
    action: z.enum(["share", "unshare"]),
    target: key,
    download: z.boolean().default(false),
  }),
]);

router.post(
  prefix + "/:department/operations",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    const { ids, change } = z
      .object({ ids: z.array(key).min(1).max(50), change: operation })
      .parse(req.body);
    const grant: Permission =
      change.action === "delete" || change.action === "restore"
        ? "delete"
        : change.action === "share" || change.action === "unshare"
          ? "share"
          : change.action === "star" || change.action === "unstar"
            ? "view"
            : "edit";
    const selectedIds = new Set(ids);
    await db.transaction(async (tx) => {
      await requireGrant(tx, actor, department, grant, true);
      const nestedMoves = new Set<string>();
      if (change.action === "move") {
        await requireFolder(tx, department, change.parent);
        if (selectedIds.size > 1) {
          const selected = sql.join(
            [...selectedIds].map((id) => sql`${id}`),
            sql`, `,
          );
          const { rows } = await tx.execute<{ item_id: string }>(sql`
            WITH RECURSIVE ancestors(item_id, parent_id) AS (
              SELECT id,parent_id FROM document_library_items WHERE department_id=${department} AND id IN (${selected})
              UNION ALL SELECT a.item_id,i.parent_id FROM document_library_items i JOIN ancestors a ON i.id=a.parent_id
                WHERE i.department_id=${department}
            ) SELECT DISTINCT item_id FROM ancestors WHERE parent_id IN (${selected})`);
          for (const row of rows) nestedMoves.add(row.item_id);
        }
      }
      for (const id of selectedIds) {
        const item = await itemAt(tx, id, department);
        if (
          change.action === "restore"
            ? !item.deleted_at || item.purge_started_at
            : item.deleted_at
        )
          throw missing();
        // A selected descendant travels with its selected parent folder.
        if (nestedMoves.has(id)) continue;
        switch (change.action) {
          case "rename":
            await tx.execute(
              sql`UPDATE document_library_items SET name=${change.name},updated_at=now() WHERE id=${id}`,
            );
            break;
          case "move": {
            const cycle = await tx.execute(sql`WITH RECURSIVE ancestors AS (
            SELECT id,parent_id FROM document_library_items WHERE id=${change.parent}
            UNION ALL SELECT i.id,i.parent_id FROM document_library_items i JOIN ancestors a ON a.parent_id=i.id
          ) SELECT 1 FROM ancestors WHERE id=${id}`);
            if (cycle.rows.length)
              throw new LibraryError(
                409,
                "A folder cannot move into itself or one of its subfolders.",
              );
            await tx.execute(
              sql`UPDATE document_library_items SET parent_id=${change.parent},updated_at=now() WHERE id=${id}`,
            );
            break;
          }
          case "metadata": {
            if (item.kind !== "file") throw missing();
            const meta = change.meta;
            const { customer, reference } = await resolveLinks(tx, meta);
            await tx.execute(sql`UPDATE document_library_items SET category=${meta.category},notes=${meta.notes},
            tags=ARRAY[${sql.join(
              meta.tags.map((tag) => sql`${tag}`),
              sql`,`,
            )}]::text[],
            booking_kind=${meta.bookingKind},booking_id=${meta.bookingId},reference=${reference},
            customer_id=${customer},payment_id=${meta.paymentId},passenger=${meta.passenger},updated_at=now() WHERE id=${id}`);
            break;
          }
          case "delete":
            if (
              item.kind === "folder" &&
              (
                await tx.execute(
                  sql`SELECT 1 FROM document_library_items WHERE department_id=${department}
                    AND parent_id=${id} AND deleted_at IS NULL
                    AND id NOT IN (${sql.join(
                      [...selectedIds].map((selectedId) => sql`${selectedId}`),
                      sql`, `,
                    )}) LIMIT 1`,
                )
              ).rows.length
            )
              throw new LibraryError(
                409,
                "Select or move every item in the folder before sending it to the recycle bin.",
              );
            await tx.execute(
              sql`UPDATE document_library_items SET deleted_at=now(),updated_at=now() WHERE id=${id}`,
            );
            await tx.execute(
              sql`DELETE FROM document_library_shares WHERE item_id=${id}`,
            );
            break;
          case "restore": {
            const parent = item.parent_id
              ? await itemAt(tx, item.parent_id, department)
              : null;
            const keepParent =
              parent && (!parent.deleted_at || selectedIds.has(parent.id));
            await tx.execute(sql`UPDATE document_library_items SET deleted_at=NULL,updated_at=now(),
            parent_id=${keepParent ? parent.id : null} WHERE id=${id}`);
            break;
          }
          case "star":
            await tx.execute(
              sql`INSERT INTO document_library_stars (item_id,profile_id) VALUES (${id},${actor.id}) ON CONFLICT DO NOTHING`,
            );
            break;
          case "unstar":
            await tx.execute(
              sql`DELETE FROM document_library_stars WHERE item_id=${id} AND profile_id=${actor.id}`,
            );
            break;
          case "share":
          case "unshare":
            if (item.kind !== "file" || change.target === department)
              throw missing();
            if (change.action === "share") {
              if (change.download)
                await requireGrant(tx, actor, department, "download");
              const saved =
                await tx.execute(sql`INSERT INTO document_library_shares(item_id,department_id,download)
              SELECT ${id},id,${change.download} FROM document_departments WHERE id=${change.target}
              ON CONFLICT (item_id,department_id) DO UPDATE SET download=excluded.download RETURNING item_id`);
              if (!saved.rows.length) throw missing();
            } else {
              await tx.execute(
                sql`DELETE FROM document_library_shares WHERE item_id=${id} AND department_id=${change.target}`,
              );
            }
            break;
        }
        await audit(
          tx,
          actor,
          department,
          id,
          change.action,
          change.action === "move"
            ? { from: item.parent_id, to: change.parent }
            : change.action === "rename"
              ? { from: item.name, to: change.name }
              : change.action === "share" || change.action === "unshare"
                ? { target: change.target, download: change.download }
                : {},
        );
      }
    });
    res.json({ ok: true });
  }),
);

router.get(
  prefix + "/:department/files/:id/versions",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department);
    await requireGrant(db, actor, department, "view");
    const item = await itemAt(db, key.parse(req.params.id), department);
    if (item.kind !== "file" || item.deleted_at) throw missing();
    const [versions, shares] = await Promise.all([
      db.execute(sql`SELECT v.version,v.mime,v.size_bytes,v.created_at,p.full_name AS uploader_name
      FROM document_library_versions v LEFT JOIN profiles p ON p.id=v.uploaded_by WHERE v.item_id=${item.id} ORDER BY v.version DESC`),
      db.execute(sql`SELECT d.id,d.name,s.download FROM document_library_shares s
      JOIN document_departments d ON d.id=s.department_id WHERE s.item_id=${item.id} ORDER BY d.name`),
    ]);
    res.json({ versions: versions.rows, shares: shares.rows });
  }),
);

router.delete(
  prefix + "/:department/items/:id",
  endpoint(async (req, res, actor) => {
    if (!actor.superAdmin) throw accessDenied();
    const department = key.parse(req.params.department),
      id = key.parse(req.params.id);
    const objects = await db.transaction(async (tx) => {
      await requireGrant(tx, actor, department, "delete", true);
      const item = await itemAt(tx, id, department);
      const updated =
        await tx.execute(sql`UPDATE document_library_items SET purge_started_at=coalesce(purge_started_at,now())
      WHERE id=${id} AND deleted_at <= now() - interval '30 days' AND NOT EXISTS (
        SELECT 1 FROM document_library_items WHERE parent_id=${id}) RETURNING id`);
      if (!updated.rows.length)
        throw new LibraryError(
          409,
          "Permanent deletion requires an empty folder or file that has been in the recycle bin for 30 days.",
        );
      if (!item.purge_started_at)
        await audit(tx, actor, department, id, "purge_started", {
          name: item.name,
        });
      return (
        await tx.execute<{ storage_key: string }>(
          sql`SELECT storage_key FROM document_library_versions WHERE item_id=${id}`,
        )
      ).rows;
    });
    for (const object of objects) {
      await r2Client.send(
        new DeleteObjectCommand({
          Bucket: BUCKET_NAME,
          Key: object.storage_key,
        }),
        { abortSignal: AbortSignal.timeout(12000) },
      );
    }
    await db.transaction(async (tx) => {
      await requireGrant(tx, actor, department, "delete", true);
      await tx.execute(
        sql`DELETE FROM document_library_versions WHERE item_id=${id}`,
      );
      await tx.execute(
        sql`DELETE FROM document_library_stars WHERE item_id=${id}`,
      );
      const removed = await tx.execute<{ name: string }>(
        sql`DELETE FROM document_library_items WHERE id=${id} AND purge_started_at IS NOT NULL RETURNING name`,
      );
      if (removed.rows[0])
        await audit(tx, actor, department, id, "purged", {
          name: removed.rows[0].name,
        });
    });
    res.json({ ok: true });
  }),
);

router.get(
  prefix + "/:department/files/:id/content",
  endpoint(async (req, res, actor) => {
    const department = key.parse(req.params.department),
      id = key.parse(req.params.id);
    const query = z
      .object({
        version: z.coerce.number().int().min(1).max(2147483647).optional(),
        preview: z.literal("1").optional(),
      })
      .parse(req.query);
    const content = await db.transaction(async (tx) => {
      const allowed = await grants(tx, actor, department, true);
      // A browser preview receives file bytes, so it needs the same grant as a download.
      if (!allowed.includes("view") || !allowed.includes("download"))
        throw accessDenied();
      // A shared item's approval is checked against the source row on every request.
      const result = await tx.execute<{
        name: string;
        department_id: string;
        storage_key: string;
        mime: string;
        size_bytes: number;
      }>(sql`
      SELECT i.name,i.department_id,v.storage_key,v.mime,v.size_bytes
      FROM document_library_items i JOIN document_library_versions v ON v.item_id=i.id
      LEFT JOIN document_library_shares s ON s.item_id=i.id AND s.department_id=${department}
      WHERE i.id=${id} AND i.deleted_at IS NULL AND i.kind='file' AND v.version=coalesce(${query.version ?? null}::int,i.version)
        AND (i.department_id=${department} OR (s.department_id IS NOT NULL AND v.version=i.version AND s.download))
    `);
      const row = result.rows[0];
      if (!row) throw missing();
      await audit(
        tx,
        actor,
        row.department_id,
        id,
        query.preview ? "preview_opened" : "download_requested",
        { throughDepartment: department, version: query.version },
      );
      return row;
    });
    const object = await getFromR2(content.storage_key);
    if (
      !(object.body instanceof Readable) ||
      object.contentLength !== content.size_bytes
    ) {
      (object.body as any)?.destroy?.();
      throw missing();
    }
    res.attachment(documentDownloadName(content.name, content.mime));
    res.type(content.mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Length", content.size_bytes);
    await pipeline(object.body, res);
  }),
);

export default router;
