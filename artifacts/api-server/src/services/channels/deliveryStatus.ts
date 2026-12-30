import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { registrationDb as db, registrationTransaction } from "../registration/database";
import { normalizeWhatsAppDigits } from "../registration/config";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const preferenceKey = (channel:string,user:string) => "preference:"+digest(channel+":"+user);
const progress = ["accepted", "queued", "sending", "sent", "delivered", "read"];
const failed = new Set(["failed", "undelivered", "canceled"]);
type Receipt = { parts: Record<string,string>; recipient: string; broadcast: boolean };

function summarize(parts: Receipt["parts"]) {
  const statuses = Object.values(parts);
  if (statuses.some(s => failed.has(s))) return "failed";
  return progress[Math.min(...statuses.map(s => progress.indexOf(s)))];
}

export type DeliveryTracker = { url: string; accepted: (sid: string) => void };

// The send and callback take the same transaction lock. A fast callback waits
// for commit, even for staff replies that have no queue row.
async function lock(id: string) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"twilio:"+id},0))`);
}

export async function trackDelivery(id: string, recipient: string, sessionId: string | null, broadcast=false) {
  const base = process.env.APP_URL?.replace(/\/+$/, "");
  if (!base || !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) return;
  await lock(id);
  const receipt: Receipt = {parts:{}, recipient:digest(normalizeWhatsAppDigits(recipient)), broadcast};
  let acceptedParts = 0;
  return {
    get started() { return acceptedParts > 0; },
    url: base + "/api/whatsapp/twilio/status?id=" + encodeURIComponent(id),
    accepted(sid: string) {
      acceptedParts++;
      if (/^(SM|MM)[a-f0-9]{32}$/i.test(sid)) receipt.parts[digest(sid)] = "accepted";
    },
    async save() {
      // Without a unique SID per part there is no proof the whole message arrived.
      if (!acceptedParts || Object.keys(receipt.parts).length !== acceptedParts)
        return {deliveryStatus:"accepted"};
      await db.execute(sql`INSERT INTO ai_registration_audit(id, session_id, event, actor, metadata)
        VALUES (${"twilio:"+id}, ${sessionId}, 'delivery_status', 'system', ${JSON.stringify(receipt)}::json)`);
      return {deliveryStatus:"accepted"};
    },
  };
}

// Caller verifies the provider signature and account before entering this transaction.
export async function applyTwilioStatus(id:string, body: Record<string,unknown>) {
  const { MessageSid:sid, MessageStatus:status, To:to } = body;
  if (!/^(out|staff):[a-z0-9_-]{1,100}$/i.test(id) || typeof sid!=="string" || typeof to!=="string" ||
      typeof status!=="string" || !(progress.includes(status) || failed.has(status))) return;
  await registrationTransaction(async () => {
    await lock(id);
    const auditId="twilio:"+id;
    const [row]=(await db.execute(sql`SELECT session_id,metadata FROM ai_registration_audit
      WHERE id=${auditId} AND event='delivery_status' FOR UPDATE`)).rows;
    if (!row) return;
    const receipt=row.metadata as Receipt;
    const key=digest(sid);
    const previous=receipt.parts[key];
    if (!previous || receipt.recipient!==digest(normalizeWhatsAppDigits(to)) || failed.has(previous)) return;
    if (failed.has(status) ? ["delivered","read"].includes(previous) :
        progress.indexOf(status)<=progress.indexOf(previous)) return;
    const alreadyFailed = summarize(receipt.parts)==="failed";
    receipt.parts[key]=status;
    const delivery=summarize(receipt.parts);
    await db.execute(sql`UPDATE ai_registration_audit SET metadata=${JSON.stringify(receipt)}::json WHERE id=${auditId}`);
    if (row.session_id) {
      await db.execute(sql`UPDATE ai_registration_messages SET metadata=(
        COALESCE(metadata::jsonb,'{}'::jsonb) || jsonb_build_object('deliveryStatus',${delivery}::text))::json
        WHERE channel_message_id=${id} AND session_id=${row.session_id} AND direction='outbound'`);
    }
    if (delivery!=="failed" || alreadyFailed) return;
    const code=typeof body.ErrorCode==="string" && /^\d{3,6}$/.test(body.ErrorCode) ? " ("+body.ErrorCode+")" : "";
    // Completed jobs have no replayable payload. Never re-send stale links or documents.
    if (id.startsWith("out:")) {
      await db.execute(sql`UPDATE ai_registration_jobs SET status='failed',
        last_error=${"WhatsApp delivery failed"+code+". Check the chat and send a fresh message if needed."}
        WHERE id=${id.slice(4)} AND direction='outbound' AND channel='whatsapp' AND status='completed'`);
    }
    if (row.session_id && !receipt.broadcast) {
      await db.execute(sql`UPDATE ai_registration_sessions SET needs_assistance=true,
        assistance_reason='delivery_failed', assistance_requested_at=coalesce(assistance_requested_at,now()), updated_at=now()
        WHERE id=${row.session_id} AND (NOT needs_assistance OR assistance_reason IS NULL)`);
    }
  });
}
