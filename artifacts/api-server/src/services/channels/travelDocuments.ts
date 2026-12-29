import { and, eq, sql } from "drizzle-orm";
import {
  aiRegistrationSubmissionsTable as submissions,
  bookingsTable as bookings,
  profilesTable as profiles,
  visaApplicationsTable as visas,
} from "@workspace/db";
import { privateDocumentKey } from "../../lib/privateDocuments";
import { hasStaffGrant } from "../../lib/bookingAccess";
import { resolveHoldRecipients } from "../payments/packageHolds";
import type { DbExecutor } from "../payments/channelNotifications";
import type { AiChannel, OutboundReply } from "./ChannelAdapter";

type Request = NonNullable<OutboundReply["travelDocument"]>;
export function travelJobKey(
  request: Request,
  channel: AiChannel,
  recipient: string,
) {
  return [
    "travel_document",
    request.id,
    request.kind,
    request.version,
    channel,
    recipient,
  ].join(":");
}
export async function resolveTravelFile(
  db: DbExecutor,
  channel: AiChannel,
  request: Request,
  options?: { forDispatch?: boolean },
) {
  const actor = await db.query.profilesTable.findFirst({
    where: eq(profiles.id, request.staffId),
  });
  if (
    !actor ||
    actor.accountStatus !== "active" ||
    !["staff", "admin", "super_admin"].includes(actor.role) ||
    !(await hasStaffGrant(actor, "visa_management"))
  )
    return null;
  const visa = await db.query.visaApplicationsTable.findFirst({
    where: eq(visas.id, request.id),
  });
  if (
    !visa ||
    visa.updatedAt.toISOString() !== request.version ||
    (request.kind === "visa" && visa.status !== "approved")
  )
    return null;
  const key = privateDocumentKey(
    request.kind === "visa" ? visa.visaDocumentUrl : visa.ticketDocumentUrl,
    "documents",
  );
  if (
    !key?.startsWith("documents/" + request.kind + "-") ||
    !/\.(pdf|jpg|png)$/.test(key)
  )
    return null;
  const b = await db.query.bookingsTable.findFirst({
    where: eq(bookings.id, visa.bookingId),
  });
  if (
    !b ||
    b.status !== "confirmed" ||
    b.isArchived ||
    !(Number(b.totalPrice) > 0 && Number(b.amountPaid) >= Number(b.totalPrice))
  )
    return null;
  const owner = b.userId
    ? await db.query.profilesTable.findFirst({
        where: eq(profiles.id, b.userId),
      })
    : null;
  const candidates = await resolveHoldRecipients(db, b, owner);
  const origin = b.aiSessionId
    ? await db.query.aiRegistrationSubmissionsTable.findFirst({
        where: and(
          eq(submissions.sessionId, b.aiSessionId),
          eq(submissions.bookingId, b.id),
          eq(submissions.status, "approved"),
        ),
        columns: { snapshot: true },
      })
    : null;
  const snap = origin?.snapshot as
    | { actorRole?: string; agentId?: string; actorProfileId?: string }
    | undefined;
  const matches = candidates.filter((x) => {
    if (x.channel !== channel || x.isOperator || !/^\d+$/.test(x.channelUserId))
      return false;
    if (x.binding)
      return (
        owner?.role === "user" &&
        x.binding === owner.id &&
        owner.accountStatus === "active"
      );
    return (
      x.isOperator === false &&
      !!snap &&
      !snap.agentId &&
      !snap.actorProfileId &&
      (!snap.actorRole || snap.actorRole === "user") &&
      !!b.aiSessionId &&
      x.sessionId === b.aiSessionId
    );
  });
  if (matches.length !== 1) return null;
  const to = matches[0];
  if (channel === "whatsapp") {
    const recent =
      await db.execute(sql`SELECT 1 FROM ai_registration_sessions s JOIN ai_registration_messages m ON m.session_id=s.id
      WHERE s.channel='whatsapp' AND s.channel_user_id=${to.channelUserId} AND m.direction='inbound'
      AND m.created_at::timestamptz>now()-interval '23 hours 55 minutes' LIMIT 1`);
    if (!recent.rows.length) return null;
  }
  // When re-queuing via POST /admin/visa/:id/send-document, release a prior skipped/failed
  // job key so staff can retry once the window reopens, while preserving 409 dedupe for
  // pending or successfully delivered jobs (status = 'completed' AND last_error IS NULL).
  if (!options?.forDispatch) {
    const baseKey = travelJobKey(request, channel, to.channelUserId);
    try {
      await db.execute(sql`
        UPDATE ai_registration_jobs
        SET dedupe_key = ${baseKey} || ':superseded:' || id
        WHERE dedupe_key = ${baseKey}
          AND status IN ('completed', 'failed')
          AND last_error IS NOT NULL
      `);
    } catch {
      // Ignore when ai_registration_jobs table is absent in minimal unit mocks
    }
  }
  return { to, key };
}
