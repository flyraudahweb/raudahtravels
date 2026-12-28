import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import { getAuth } from "@clerk/express";
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { accountPhone, rolloutStart } from "../lib/accountPhone";
import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";

const router = Router();
async function actor(req: Request) {
  const id = getAuth(req).userId;
  return id ? activeBookingProfile(id) : null;
}
// Serialize opt-outs with new requests across signup and package cases.
const phoneLock = (phone: string) => sql`SELECT pg_advisory_xact_lock(hashtextextended(${"callback:" + phone}, 0))`;
const completed = sql`EXISTS (SELECT 1 FROM bookings b WHERE b.user_id=f.profile_id
  AND (f.package_id IS NULL OR b.package_id=f.package_id)
  AND b.created_at::timestamptz >= f.consent_at)`;
const actionable = sql`f.outcome IS NULL AND f.due_at <= now()
  AND f.activity_at > now()-interval '30 days'
  AND NOT ${completed}
  AND (f.profile_id IS NULL OR EXISTS (SELECT 1 FROM profiles p WHERE p.id=f.profile_id
    AND p.account_status='active' AND p.role='user' AND p.phone=f.phone))`;

// Cleanup is independent of booking transactions. Never block checkout on the support queue.
export async function pruneFollowups() {
  if (rolloutStart() === null) return;
  await db.execute(
    sql`DELETE FROM package_followups WHERE activity_at < now()-interval '30 days'`,
  );
  await db.execute(sql`UPDATE package_followups f SET outcome='completed',note='',revision=revision+1
    WHERE f.outcome IS NULL AND ${completed}`);
}

router.get("/config", (_req, res) => {
  res
    .set("Cache-Control", "no-store")
    .json({ enabled: rolloutStart() !== null });
});
router.use((_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if (rolloutStart() === null) return res.sendStatus(404);
  return next();
});

router.post("/callback", async (req, res) => {
  const phone = accountPhone(req.body?.phone);
  const signup = req.body?.reason === "signup";
  const pkg = signup ? null : req.body?.packageId;
  if (
    !phone ||
    req.body?.consent !== true ||
    (!signup && (typeof pkg !== "string" || !pkg || pkg.length > 128))
  )
    return res
      .status(400)
      .json({
        error: "Enter a valid number and confirm that we can call you.",
      });
  // No account lookup by phone. Return the same result for repeat requests.
  await db.transaction(async tx => {
    await tx.execute(phoneLock(phone));
    await tx.execute(sql`INSERT INTO package_followups AS f(id,package_id,phone,step,due_at)
    SELECT ${randomUUID()},${pkg},${phone},${signup ? 0 : 1},now()
    WHERE (${signup} OR EXISTS (SELECT 1 FROM packages WHERE id=${pkg} AND is_active AND status='active'))
    AND NOT EXISTS (SELECT 1 FROM package_followups WHERE phone=${phone} AND outcome='declined')
    ON CONFLICT (phone,(coalesce(package_id,''))) WHERE profile_id IS NULL
    DO UPDATE SET owner_id=NULL, note='', outcome=NULL, consent_at=now(), activity_at=now(),
      due_at=now(), revision=f.revision+1 WHERE f.outcome IN ('resolved','completed')`);
  });
  return res.sendStatus(202);
});

