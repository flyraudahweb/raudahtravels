import { preferenceKey, trackDelivery } from "./deliveryStatus";
import { TwilioWhatsAppAdapter } from "./TwilioWhatsAppAdapter";
import { unblockedChannelJob } from "./jobEligibility";
import { getRegistrationConfig } from "../registration/config";
import { workers } from "../workerActivity";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import {
  agentsTable,
  aiRegistrationSessionsTable,
  bookingsTable,
  profilesTable,
} from "@workspace/db";
import { registrationDb as db, registrationTransaction, registrationCommitCheckpoint, afterRegistrationCommit } from "../registration/database";
import { handleInboundMessage } from "../registration/RegistrationAgentService";
import { recordMessage } from "../registration/ConversationService";
import { hasStaffGrant } from "../../lib/bookingAccess";
import { lookupBinding } from "./bookingDelivery";
import { getActiveWhatsAppAdapter } from "./WhatsAppAdapter";
import {
  TelegramAdapter,
  answerCallbackQuery as answerTelegramCallbackQuery,
} from "./TelegramAdapter";
import { UnsupportedMediaError } from "./media";
import type { NormalizedInboundMessage, OutboundReply, AiChannel } from "./ChannelAdapter";
import { logger } from "../../lib/logger";

export const rowsOf = <T>(result: unknown): T[] => (result as { rows?: T[] }).rows ?? [];

/**
 * Produces a safe, short diagnostic error string for `ai_registration_jobs.last_error`
 * while stripping URLs, tokens, SIDs, and credentials.
 */
