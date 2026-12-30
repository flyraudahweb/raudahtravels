import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { profilesTable } from "./profiles";

const time = (name: string) => timestamp(name, { withTimezone: true });
const emptyList = sql`'{}'::text[]`;

export const documentDepartmentsTable = pgTable("document_departments", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
});

export const documentDepartmentMembersTable = pgTable(
  "document_department_members",
  {
    departmentId: text("department_id")
      .notNull()
      .references(() => documentDepartmentsTable.id),
    profileId: text("profile_id")
      .notNull()
      .references(() => profilesTable.id, { onDelete: "cascade" }),
    permissions: text("permissions").array().notNull().default(emptyList),
  },
  (t) => [primaryKey({ columns: [t.departmentId, t.profileId] })],
);

export const documentLibraryItemsTable = pgTable(
  "document_library_items",
  {
    id: text("id").primaryKey(),
    departmentId: text("department_id")
      .notNull()
      .references(() => documentDepartmentsTable.id),
    parentId: text("parent_id"),
    kind: text("kind", { enum: ["file", "folder"] }).notNull(),
    name: text("name").notNull(),
    category: text("category").notNull().default(""),
    notes: text("notes").notNull().default(""),
    tags: text("tags").array().notNull().default(emptyList),
    bookingKind: text("booking_kind", { enum: ["package", "ota"] }),
    bookingId: text("booking_id"),
    reference: text("reference"),
    customerId: text("customer_id"),
    paymentId: text("payment_id"),
    passenger: text("passenger"),
    version: integer("version").notNull().default(0),
    uploadedBy: text("uploaded_by").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
    updatedAt: time("updated_at").notNull().defaultNow(),
    deletedAt: time("deleted_at"),
    purgeStartedAt: time("purge_started_at"),
  },
  (t) => [
    unique("document_library_items_department_id_id_key").on(
      t.departmentId,
      t.id,
    ),
    foreignKey({
      name: "document_library_items_department_id_parent_id_fkey",
      columns: [t.departmentId, t.parentId],
      foreignColumns: [t.departmentId, t.id],
    }),
    check(
      "document_library_items_kind_check",
      sql`${t.kind} IN ('file','folder')`,
    ),
    check(
      "document_library_items_booking_kind_check",
      sql`${t.bookingKind} IN ('package','ota')`,
    ),
    check(
      "document_library_items_check",
      sql`(${t.kind}='folder' AND ${t.version}=0) OR (${t.kind}='file' AND ${t.version}>0)`,
    ),
    check(
      "document_library_items_check1",
      sql`(${t.bookingKind} IS NULL) = (${t.bookingId} IS NULL)`,
    ),
    uniqueIndex("document_live_folder_name")
      .on(
        t.departmentId,
        sql`coalesce(${t.parentId},'')`,
        sql`lower(${t.name})`,
      )
      .where(sql`${t.kind}='folder' AND ${t.deletedAt} IS NULL`),
    index("document_library_location").on(
      t.departmentId,
      t.parentId,
      t.deletedAt,
    ),
    index("document_library_booking").on(t.bookingKind, t.bookingId),
    index("document_library_customer").on(t.customerId),
  ],
);

export const documentLibraryVersionsTable = pgTable(
  "document_library_versions",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => documentLibraryItemsTable.id),
    version: integer("version").notNull(),
    storageKey: text("storage_key").notNull().unique(),
    mime: text("mime").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    uploadedBy: text("uploaded_by").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.version] }),
    check(
      "document_library_versions_size_bytes_check",
      sql`${t.sizeBytes} > 0`,
    ),
  ],
);

export const documentLibrarySharesTable = pgTable(
  "document_library_shares",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => documentLibraryItemsTable.id),
    departmentId: text("department_id")
      .notNull()
      .references(() => documentDepartmentsTable.id),
    download: boolean("download").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.departmentId] })],
);

export const documentLibraryStarsTable = pgTable(
  "document_library_stars",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => documentLibraryItemsTable.id),
    profileId: text("profile_id")
      .notNull()
      .references(() => profilesTable.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.itemId, t.profileId] })],
);

export const documentLibraryActivityTable = pgTable(
  "document_library_activity",
  {
    id: bigint("id", { mode: "bigint" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    departmentId: text("department_id")
      .notNull()
      .references(() => documentDepartmentsTable.id),
    itemId: text("item_id"),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    details: jsonb("details").notNull().default({}),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("document_library_activity_department").on(
      t.departmentId,
      t.id.desc().nullsFirst(),
    ),
  ],
);