router.post("/progress", async (req, res) => {
  const user = await actor(req);
  if (user?.role !== "user") return res.sendStatus(403);
  const { packageId = null, step, consent } = req.body ?? {};
  if (
    !Number.isInteger(step) ||
    step < 0 ||
    step > 5 ||
    (step === 0
      ? packageId !== null
      : typeof packageId !== "string" || !packageId || packageId.length > 128)
  )
    return res.sendStatus(400);
  if (consent === false) {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT id FROM profiles WHERE id=${user.id} FOR UPDATE`,
      );
      if (user.phone) await tx.execute(phoneLock(user.phone));
      await tx.execute(sql`UPDATE package_followups SET outcome='declined',note='',activity_at=now(),revision=revision+1
        WHERE profile_id=${user.id} AND outcome IS NULL`);
    });
    return res.sendStatus(204);
  }
  if (consent === true && !accountPhone(user.phone))
    return res
      .status(400)
      .json({ error: "Save a valid number in your profile first." });
  const saved = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM profiles WHERE id=${user.id} FOR UPDATE`,
    );
    if (user.phone) await tx.execute(phoneLock(user.phone));
    if (consent !== true)
      await tx.execute(sql`UPDATE package_followups f SET outcome='completed',revision=revision+1
      WHERE f.profile_id=${user.id} AND f.outcome IS NULL AND ${completed}`);
    const result = await tx.execute(sql`
      INSERT INTO package_followups AS f (id,profile_id,package_id,phone,step,due_at)
      SELECT ${randomUUID()},p.id,${packageId},p.phone,${step},now()+interval '30 minutes' FROM profiles p
      WHERE p.id=${user.id} AND p.phone=${user.phone} AND p.role='user' AND p.account_status='active'
        AND NOT EXISTS (SELECT 1 FROM package_followups WHERE phone=p.phone AND outcome='declined')
        AND (${packageId}::text IS NULL OR EXISTS (SELECT 1 FROM packages WHERE id=${packageId} AND status='active' AND is_active))
        AND (${consent === true} OR EXISTS (SELECT 1 FROM package_followups x
          WHERE x.profile_id=p.id AND x.phone=p.phone AND x.outcome IS NULL
            AND (x.package_id IS NULL OR x.package_id=${packageId}) AND x.activity_at>now()-interval '30 days'))
      ON CONFLICT (profile_id,(coalesce(package_id,''))) WHERE profile_id IS NOT NULL
      DO UPDATE SET step=greatest(f.step,excluded.step), activity_at=now(),
        due_at=greatest(f.due_at,excluded.due_at),revision=f.revision+1
      WHERE f.outcome IS NULL AND f.phone=excluded.phone
      RETURNING id`);
    if (packageId && result.rows.length)
      await tx.execute(sql`UPDATE package_followups SET outcome='completed',revision=revision+1
      WHERE profile_id=${user.id} AND package_id IS NULL AND outcome IS NULL`);
    return result.rows.length > 0;
  });
  if (!saved && consent === true)
    return res
      .status(409)
      .json({
        error: "Please contact our support desk directly for this booking.",
      });
  return res.json({ saved });
});

router.get("/", async (req, res) => {
  const staff = await actor(req);
  if (!staff || !(await hasStaffGrant(staff, "support_tickets")))
    return res.sendStatus(403);
  const offset = Math.min(
    100000,
    Math.max(0, parseInt(String(req.query.offset), 10) || 0),
  );
  const { rows } =
    await db.execute(sql`SELECT f.id,f.revision,f.step,f.activity_at AS "lastActive",pkg.name AS package,
    f.profile_id IS NULL AS visitor, f.owner_id IS NOT NULL AS assigned, f.owner_id=${staff.id} AS mine,
    owner.full_name AS owner, CASE WHEN f.owner_id=${staff.id} THEN f.phone END AS phone,
    CASE WHEN f.owner_id=${staff.id} THEN f.note END AS note
    FROM package_followups f LEFT JOIN packages pkg ON pkg.id=f.package_id
    LEFT JOIN profiles owner ON owner.id=f.owner_id WHERE ${actionable}
    ORDER BY f.due_at,f.id LIMIT 16 OFFSET ${offset}`);
  return res.json({ items: rows.slice(0, 15), more: rows.length > 15 });
});

router.patch("/:id", async (req, res) => {
  const staff = await actor(req);
  if (!staff || !(await hasStaffGrant(staff, "support_tickets")))
    return res.sendStatus(403);
  const { action, revision, note = "" } = req.body ?? {};
  if (
    !Number.isSafeInteger(revision) ||
    typeof note !== "string" ||
    note.length > 500 ||
    !["claim", "release", "save", "snooze", "resolved", "declined"].includes(
      action,
    )
  )
    return res.sendStatus(400);
  const claim = action === "claim";
  const release = action === "release";
  const changed = await db.transaction(async tx => {
    const found = await tx.execute(sql`SELECT phone FROM package_followups WHERE id=${req.params.id}`);
    const phone = found.rows[0]?.phone;
    if (typeof phone !== "string") return false;
    await tx.execute(phoneLock(phone));
    const { rows } = await tx.execute(sql`UPDATE package_followups f SET
    owner_id=${release ? null : staff.id},revision=revision+1,
    note=CASE WHEN ${claim || release} THEN note ELSE ${action === "declined" ? "" : note.trim()} END,
    due_at=CASE WHEN ${action === "snooze"} THEN now()+interval '1 day' ELSE due_at END,
    activity_at=CASE WHEN ${action === "declined"} THEN now() ELSE activity_at END,
    outcome=${["declined", "resolved"].includes(action) ? action : null}
    WHERE f.id=${req.params.id} AND f.revision=${revision} AND ${actionable}
    AND ${claim ? sql`f.owner_id IS NULL` : release && staff.role === "super_admin" ? sql`true` : sql`f.owner_id=${staff.id}`}
    RETURNING id`);
    if (rows.length && action === "declined") {
      await tx.execute(sql`UPDATE package_followups SET outcome='declined', activity_at=now(),
        note='', revision=revision+1 WHERE phone=${phone} AND outcome IS NULL`);
    }
    return rows.length > 0;
  });
  if (!changed)
    return res
      .status(409)
      .json({ error: "This case changed. Refresh before calling." });
  return res.sendStatus(204);
});
export default router;