export function sanitizeQueueError(raw: string): string {
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted]")
    .replace(/\bbot\d+:[A-Za-z0-9_-]+/gi, "bot[redacted]")
    .replace(/\b(?:AC|SK|HX)[a-f0-9]{32}\b/gi, "[sid]")
    .replace(/\b(?:token|secret|password|apikey|api_key|auth)[=:\s]+\S+/gi, "[redacted]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!cleaned) return "Channel processing failed";
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

// Persist before acknowledging the platform. Duplicate retries are harmless.
export async function enqueueInbound(messages: NormalizedInboundMessage[]) {
  await registrationTransaction(async () => {
    for (const sender of [...new Set(messages.map((m) => `${m.channel}:${m.channelUserId}`))].sort()) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${sender}, 0))`);
    }
    for (const msg of messages) {
      const key = `in:${msg.channel}:${msg.channelMessageId}`;
      const exists = rowsOf(await db.execute(sql`SELECT id FROM ai_registration_jobs WHERE dedupe_key = ${key}`));
      if (exists.length) continue;
      const [count] = rowsOf<{ count: string }>(await db.execute(sql`SELECT count(*) FROM ai_registration_jobs
        WHERE channel = ${msg.channel} AND channel_user_id = ${msg.channelUserId} AND direction = 'inbound' AND created_at > now() - interval '1 minute'`));
      const throttled = Number(count.count) >= (await getRegistrationConfig()).rateLimitPerMin;
      await db.execute(sql`INSERT INTO ai_registration_jobs(dedupe_key, direction, channel, channel_user_id, payload, status, completed_at)
        VALUES (${key}, 'inbound', ${msg.channel}, ${msg.channelUserId}, ${JSON.stringify(throttled ? {} : msg)}::jsonb,
          ${throttled ? 'completed' : 'pending'}, ${throttled ? new Date() : null}) ON CONFLICT (dedupe_key) DO NOTHING`);
      // Persist an opt-out even if the normal command is throttled or a media job is stuck.
      // Only a processed, explicit resume command can lift a reminder pause.
      const optOut = msg.type === "text" && /^[/@]?(stop|stop[_-]reminders)$/i.test(msg.text?.trim() ?? "");
      if (optOut) {
        const all = /^[/@]?stop$/i.test(msg.text!.trim());
        await db.execute(sql`INSERT INTO ai_registration_audit(id,event,actor,metadata)
          VALUES (${preferenceKey(msg.channel,msg.channelUserId)}, 'channel_preference','user',
            json_build_object('paused',true,'broadcastsBlocked',${all}::boolean,'stopSequence',
              (SELECT sequence FROM ai_registration_jobs WHERE dedupe_key=${key})))
          ON CONFLICT(id) DO UPDATE SET created_at=now(), metadata=json_build_object(
            'paused',true,'stopSequence',excluded.metadata->>'stopSequence',
            'broadcastsBlocked',${all} OR (ai_registration_audit.metadata->>'broadcastsBlocked')::boolean)`);
      }
      if (throttled) {
        // The sender lock above also serializes notices across workers and webhook retries.
        const recent = rowsOf(await db.execute(sql`SELECT 1 FROM ai_registration_jobs
          WHERE channel = ${msg.channel} AND channel_user_id = ${msg.channelUserId}
            AND direction = 'outbound' AND dedupe_key LIKE 'slow-down:%'
            AND created_at > now() - interval '1 minute' LIMIT 1`));
        if (!recent.length) await enqueueReply(msg.channel, msg.channelUserId, {
          text: optOut ? "Your notification preference is saved. Reminders are paused." : "Too many messages at once. Your latest reply was not processed. Wait one minute, then send /status to check your progress before trying again.",
          suppressButtonMenu: true,
        }, `slow-down:${key}`);
      }
    }
  });
  if (messages.length) afterRegistrationCommit(workers.wakeChat);
}

export async function enqueueReply(channel: AiChannel, userId: string, reply: OutboundReply, dedupeKey: string, sessionId?: string) {
  await db.execute(sql`INSERT INTO ai_registration_jobs(dedupe_key, direction, channel, channel_user_id, payload, session_id)
    VALUES (${dedupeKey}, 'outbound', ${channel}, ${userId}, ${JSON.stringify(reply)}::jsonb, ${sessionId ?? null})
    ON CONFLICT (dedupe_key) DO NOTHING`);
  afterRegistrationCommit(workers.wakeChat);
}

interface Job {
  id: string;
  dedupe_key: string;
  direction: string;
  channel: AiChannel;
  channel_user_id: string;
  session_id: string | null;
  payload: NormalizedInboundMessage & OutboundReply;
  attempts: number;
}

export async function processNextJob(): Promise<boolean> {
  let job: Job | undefined;
  let telegramCallbackQueryId: string | undefined;
  try {
    const processed = await registrationTransaction(async () => {
      // Preserve sender order, even when an earlier message is backing off.
      // Inbound keeps strict HoL behind pending/failed jobs until staff skip/retry,
      // EXCEPT escape commands (/cancel, /human, etc.) may bypass a dead-lettered
      // failed media job so users can always escape or request human help.
      // Outbound only blocks behind pending jobs, and bulk `broadcast:*` jobs
      // never HoL-block transactional replies, payment links, or receipts.
      // Always prioritize live inbound chats and transactional outbound messages
      // ahead of bulk `broadcast:*` jobs so bulk sends never starve active pilgrims.
      [job] = rowsOf<Job>(await db.execute(sql`SELECT j.* FROM ai_registration_jobs j
        WHERE ${unblockedChannelJob} AND j.available_at <= now()
        ORDER BY (COALESCE(j.dedupe_key, '') LIKE 'broadcast:%') ASC, j.sequence ASC FOR UPDATE OF j SKIP LOCKED LIMIT 1`));
      if (!job) return false;
      // Retain the row lock while reversing partial work and scheduling a retry.
      // Otherwise another worker could claim this job between rollback and backoff.
      await db.execute(sql`SAVEPOINT channel_attempt`);
      const discardAttemptCallbacks = registrationCommitCheckpoint();
      let tracker: Awaited<ReturnType<typeof trackDelivery>>;
      try {
        const adapter = job.channel === "whatsapp" ? await getActiveWhatsAppAdapter() : TelegramAdapter;
        if (job.direction === "inbound") {
          let msg = job.payload;
          if (job.channel === "telegram" && msg.callbackQueryId) {
            telegramCallbackQueryId = msg.callbackQueryId;
          }
          try {
            if ((msg.type === "image" || msg.type === "document") && msg.text) {
              const media = await adapter.fetchMedia({ mediaId: msg.text });
              msg = { ...msg, mediaBase64: media.base64, mediaMimeType: media.mimeType };
            }
            const result = await handleInboundMessage(msg);
            if (msg.type === "text" && /^[/@]?resume[_-]reminders$/i.test(msg.text?.trim() ?? "")) {
              await db.execute(sql`UPDATE ai_registration_audit SET
                metadata=(metadata::jsonb || '{"paused":false}'::jsonb)::json
                WHERE id=${preferenceKey(job.channel,job.channel_user_id)}
                  AND (metadata->>'stopSequence')::bigint < (SELECT sequence FROM ai_registration_jobs WHERE id=${job.id})
                  AND EXISTS (SELECT 1 FROM ai_registration_messages WHERE channel_message_id=${msg.channel+":"+msg.channelMessageId}
                    AND lower(body)='/resume_reminders')`);
            }
            if (!result.deduped && result.reply) await enqueueReply(job.channel, job.channel_user_id, result.reply, `reply:${job.id}`, result.session.id);
            await db.execute(sql`UPDATE ai_registration_jobs SET session_id = ${result.session.id} WHERE id = ${job.id}`);
          } catch (err) {
            if (!(err instanceof UnsupportedMediaError)) throw err;
            const [latestSession] = rowsOf<{ id: string; human_takeover: boolean }>(
              await db.execute(sql`
                SELECT id, human_takeover
                FROM ai_registration_sessions
                WHERE channel = ${job.channel} AND channel_user_id = ${job.channel_user_id}
                ORDER BY human_takeover DESC, created_at DESC
                LIMIT 1
              `),
            );
            if (latestSession?.human_takeover) {
              await recordMessage({
                sessionId: latestSession.id,
                direction: "inbound",
                type: msg.type === "document" ? "document" : "image",
                channelMessageId: `${job.channel}:${msg.channelMessageId}`,
                body: "[Unsupported file/media sent]",
                metadata: { unsupportedMedia: true },
              });
              await db.execute(sql`
                UPDATE ai_registration_sessions
                SET needs_assistance = true,
                    last_message_at = now(),
                    updated_at = now()
                WHERE id = ${latestSession.id}
              `);
              await db.execute(sql`UPDATE ai_registration_jobs SET session_id = ${latestSession.id} WHERE id = ${job.id}`);
            } else {
              await enqueueReply(
                job.channel,
                job.channel_user_id,
                { text: process.env.CHANNEL_PAYMENT_CHECKS === "false"
                  ? "Please send a JPEG, PNG, or WebP passport image, maximum 8 MB."
                  : "Send a JPEG, PNG or WebP photo, or a payment receipt PDF, up to 8 MB. For payments you can also type your RDH reference." },
                `reply:${job.id}`,
                latestSession?.id,
              );
              if (latestSession?.id) {
                await db.execute(sql`UPDATE ai_registration_jobs SET session_id = ${latestSession.id} WHERE id = ${job.id}`);
              }
            }
          }
        } else {
          // A STOP already persisted by the webhook takes effect even while an
          // earlier inbound attachment is still backing off. Receipts stay transactional.
          const broadcast = job.dedupe_key.startsWith("broadcast:");
          if (broadcast || job.dedupe_key.startsWith("unpaid_reminder:") || job.dedupe_key.startsWith("package_notice:")) {
            const paused = await db.execute(sql`
              SELECT 1 FROM ai_registration_audit WHERE id=${preferenceKey(job.channel,job.channel_user_id)}
              AND (metadata->>${broadcast ? 'broadcastsBlocked':'paused'}::text)::boolean
              UNION ALL
              SELECT 1 FROM ai_registration_messages m JOIN ai_registration_sessions s ON s.id=m.session_id
                WHERE ${broadcast} AND s.channel=${job.channel} AND s.channel_user_id=${job.channel_user_id}
                AND m.direction='inbound' AND lower(btrim(m.body))='stop'
              LIMIT 1`);
            if (paused.rows.length) {
              await db.execute(sql`UPDATE ai_registration_jobs SET status='completed', payload='{}'::jsonb,
                completed_at=now(),last_error='Skipped by recipient preference' WHERE id=${job.id}`);
              return true;
            }
          }
          // Older queued messages lack an original binding. Never infer one at dispatch.
          if (job.payload.delivery || /^(payment_receipt|paystack_link|journey|booking_expired):/.test(job.dedupe_key)) {
            const {authorizedDelivery}=await import("./bookingDelivery");
            if(!await authorizedDelivery(db,job.channel,job.channel_user_id,job.session_id,job.payload)){
              await db.execute(sql`UPDATE ai_registration_jobs SET status='completed',payload='{}'::jsonb,completed_at=now(),last_error='Outdated booking or recipient' WHERE id=${job.id}`);
              return true;
            }
          }
          if (job.dedupe_key.startsWith("visa-approved:")) {
            if (!(await isAuthorizedVisaAlert(job.channel, job.channel_user_id, job.session_id, job.payload))) {
              await db.execute(sql`UPDATE ai_registration_jobs SET status='completed',payload='{}'::jsonb,completed_at=now(),last_error='Outdated booking or recipient' WHERE id=${job.id}`);
              return true;
            }
          }
          if (job.dedupe_key.startsWith("unpaid_reminder:")) {
            const { prepareReminder } = await import("../payments/packageHolds");
            if (!await prepareReminder(db, job.channel, job.channel_user_id, job.payload)) {
              await db.execute(sql`UPDATE ai_registration_jobs SET status = 'completed', payload = '{}'::jsonb, completed_at = now(), last_error = NULL WHERE id = ${job.id}`);
              return true;
            }
          }
          if (job.dedupe_key.startsWith("package_notice:")) {
            const { currentPackageRecipient } = await import("../payments/packageNotices");
            if (!await currentPackageRecipient(db, job.channel, job.channel_user_id, job.payload)) {
              await db.execute(sql`UPDATE ai_registration_jobs SET status='completed', payload='{}'::jsonb, completed_at=now(), last_error=NULL WHERE id=${job.id}`);
              return true;
            }
          }
          if (job.channel === "whatsapp" && job.payload.packageNotice && !job.payload.twilioContent) {
            const [window] = rowsOf<{ recent: boolean }>(await db.execute(sql`
                SELECT EXISTS(SELECT 1 FROM ai_registration_sessions s JOIN ai_registration_messages m ON m.session_id=s.id
                  WHERE s.channel='whatsapp' AND s.channel_user_id=${job.channel_user_id}
                    AND m.direction='inbound' AND m.created_at::timestamptz > now()-interval '23 hours 55 minutes') AS recent`));
            job.payload.requiresPackageTemplate = !window?.recent;
          }
          tracker = adapter === TwilioWhatsAppAdapter
            ? await trackDelivery(`out:${job.id}`, job.channel_user_id, job.session_id, job.dedupe_key.startsWith("broadcast:"))
            : undefined;
          if (job.payload.travelDocument) {
            const {resolveTravelFile,travelJobKey}=await import("./travelDocuments");
            const file=await resolveTravelFile(db,job.channel,job.payload.travelDocument,{forDispatch:true});
            if(!file || file.to.channelUserId!==job.channel_user_id || job.dedupe_key!==travelJobKey(job.payload.travelDocument,job.channel,job.channel_user_id)){
              await db.execute(sql`UPDATE ai_registration_jobs SET status='completed', payload='{}'::jsonb, completed_at=now(), last_error='Document or recipient changed' WHERE id=${job.id}`);
              return true;
            }
            const {signTravelFile}=await import("../../lib/r2");
            try {
              const link=await signTravelFile(file.key);
              const filename="FlyRaudah-"+job.payload.travelDocument.kind+"."+file.key.split(".").pop();
              await adapter.sendReply(job.channel_user_id,{text:job.payload.text,travelMedia:{link,filename}},tracker);
            } catch { throw new Error("Travel attachment delivery failed"); }
          } else if (tracker) await adapter.sendReply(job.channel_user_id, job.payload, tracker);
          else await adapter.sendReply(job.channel_user_id, job.payload);
          const delivery = tracker ? await tracker.save() : {deliveryStatus:"accepted"};
          if (job.session_id) {
            await recordMessage({
              sessionId: job.session_id,
              direction: "outbound",
              channelMessageId: `out:${job.id}`,
              body: job.payload.text,
              metadata: { sender: "bot", ...delivery, ...(job.payload.travelDocument ? {travelDocument:job.payload.travelDocument} : {}) },
            });
          }
        }
        await db.execute(sql`UPDATE ai_registration_jobs SET status = 'completed', payload = '{}'::jsonb, completed_at = now(), last_error = NULL WHERE id = ${job.id}`);
        return true;
      } catch (error) {
        await db.execute(sql`ROLLBACK TO SAVEPOINT channel_attempt`);
        discardAttemptCallbacks();
        // Never replay already accepted chunks if a later chunk or local save failed.
        if (tracker?.started) {
          await db.execute(sql`UPDATE ai_registration_jobs SET payload='{}'::jsonb WHERE id=${job.id}`);
          return recordFailure(job, new Error("WhatsApp accepted part or all of this message. Check the chat before sending more."), true);
        }
        return recordFailure(job, error);
      }
    });
    return processed;
  } finally {
    if (telegramCallbackQueryId) void answerTelegramCallbackQuery(telegramCallbackQueryId);
  }
}

async function recordFailure(job: Job, err: unknown, stopRetry = false) {
    const dedupeKey = typeof job.dedupe_key === "string" ? job.dedupe_key : "";
    const isBroadcast = dedupeKey.startsWith("broadcast:");
    const isHoldNotice =
      job.direction === "outbound" &&
      (dedupeKey.startsWith("unpaid_reminder:") || dedupeKey.startsWith("booking_expired:"));
    const safeError = err instanceof Error ? sanitizeQueueError(err.message) : "Channel processing failed";
    // Bulk broadcast permanent provider rejections (WhatsApp 24h window 63016/131047,
    // invalid number 131026/21211, Telegram 403 blocked / chat not found) should fail
    // immediately on attempt 1 so they never HoL-block transactional receipts or payment links.
    const isPermanentBroadcastFailure =
      isBroadcast &&
      /\b(?:63016|131047|131026|131030|21211|21614|403)\b|chat not found|bot was blocked|user is deactivated/i.test(
        safeError,
      );
    // Automated 24h-hold reminders/expiry notices are best-effort supplements to email/in-app.
    // When WhatsApp rejects them for being outside the 24h customer-service window (Twilio 63016
    // or Meta 131047), record a terminal skip immediately on attempt 1 without retrying 6 times
    // or escalating the session to needs_assistance / delivery_failed.
    // Transactional payment links and payment receipts must NEVER be silently skipped.
    const isTransactionalPayment =
      dedupeKey.startsWith("paystack_link:") ||
      dedupeKey.startsWith("payment_receipt:") ||
      job.payload.delivery?.kind === "checkout" ||
      job.payload.delivery?.kind === "receipt";
    const isHoldWindowSkip =
      !isTransactionalPayment &&
      (isHoldNotice || !!job.payload.packageNotice) &&
      job.channel === "whatsapp" &&
      /\b(?:63016|131047)\b|outside the allowed window|re-engagement message|Approved WhatsApp utility template unavailable/i.test(safeError);
    if (isHoldWindowSkip) {
      await db.execute(sql`UPDATE ai_registration_jobs SET attempts = attempts + 1, status = 'completed',
        payload = '{}'::jsonb, completed_at = now(), last_error = ${safeError} WHERE id = ${job.id} AND status = 'pending'`);
      logger.warn({ jobId: job.id, skipped: true, error: safeError }, "Booking notice skipped outside WhatsApp window");
      return true;
    }
    const rejectedRecipient = job.direction === "outbound" && (
      (job.channel === "whatsapp" && /\bcode (63015|21610)\b/.test(safeError)) ||
      (job.channel === "telegram" && /Telegram send failed: HTTP 403\b/.test(safeError))
    );
    const failed = stopRetry || isPermanentBroadcastFailure || rejectedRecipient || job.attempts + 1 >= 6;
    await db.execute(sql`UPDATE ai_registration_jobs SET attempts = attempts + 1, status = ${failed ? 'failed' : 'pending'},
      available_at = now() + ${Math.min(300, 2 ** job.attempts)} * interval '1 second', last_error = ${safeError} WHERE id = ${job.id} AND status = 'pending'`);
    if (failed && !isBroadcast) {
      await db.execute(sql`SAVEPOINT flag_failure`);
      try {
        // A delayed failure belongs to the original conversation, even after a restart.
        const target = job.session_id ?? sql`(
          SELECT id FROM ai_registration_sessions
          WHERE channel = ${job.channel} AND channel_user_id = ${job.channel_user_id}
          ORDER BY created_at DESC LIMIT 1
        )`;
        const updatedRows = rowsOf<{ id: string }>(await db.execute(sql`
          UPDATE ai_registration_sessions
          SET needs_assistance = true, assistance_reason = 'delivery_failed',
              assistance_requested_at = COALESCE(assistance_requested_at, now()),
              updated_at = now()
          WHERE id = ${target}
            AND (needs_assistance IS NOT TRUE OR assistance_reason IS NULL)
          RETURNING id
        `));
        // If a brand-new user has no session row yet when an inbound job fails permanently,
        // create an assistance-flagged session so admins see the failure in Channel Desk.
        if (!updatedRows.length && !job.session_id && job.direction === "inbound") {
          const existingSession = rowsOf<{ id: string }>(await db.execute(sql`
            SELECT id FROM ai_registration_sessions
            WHERE channel = ${job.channel} AND channel_user_id = ${job.channel_user_id}
            LIMIT 1
          `));
          if (!existingSession.length) {
            await db.insert(aiRegistrationSessionsTable).values({
              id: randomUUID(),
              channel: job.channel,
              channelUserId: job.channel_user_id,
              status: "collecting",
              currentStep: "awaiting_name",
              collectedData: {},
              missingFields: ["fullName", "phone", "packageId"],
              needsAssistance: true,
              assistanceReason: "delivery_failed",
              assistanceRequestedAt: new Date(),
              expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
            });
          }
        }
      } catch {
        await db.execute(sql`ROLLBACK TO SAVEPOINT flag_failure`);
      }
    }
    logger.warn({ jobId: job.id, failed, error: safeError }, "Channel job failed; see admin queue metrics");
    return true;
}

async function isAuthorizedVisaAlert(
  channel: AiChannel,
  chat: string,
  sessionId: string | null,
  reply: OutboundReply,
): Promise<boolean> {
  const event = reply.packageEvent;
  if (!event?.id || typeof event.binding !== "string" || !sessionId) return false;

  const booking = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, event.id),
  });
  if (!booking || booking.isArchived || booking.status === "cancelled") return false;
  if (booking.aiSessionId !== sessionId) return false;

  const link = await lookupBinding(db, channel, chat);
  const currentBindingSig = link ? `${link.id}:${link.profileId}:${link.role}` : "";
  if (currentBindingSig !== event.binding) return false;

  const role = link?.role ?? "user";
  const session = await db.query.aiRegistrationSessionsTable.findFirst({
    where: and(
      eq(aiRegistrationSessionsTable.id, sessionId),
      eq(aiRegistrationSessionsTable.channel, channel),
      eq(aiRegistrationSessionsTable.channelUserId, chat),
    ),
    columns: { collectedData: true },
  });
  if (!session) return false;
  const data = session.collectedData as {
    actorRole?: string;
    actorProfileId?: string;
  } | null;
  if (
    (data?.actorRole && data.actorRole !== role) ||
    (data?.actorProfileId && data.actorProfileId !== link?.profileId)
  ) {
    return false;
  }

  if (!link) {
    if (booking.agentId) return false;
    if (booking.userId) {
      const owner = await db.query.profilesTable.findFirst({
        where: eq(profilesTable.id, booking.userId),
        columns: { accountStatus: true, role: true },
      });
      if (owner?.accountStatus !== "active" || owner.role !== "user") return false;
    }
    return true;
  }

  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.id, link.profileId),
  });
  if (!profile || profile.accountStatus !== "active") return false;

  if (role === "staff") {
    return (
      profile.id === booking.registeredByStaffId &&
      (await hasStaffGrant(profile, "register_pilgrim", "ai_registrations"))
    );
  }
  if (role === "agent") {
    if (profile.role !== "agent" || !booking.agentId) return false;
    const activeAgent = await db.query.agentsTable.findFirst({
      where: and(
        eq(agentsTable.id, booking.agentId),
        eq(agentsTable.userId, profile.id),
        eq(agentsTable.status, "active"),
      ),
      columns: { id: true },
    });
    return Boolean(activeAgent);
  }
  if (role === "user") {
    if (profile.role !== "user") return false;
    if (booking.userId === profile.id) return true;
    if (booking.userId) {
      const owner = await db.query.profilesTable.findFirst({
        where: eq(profilesTable.id, booking.userId),
        columns: { clerkUserId: true },
      });
      return Boolean(owner?.clerkUserId?.startsWith("walkin-"));
    }
    return true;
  }
  return false;
}

// Each worker owns a transaction. Reserve pool connections for requests and
// services that need a second connection. Keep serial processing as the default.
export function channelConcurrency(raw = process.env.CHANNEL_WORKERS) {
  return raw === "2" ? 2 : 1;
}

export function startChannelWorker() {
  let stopped = false;
  const run = async () => {
    try {
      if (!(await getRegistrationConfig()).enabled) return;
      for (let i = 0; !stopped && i < 10; i++) {
        if (!await processNextJob()) break;
        workers.wakeChat();
      }
    } catch {
      workers.wakeChat();
      logger.error("AI registration queue is unavailable; check database migrations");
    }
  };
  const timers = Array.from({ length: channelConcurrency() }, () => {
    let running = false;
    const tick = async () => {
      if (running || stopped || !workers.chatDue()) return;
      running = true;
      try { await run(); } finally { running = false; }
    };
    const timer = setInterval(tick, 1000);
    timer.unref();
    void tick();
    return timer;
  });
  return () => { stopped = true; timers.forEach(timer => clearInterval(timer)); };
}
