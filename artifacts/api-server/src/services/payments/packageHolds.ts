import { flightReviewRequired } from "../registration/packageFlights";
import { packageSid } from "../channels/packageTemplates";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  aiChannelLinksTable,
  agentsTable,
  staffPermissionsTable,
  aiRegistrationSessionsTable,
  bookingsTable as bookings,
  commissionRecordsTable,
  commissionsTable,
  db,
  notificationsTable,
  packagesTable,
  paymentsTable,
  profilesTable,
  visaApplicationsTable,
  walletApprovalsTable,
} from "@workspace/db";
import type { AiChannel } from "../channels/ChannelAdapter";
import { toWhatsAppRecipientDigits } from "../channels/PackageBroadcastService";
import { getRegistrationConfig, resolveWhatsAppProvider } from "../registration/config";
import { sendEmail } from "../../utils/email";
import { logger } from "../../lib/logger";
import { enqueueOutboundJob, type DbExecutor } from "./channelNotifications";
import { packageDependants } from "./packageConfirmation";
import { packageBalanceKobo, probeExpiredPackageCheckouts, retireExpiredPackageCheckouts } from "./packagePaystack";
import { buildChatPackageInfoLines, resolveBookingPackageSummary } from "./packageSummary";

import { holdCountdown, inventoryLine } from "./holdTiming";
import type { OutboundReply } from "../channels/ChannelAdapter";
import { createHash } from "node:crypto";

/** Avoid blasting stale pre-deploy rows older than 7 days past expiry. */
const MAX_CANCEL_NOTIFY_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type BookingRow = typeof bookings.$inferSelect;

interface HoldRecipient {
  channel: AiChannel;
  channelUserId: string;
  sessionId: string | null;
  isOperator?: boolean;
  binding?: string;
}

interface PendingEmailJob {
  to: string;
  subject: string;
  text: string;
  html: string;
  bookingId: string;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []);
}

async function hasTable(tableName: string, executor: DbExecutor): Promise<boolean> {
  const res = await executor.execute(
    sql`SELECT to_regclass(${`public.${tableName}`}) IS NOT NULL AS ok`,
  );
  return Boolean(rowsOf<{ ok: boolean }>(res)[0]?.ok);
}

function formatNgn(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `₦${safe.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

function formatDeadlineWat(date: Date): string {
  try {
    return `${date.toLocaleString("en-NG", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Africa/Lagos",
    })} WAT`;
  } catch {
    return date.toISOString();
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isRealEmail(value: string | null | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || /[<>,;:\x00-\x1f\x7f]|\.internal$/i.test(trimmed) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return false;
  return !/^walkin-.*@raudah\.internal$/i.test(trimmed);
}

function mergeCustomData(
  existing: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return { ...base, ...patch };
}

async function hasPendingManualProof(tx: Transaction, bookingIds: string[]): Promise<boolean> {
  const proof = await tx.query.paymentsTable.findFirst({
    where: and(
      inArray(paymentsTable.bookingId, bookingIds),
      eq(paymentsTable.status, "pending"),
      ne(paymentsTable.method, "paystack"),
      sql`coalesce(nullif(btrim(${paymentsTable.proofUrl}), ''), nullif(btrim(${paymentsTable.proofOfPaymentUrl}), '')) IS NOT NULL`,
      eq(paymentsTable.isArchived, false),
    ),
    columns: { id: true },
  });
  return Boolean(proof);
}

async function hasActiveWalletApproval(tx: Transaction, bookingIds: string[]): Promise<boolean> {
  if (!(await hasTable("wallet_approvals", tx))) return false;
  const open = await tx.query.walletApprovalsTable.findFirst({
    where: and(
      inArray(walletApprovalsTable.bookingId, bookingIds),
      isNull(walletApprovalsTable.revokedAt),
      isNull(walletApprovalsTable.spentAt),
      sql`${walletApprovalsTable.expiresAt} > now()`,
    ),
    columns: { id: true },
  });
  return Boolean(open);
}

export async function resolveHoldRecipients(
  tx: DbExecutor,
  booking: BookingRow,
  profile: { email: string | null; phone: string | null; clerkUserId: string | null; role?: string | null } | null | undefined,
): Promise<HoldRecipient[]> {
  const config = await getRegistrationConfig().catch(() => null);
  const waReady = Boolean(config && resolveWhatsAppProvider(config) !== null);
  const tgReady = Boolean(config && config.telegramBotToken);
  if (!waReady && !tgReady) return [];

  const recipients = new Map<string, HoldRecipient>();
  let pilgrimHasDirectChatSession = false;

  let originPhone: string | undefined;
  if (booking.userId) {
    const active = await tx.query.profilesTable.findFirst({
      where: and(eq(profilesTable.id, booking.userId), eq(profilesTable.accountStatus, "active")),
      columns: { id: true },
    });
    if (!active) return [];
  }
  if (booking.aiSessionId && (await hasTable("ai_registration_sessions", tx))) {
    const session = await tx.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, booking.aiSessionId),
      columns: { id: true, channel: true, channelUserId: true, collectedData: true },
    });
    if (session) {
      if (session.channel === "whatsapp") originPhone = session.channelUserId;
      const cd =
        session.collectedData && typeof session.collectedData === "object"
          ? (session.collectedData as Record<string, unknown>)
          : {};
      const actorRole = typeof cd.actorRole === "string" ? cd.actorRole : null;
      const isOperatorSession = actorRole === "staff" || actorRole === "agent";
      const allowed = session.channel === "whatsapp" ? waReady : tgReady;
      // Re-read both the binding and current permissions. A chat ID or
      // matching role alone does not establish ownership of this booking.
      const link = await tx.query.aiChannelLinksTable.findFirst({
        where: and(eq(aiChannelLinksTable.channel, session.channel),
          eq(aiChannelLinksTable.channelUserId, session.channelUserId)),
      });
      const expected = cd.actorProfileId || (actorRole === "staff" ? booking.registeredByStaffId : null);
      let authorized = !isOperatorSession && !expected && !link;
      if (link && (expected ? link.profileId === expected : !isOperatorSession && link.profileId === booking.userId)) {
        const active = await tx.query.profilesTable.findFirst({
          where: and(eq(profilesTable.id, link.profileId), eq(profilesTable.accountStatus, "active")),
          columns: { role: true },
        });
        if (actorRole === "staff" && link.role === "staff" && active) {
          authorized = ["admin", "super_admin"].includes(active.role) ||
            (active.role === "staff" && !!await tx.query.staffPermissionsTable.findFirst({
              where: and(eq(staffPermissionsTable.userId, link.profileId),
                inArray(staffPermissionsTable.permission, ["register_pilgrim", "ai_registrations"])),
            }));
        } else if (actorRole === "agent" && link.role === "agent" && active?.role === "agent" && booking.agentId) {
          authorized = !!await tx.query.agentsTable.findFirst({
            where: and(eq(agentsTable.userId, link.profileId), eq(agentsTable.id, booking.agentId), eq(agentsTable.status, "active")),
          });
        } else if (!isOperatorSession && link.role === "user") {
          authorized = active?.role === "user" && link.profileId === booking.userId;
        }
      }
      if (allowed && authorized) {
        if (!isOperatorSession) {
          pilgrimHasDirectChatSession = true;
        }
        recipients.set(`${session.channel}:${session.channelUserId}`, {
          channel: session.channel,
          channelUserId: session.channelUserId,
          sessionId: session.id,
          isOperator: isOperatorSession,
          binding: link?.profileId,
        });
      }
    }
  }

  const isPilgrimOwnedProfile = profile?.role === "user";

  if (booking.userId && isPilgrimOwnedProfile && (await hasTable("ai_channel_links", tx))) {
    const links = await tx
      .select({
        channel: aiChannelLinksTable.channel,
        channelUserId: aiChannelLinksTable.channelUserId,
      })
      .from(aiChannelLinksTable)
      .where(and(eq(aiChannelLinksTable.profileId, booking.userId), eq(aiChannelLinksTable.role, "user")));
    for (const link of links) {
      const allowed = link.channel === "whatsapp" ? waReady : tgReady;
      if (!allowed) continue;
      pilgrimHasDirectChatSession = true;
      const key = `${link.channel}:${link.channelUserId}`;
      if (!recipients.has(key)) {
        recipients.set(key, {
          binding: booking.userId,
          channel: link.channel,
          channelUserId: link.channelUserId,
          sessionId: null,
        });
      }
    }
  }

  // Fall back to booking/profile WhatsApp phone whenever the pilgrim does not have their
  // own direct chat session (covers online bookings AND staff/agent-registered chat bookings!)
  if (waReady && !pilgrimHasDirectChatSession) {
    const waDigits =
      toWhatsAppRecipientDigits(booking.phone) ??
      (isPilgrimOwnedProfile ? toWhatsAppRecipientDigits(profile?.phone) : null);
    if (waDigits && waDigits !== originPhone && !recipients.has(`whatsapp:${waDigits}`) &&
        !await tx.query.aiChannelLinksTable.findFirst({
          where: and(eq(aiChannelLinksTable.channel, "whatsapp"), eq(aiChannelLinksTable.channelUserId, waDigits)),
        })) {
      let matchedSessionId: string | null = null;
      if (await hasTable("ai_registration_sessions", tx)) {
        const latestSession = await tx.query.aiRegistrationSessionsTable.findFirst({
          where: and(
            eq(aiRegistrationSessionsTable.channel, "whatsapp"),
            eq(aiRegistrationSessionsTable.channelUserId, waDigits),
          ),
          orderBy: [desc(aiRegistrationSessionsTable.createdAt)],
          columns: { id: true },
        });
        matchedSessionId = latestSession?.id ?? null;
      }
      recipients.set(`whatsapp:${waDigits}`, {
        channel: "whatsapp",
        channelUserId: waDigits,
        sessionId: matchedSessionId,
      });
    }
  }

  return [...recipients.values()];
}

async function resolveActivePaystackUrl(
  tx: DbExecutor,
  bookingId: string,
): Promise<string | null> {
  const activeAttempt = await tx.query.paymentsTable.findFirst({
    where: and(
      eq(paymentsTable.bookingId, bookingId),
      eq(paymentsTable.method, "paystack"),
      eq(paymentsTable.status, "pending"),
      eq(paymentsTable.isArchived, false),
      isNull(paymentsTable.checkoutRetiredAt),
      isNotNull(paymentsTable.checkoutUrl),
    ),
    orderBy: [desc(paymentsTable.createdAt)],
    columns: { checkoutUrl: true, checkoutExpiresAt: true },
  });
  if (!activeAttempt?.checkoutUrl) return null;
  if (
    activeAttempt.checkoutExpiresAt &&
    activeAttempt.checkoutExpiresAt.getTime() <= Date.now()
  ) {
    return null;
  }
  return activeAttempt.checkoutUrl;
}

export function resolveNotificationEmail(
  booking: BookingRow,
  profile: { email: string | null } | null | undefined,
): string | null {
  if (isRealEmail(booking.email)) return booking.email.trim();
  if (isRealEmail(profile?.email)) return profile!.email!.trim();
  return null;
}

// Evaluate the stage with the database clock, including on delayed queue retries.
const until = sql`(${bookings.capacityHoldExpiresAt} - now())`;
// created_at defaults to now() in the database session time zone.
const duration = sql`least(interval '24 hours', ${bookings.capacityHoldExpiresAt} - ${bookings.createdAt}::timestamptz)`;
const stage = sql<string>`CASE WHEN ${until} <= ${duration} / 48 THEN 'final'
  WHEN ${until} <= ${duration} / 8 THEN 'soon' ELSE 'early' END`;
const reminderKey = sql<string>`(floor(extract(epoch from ${bookings.capacityHoldExpiresAt}) * 1000)::bigint::text || ':' || ${stage})`;
const previousKey = sql`(${bookings.customData}->>'unpaidReminderKey')`;
const emailLease = sql`(${bookings.customData}->>'holdEmailAfter')`;

function unpaidEligibility() {
  return and(
    sql`not ${flightReviewRequired()}`,
    eq(bookings.status, "pending"),
    eq(bookings.isArchived, false),
    isNull(bookings.parentBookingId),
    sql`${bookings.totalPrice}::numeric > 0`,
    eq(bookings.amountPaid, "0"),
    isNotNull(bookings.capacityHoldExpiresAt),
    sql`${bookings.capacityHoldExpiresAt} > now()`,
    sql`${until} <= ${duration} / 2`,
    sql`NOT EXISTS (SELECT 1 FROM payments attempt WHERE attempt.booking_id = ${bookings.id}
      AND attempt.method = 'paystack' AND attempt.status IN ('pending','rejected')
      AND attempt.reference IS NOT NULL AND attempt.checkout_retired_at IS NULL
      GROUP BY attempt.booking_id HAVING count(*) > 1 OR bool_or(attempt.is_archived))`,
    sql`NOT EXISTS (SELECT 1 FROM ai_registration_sessions origin
      JOIN ai_registration_sessions review ON review.channel = origin.channel AND review.channel_user_id = origin.channel_user_id
      WHERE origin.id = ${bookings.aiSessionId} AND review.needs_assistance AND review.assistance_reason = 'payment_review')`,
    sql`NOT EXISTS (
      SELECT 1 FROM payments p
      LEFT JOIN bookings child ON child.id = p.booking_id
      WHERE (p.booking_id = ${bookings.id} OR child.parent_booking_id = ${bookings.id})
        AND p.is_archived = false
        AND (
          p.status = 'verified'
          OR (p.status = 'pending' AND p.method <> 'paystack' AND coalesce(nullif(btrim(p.proof_url), ''), nullif(btrim(p.proof_of_payment_url), '')) IS NOT NULL)
        )
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM bookings child
      WHERE child.parent_booking_id = ${bookings.id}
        AND child.is_archived = false
        AND child.status <> 'cancelled'
        AND (child.status <> 'pending' OR child.amount_paid::numeric > 0)
    )`,
  );

}
async function readCurrentHold(executor: DbExecutor, id: string, key: string) {
  const [booking] = await executor.select().from(bookings).where(and(
    unpaidEligibility(), eq(bookings.id, id), sql`${previousKey} = ${key} AND ${reminderKey} = ${key}`,
  ));
  if (!booking?.capacityHoldExpiresAt) return;
  const profile = booking.userId ? await executor.query.profilesTable.findFirst({
    where: eq(profilesTable.id, booking.userId),
    columns: { email: true, phone: true, clerkUserId: true, role: true },
  }) : null;
  return { booking, profile };
}

export async function prepareReminder(executor: DbExecutor, channel: AiChannel, user: string, reply: OutboundReply) {
  const notice = reply.holdReminder;
  if (!notice || process.env.PACKAGE_REMINDERS === "off") return false;
  const current = await readCurrentHold(executor, notice.id, notice.key);
  if (!current) return false;
  const { booking, profile } = current;
  const recipients = await resolveHoldRecipients(executor, booking, profile);
  if (!recipients.some(r => r.channel === channel && r.channelUserId === user && (r.binding ?? null) === notice.binding)) return false;
  if (notice.checkout && notice.checkout !== await resolveActivePaystackUrl(executor, notice.id)) return false;
  const [policy] = rowsOf<{ recent: boolean; preference: string | null; paused: boolean }>(await executor.execute(sql`
    SELECT max(m.created_at)::timestamptz > now() - interval '23 hours 55 minutes' AS recent,
      (array_agg(lower(trim(m.body)) ORDER BY m.created_at DESC) FILTER (
        WHERE lower(trim(m.body)) IN ('stop','/stop_reminders','/resume_reminders')))[1] AS preference,
      bool_or(s.needs_assistance AND s.assistance_reason = 'payment_review') AS paused
    FROM ai_registration_sessions s LEFT JOIN ai_registration_messages m
      ON m.session_id = s.id AND m.direction = 'inbound'
    WHERE s.channel = ${channel} AND s.channel_user_id = ${user}
  `));
  if (policy?.paused || (policy?.preference && policy.preference !== "/resume_reminders")) return false;
  const expiry = booking.capacityHoldExpiresAt!;
  const left = holdCountdown(expiry);
  if (!left) return false;
  const places = await inventoryLine(executor, booking.packageId, booking.packageDateId);
  reply.text = [reply.text, `⏳ ${left} left`, places, "Pause reminders in this chat with /stop_reminders."].filter(Boolean).join("\n");
  if (channel === "whatsapp" && !policy?.recent) {
    const parameters = [booking.reference || booking.id, formatDeadlineWat(expiry)];
    const config = await getRegistrationConfig();
    const provider = resolveWhatsAppProvider(config);
    const sid = process.env.TWILIO_HOLD_REMINDER_SID ||
      (provider === "twilio" ? await packageSid(config, "reminder") : undefined);
    const name = process.env.META_HOLD_REMINDER_TEMPLATE;
    if (provider === "twilio" && sid) {
      reply.twilioContent = { contentSid: sid, variables: { "1": parameters[0], "2": parameters[1] } };
    } else if (provider === "meta" && name) {
      reply.template = { name, language: process.env.META_HOLD_REMINDER_LANGUAGE || "en", parameters };
    } else return false;
    // The desk should record the parameters actually sent instead of a free-form link.
    reply.text = `Payment reminder template · ${parameters.join(" · ")}`;
  }
  return true;
}

export async function sendUnpaidBookingReminders(): Promise<{ reminded: number }> {
  if (process.env.PACKAGE_REMINDERS === "off") return { reminded: 0 };
  const staged = process.env.PACKAGE_REMINDERS === "staged";
  const eligible = and(unpaidEligibility(),
    staged ? undefined : sql`(${previousKey} = ${reminderKey} OR ${bookings.customData}->>'unpaidReminderSentAt' IS NULL)`,
    sql`(
    (${previousKey} IS DISTINCT FROM ${reminderKey} AND
      (${previousKey} IS NOT NULL OR ${bookings.customData}->>'unpaidReminderSentAt' IS NULL OR ${stage} <> 'early'))
    OR (${previousKey} = ${reminderKey} AND CASE WHEN ${emailLease} ~ '^[0-9]{1,15}$' THEN ${emailLease}::bigint END <= extract(epoch FROM now()) * 1000)
  )`);
  const candidates = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(eligible)
    .orderBy(asc(bookings.capacityHoldExpiresAt))
    .limit(50);

  if (candidates.length === 0) return { reminded: 0 };

  const appUrl = (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, "");
  const emailsToSend: (PendingEmailJob & {key: string; attempt: number})[] = [];
  let reminded = 0;

  for (const { id } of candidates) {
    try {
      const result = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({booking: bookings, key: reminderKey})
          .from(bookings)
          .where(and(eligible, eq(bookings.id, id)))
          .for("update", { skipLocked: true });
        if (!locked?.booking.capacityHoldExpiresAt) return;
        const { booking, key } = locked;
        const data = mergeCustomData(booking.customData, {});
        const retry = data.unpaidReminderKey === key;
        const attempt = retry ? Number(data.holdEmailAttempt || 0) + 1 : 1;

        const children = await tx
          .select({ id: bookings.id, status: bookings.status, amountPaid: bookings.amountPaid })
          .from(bookings)
          .where(and(packageDependants(booking), eq(bookings.isArchived, false)));
        const activeChildren = children.filter((row) => row.status !== "cancelled");
        if (activeChildren.some((row) => row.status !== "pending" || Number(row.amountPaid) > 0)) return;
        const ids = [booking.id, ...activeChildren.map((row) => row.id)];

        const paid = await tx.query.paymentsTable.findFirst({
          where: and(
            inArray(paymentsTable.bookingId, ids),
            eq(paymentsTable.status, "verified"),
            eq(paymentsTable.isArchived, false),
          ),
          columns: { id: true },
        });
        if (paid || (await hasPendingManualProof(tx, ids))) return;

        const now = new Date();
        const profile = booking.userId
            ? await tx.query.profilesTable.findFirst({
                where: eq(profilesTable.id, booking.userId),
                columns: { email: true, phone: true, clerkUserId: true, role: true },
              })
            : null;
        const summary = await resolveBookingPackageSummary(booking, tx).catch(() => null);
        const activePaystackUrl = await resolveActivePaystackUrl(tx, booking.id).catch(() => null);

        const bookingRef = booking.reference || booking.id.slice(0, 8).toUpperCase();
        const pilgrimName = booking.fullName?.trim() || "Pilgrim";
        const amountNgn = Math.max(0, Number((packageBalanceKobo(booking) / 100).toFixed(2)));
        const formattedAmt = formatNgn(amountNgn);
        const deadlineStr = formatDeadlineWat(locked.booking.capacityHoldExpiresAt!);
        const emailTo = resolveNotificationEmail(booking, profile);
        // Updating updatedAt here would invalidate wallet approval snapshots.
        await tx.update(bookings).set({
          customData: mergeCustomData(data, {
            unpaidReminderKey: key, unpaidReminderSentAt: now.toISOString(),
            holdEmailAttempt: attempt,
            holdEmailAfter: emailTo && attempt < 3 ? now.getTime() + attempt * 300_000 : null,
          }),
        }).where(eq(bookings.id, id));
        if (!retry) {
          const pkgLines = buildChatPackageInfoLines(summary);
          const paymentUrl =
            activePaystackUrl ||
            (booking.source === "direct"
              ? `${appUrl}/dashboard/bookings/${booking.id}/pay`
              : null);

          const chatRecipients = await resolveHoldRecipients(tx, booking, profile);
          for (const recipient of chatRecipients) {
            const payActionLine = paymentUrl
              ? recipient.channel === "telegram"
                ? "Tap the button below to complete payment now."
                : `Complete payment here:\n${paymentUrl}`
              : recipient.isOperator
                ? `Reply /pay_link ${bookingRef} to send a fresh Paystack payment link.`
                : "Reply /human here to request a fresh payment link from our support team, or complete payment via your FlyRaudah portal.";

            const lines = recipient.isOperator
              ? [
                  "⏰ Payment Reminder (Staff/Agent Notice) — FlyRaudah",
                  "",
                  `Booking for ${pilgrimName} (${bookingRef}) is still awaiting payment.`,
                  "",
                  ...(summary?.packageName ? [`• Package: ${summary.packageName}`] : []),
                  ...pkgLines,
                  `• Amount Due: ${formattedAmt}`,
                  `• Payment Deadline: ${deadlineStr}`,
                  "",
                  "If payment is not completed by the deadline, the booking will be automatically cancelled and the slot released.",
                  "",
                  payActionLine,
                ]
              : [
                  "⏰ Payment Reminder — FlyRaudah",
                  "",
                  `Assalamu Alaikum ${pilgrimName},`,
                  `Your booking is still awaiting payment.`,
                  "",
                  `• Booking Ref: ${bookingRef}`,
                  ...(summary?.packageName ? [`• Package: ${summary.packageName}`] : []),
                  ...pkgLines,
                  `• Amount Due: ${formattedAmt}`,
                  `• Payment Deadline: ${deadlineStr}`,
                  "",
                  "If payment is not completed by the deadline, your booking will be automatically cancelled and your slot released.",
                  "",
                  payActionLine,
                ];

            await enqueueOutboundJob(
              recipient.channel,
              recipient.channelUserId,
              {
                text: lines.join("\n"),
                holdReminder: { id, key, checkout: activePaystackUrl, binding: recipient.binding ?? null },
                suppressButtonMenu: true,
                ...(recipient.channel === "telegram" && paymentUrl
                  ? {
                      buttons: [
                        {
                          id: "pay_reminder_link",
                          label: `💳 Pay ${formattedAmt} Now`,
                          url: paymentUrl,
                        },
                      ],
                    }
                  : {}),
              },
              `unpaid_reminder:${booking.id}:${key}:${recipient.channel}:${recipient.channelUserId}`,
              recipient.sessionId,
              tx,
            );
          }

          if (
            booking.userId &&
            profile &&
            !(profile.clerkUserId || "").startsWith("walkin-") &&
            (await hasTable("notifications", tx))
          ) {
            await tx.insert(notificationsTable).values({
              id: randomUUID(),
              userId: booking.userId,
              title: "Payment Reminder — Booking awaiting payment",
              message: `Your booking ${bookingRef}${
                summary?.packageName ? ` (${summary.packageName})` : ""
              } of ${formattedAmt} is still unpaid. Complete payment by ${deadlineStr} or your slot will be released and the booking cancelled.`,
              type: "payment",
              link: `/dashboard/bookings/${booking.id}/pay`,
              isRead: false,
            });
          }

        }
        if (!emailTo) return { retry };
        const link = booking.source === "direct" ? `${appUrl}/dashboard/bookings/${booking.id}/pay` : null;
        const action = link ? `Pay online: ${link}` : "Request a payment link in your booking chat or email contact@flyraudah.com.ng.";
        const title = key.endsWith(":final") ? "Final payment reminder" : "Payment reminder";
        const text = [
          `Assalamu Alaikum ${pilgrimName},`,
          `Your booking ${bookingRef} is awaiting payment.`,
          summary?.packageName, summary?.travelWindow,
          `Amount due: ${formattedAmt}`, `Pay by ${deadlineStr} to keep your place.`, action,
          "If you have already paid, please contact us before paying again.",
        ].filter(Boolean).join("\n");
        const email = {
          key, attempt, bookingId: id, to: emailTo,
          subject: `${title} — ${bookingRef} · ${deadlineStr}`,
          text,
          html: `<div style="max-width:540px;font:16px/1.6 Arial;color:#1C1F66;border-top:4px solid #F46421;padding:20px">
            <strong>RAUDAH TRAVELS &amp; TOURS</strong><h2>${title}</h2>
            ${escapeHtml(text).replaceAll("\n", "<br>")}
            ${link ? `<p><a href="${escapeHtml(link)}" style="background:#2D3199;color:white;padding:12px 20px;border-radius:8px">Pay online</a></p>` : ""}
          </div>`,
        };
        return { retry, email };
      });
      if (result?.email) emailsToSend.push(result.email);
      if (result && !result.retry) reminded++;
    } catch (err) {
      logger.warn({ err, bookingId: id }, "Unpaid booking reminder failed for candidate (continuing)");
    }
  }

  for (const job of emailsToSend) {
    try {
      const current = await readCurrentHold(db, job.bookingId, job.key);
      if (!current || mergeCustomData(current.booking.customData, {}).holdEmailAttempt !== job.attempt || resolveNotificationEmail(current.booking, current.profile) !== job.to) continue;
      const recipient = createHash("sha256").update(job.to).digest("hex");
      const sent = await sendEmail({
        to: job.to, subject: job.subject, text: job.text, html: job.html,
        idempotencyKey: `hold/${job.bookingId}/${job.key}/${recipient}`,
      });
      if (sent) await db.update(bookings).set({
        customData: sql`(${bookings.customData}::jsonb - 'holdEmailAfter')::json`,
      }).where(and(eq(bookings.id, job.bookingId), sql`${previousKey} = ${job.key}`));
    } catch (err) {
      logger.warn({ bookingId: job.bookingId }, "Unpaid booking reminder email failed (non-blocking)");
    }
  }

  return { reminded };
}

/**
 * Releases package capacity and cancels unpaid bookings once their 24-hour
 * reservation hold expires, notifying the pilgrim on WhatsApp/Telegram, in-app, and email.
 */
export async function expirePackageHolds() {
  const hasWalletApprovalsTable = await hasTable("wallet_approvals", db);
  const expired = and(
    eq(bookings.status, "pending"),
    eq(bookings.isArchived, false),
    isNull(bookings.parentBookingId),
    sql`${bookings.totalPrice}::numeric > 0`,
    eq(bookings.amountPaid, "0"),
    isNotNull(bookings.capacityHoldExpiresAt),
    sql`${bookings.capacityHoldExpiresAt} <= now()`,
    sql`NOT EXISTS (
      SELECT 1 FROM payments p
      LEFT JOIN bookings child ON child.id = p.booking_id
      WHERE (
          p.booking_id = ${bookings.id}
          OR (child.parent_booking_id = ${bookings.id} AND child.is_archived = false AND child.status <> 'cancelled')
        )
        AND p.is_archived = false
        AND (
          p.status = 'verified'
          OR (p.status = 'pending' AND p.method <> 'paystack' AND coalesce(nullif(btrim(p.proof_url), ''), nullif(btrim(p.proof_of_payment_url), '')) IS NOT NULL)
        )
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM bookings child
      WHERE child.parent_booking_id = ${bookings.id}
        AND child.is_archived = false
        AND child.status <> 'cancelled'
        AND (child.status <> 'pending' OR child.amount_paid::numeric > 0)
    )`,
    ...(hasWalletApprovalsTable
      ? [
          sql`NOT EXISTS (
            SELECT 1 FROM wallet_approvals wa
            LEFT JOIN bookings child ON child.id = wa.booking_id
            WHERE (
                wa.booking_id = ${bookings.id}
                OR (child.parent_booking_id = ${bookings.id} AND child.is_archived = false AND child.status <> 'cancelled')
              )
              AND wa.revoked_at IS NULL
              AND wa.spent_at IS NULL
              AND wa.expires_at > now()
          )`,
        ]
      : []),
  );
  const candidates = await db.select({ id: bookings.id }).from(bookings)
    .where(expired).orderBy(asc(bookings.updatedAt)).limit(5);

  const appUrl = (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, "");
  const emailsToSend: PendingEmailJob[] = [];

  for (const { id } of candidates) {
    try {
      // Pre-probe any expired Paystack checkouts OUTSIDE the booking lock transaction.
      const preProbeIds = [id];
      const candidateSnapshot = await db.query.bookingsTable.findFirst({
        where: eq(bookings.id, id),
        columns: {
          id: true,
          packageId: true,
          agentId: true,
          userId: true,
          registeredByStaffId: true,
        },
      });
      if (candidateSnapshot) {
        const childRows = await db
          .select({ id: bookings.id })
          .from(bookings)
          .where(
            and(
              packageDependants(candidateSnapshot),
              eq(bookings.isArchived, false),
              ne(bookings.status, "cancelled"),
            ),
          );
        for (const child of childRows) preProbeIds.push(child.id);
      }
      const preProbed = await probeExpiredPackageCheckouts(preProbeIds);

    await db.transaction(async (tx) => {
      const [booking] = await tx.select().from(bookings)
        .where(and(expired, eq(bookings.id, id))).for("update", { skipLocked: true });
      if (!booking) return;
      const allChildren = await tx.select().from(bookings)
        .where(and(packageDependants(booking), eq(bookings.isArchived, false)))
        .orderBy(asc(bookings.id)).for("update");
      const activeChildren = allChildren.filter((row) => row.status !== "cancelled");
      if (activeChildren.some((row) => row.status !== "pending" || Number(row.amountPaid) > 0)) {
        return;
      }
      const children = activeChildren;
      const ids = [booking.id, ...children.map((row) => row.id)];
      const paid = await tx.query.paymentsTable.findFirst({
        where: and(
          inArray(paymentsTable.bookingId, ids),
          eq(paymentsTable.status, "verified"),
          eq(paymentsTable.isArchived, false),
        ),
        columns: { id: true },
      });
      if (await hasActiveWalletApproval(tx, ids)) {
        // Never cancel or touch `updated_at` while an agent's wallet approval is still active!
        return;
      }
      if (
        paid ||
        (await hasPendingManualProof(tx, ids)) ||
        !(await retireExpiredPackageCheckouts(tx, ids, undefined, preProbed))
      ) {
        await tx.update(bookings).set({ updatedAt: new Date() }).where(eq(bookings.id, id));
        return;
      }

      const now = new Date();
      const seats = booking.pilgrimCount + children.reduce((sum, row) => sum + row.pilgrimCount, 0);
      await tx.update(packagesTable)
        .set({ currentBookings: sql`GREATEST(0, ${packagesTable.currentBookings} - ${seats})` })
        .where(eq(packagesTable.id, booking.packageId));

      await tx.update(bookings).set({
        status: "cancelled",
        updatedAt: now,
      }).where(inArray(bookings.id, ids));

      await tx.update(bookings).set({
        customData: mergeCustomData(booking.customData, {
          autoCancelledAt: now.toISOString(),
          cancelReason: "unpaid_24h_expired",
        }),
      }).where(eq(bookings.id, booking.id));

      // Remove unpaid `awaiting_payment` visa applications so cancelled bookings don't pollute visa queues
      if (await hasTable("visa_applications", tx)) {
        await tx
          .delete(visaApplicationsTable)
          .where(
            and(
              inArray(visaApplicationsTable.bookingId, ids),
              eq(visaApplicationsTable.status, "awaiting_payment"),
            ),
          );
      }

      // Revoke any open wallet approvals and cancel pending commissions/records tied to the expired booking
      if (await hasTable("wallet_approvals", tx)) {
        await tx
          .update(walletApprovalsTable)
          .set({ revokedAt: now })
          .where(
            and(
              inArray(walletApprovalsTable.bookingId, ids),
              isNull(walletApprovalsTable.spentAt),
              isNull(walletApprovalsTable.revokedAt),
            ),
          );
      }
      if (await hasTable("commissions", tx)) {
        await tx
          .update(commissionsTable)
          .set({ status: "cancelled" })
          .where(
            and(
              inArray(commissionsTable.bookingId, ids),
              eq(commissionsTable.status, "pending"),
            ),
          );
      }
      if (await hasTable("commission_records", tx)) {
        await tx
          .update(commissionRecordsTable)
          .set({
            status: "cancelled",
            cancelledReason: "Booking auto-cancelled after 24h without payment",
            updatedAt: now,
          })
          .where(
            and(
              inArray(commissionRecordsTable.bookingId, ids),
              eq(commissionRecordsTable.status, "unpaid"),
              sql`${commissionRecordsTable.amountPaid}::numeric = 0`,
              sql`${commissionRecordsTable.pendingVerificationAmount}::numeric = 0`,
            ),
          );
      }

      // Skip external notification spam for ancient pre-deploy rows expired >7 days ago
      const expiredMsAgo = booking.capacityHoldExpiresAt
        ? now.getTime() - booking.capacityHoldExpiresAt.getTime()
        : 0;
      if (expiredMsAgo > MAX_CANCEL_NOTIFY_AGE_MS) {
        return;
      }

      const profile = booking.userId
        ? await tx.query.profilesTable.findFirst({
            where: eq(profilesTable.id, booking.userId),
            columns: { email: true, phone: true, clerkUserId: true, role: true },
          })
        : null;
      const summary = await resolveBookingPackageSummary(booking, tx).catch(() => null);

      const bookingRef = booking.reference || booking.id.slice(0, 8).toUpperCase();
      const pilgrimName = booking.fullName?.trim() || "Pilgrim";
      const pkgLines = buildChatPackageInfoLines(summary);

      const chatRecipients = await resolveHoldRecipients(tx, booking, profile);
      for (const recipient of chatRecipients) {
        const lines = recipient.isOperator
          ? [
              "❌ Booking Cancelled (Staff/Agent Notice) — FlyRaudah",
              "",
              `Booking for ${pilgrimName} (${bookingRef}) was automatically cancelled because payment was not completed within 24 hours, and the reserved slot has been released.`,
              "",
              ...(summary?.packageName ? [`• Package: ${summary.packageName}`] : []),
              ...pkgLines,
              "",
              "If the pilgrim still wishes to travel, reply /new to start a fresh registration (subject to seat availability).",
            ]
          : [
              "❌ Booking Cancelled — Payment Window Expired",
              "",
              `Assalamu Alaikum ${pilgrimName},`,
              "Your booking has been automatically cancelled because payment was not completed within 24 hours, and your reserved slot has been released.",
              "",
              `• Booking Ref: ${bookingRef}`,
              ...(summary?.packageName ? [`• Package: ${summary.packageName}`] : []),
              ...pkgLines,
              "",
              `If you would still like to travel, simply reply /new here or visit ${appUrl}/packages to start a new booking (subject to seat availability).`,
            ];

        await enqueueOutboundJob(
          recipient.channel,
          recipient.channelUserId,
          { text: lines.join("\n"), suppressButtonMenu: true, delivery:{kind:"expired",bookingId:booking.id}, packageNotice: { kind: "expired", reference: bookingRef } },
          `booking_expired:${booking.id}:${booking.capacityHoldExpiresAt?.getTime() ?? 0}:${recipient.channel}:${recipient.channelUserId}`,
          recipient.sessionId,
          tx,
        );
      }

      if (
        booking.userId &&
        profile &&
        !(profile.clerkUserId || "").startsWith("walkin-") &&
        (await hasTable("notifications", tx))
      ) {
        await tx.insert(notificationsTable).values({
          id: randomUUID(),
          userId: booking.userId,
          title: "Booking Cancelled — Unpaid After 24 Hours",
          message: `Your booking ${bookingRef}${
            summary?.packageName ? ` (${summary.packageName})` : ""
          } has been cancelled because payment was not completed within 24 hours. Your slot has been released; you may start a new booking anytime subject to availability.`,
          type: "booking",
          link: "/packages",
          isRead: false,
        });
      }

      const emailTo = resolveNotificationEmail(booking, profile);
      if (emailTo) {
        emailsToSend.push({
          bookingId: booking.id,
          to: emailTo,
          subject: `Booking Cancelled (${bookingRef}) — Unpaid After 24 Hours`,
          text: [
            `Assalamu Alaikum ${pilgrimName},`,
            "",
            `Your FlyRaudah booking (${bookingRef}) has been automatically cancelled because payment was not received within 24 hours, and your reserved slot has been released.`,
            ...(summary?.packageName ? [`Package: ${summary.packageName}`] : []),
            ...(summary?.travelWindow ? [`Travel Dates: ${summary.travelWindow}`] : []),
            ...(summary?.roomType ? [`Room Type: ${summary.roomType}`] : []),
            "",
            `You can create a new booking anytime at ${appUrl}/packages (subject to availability).`,
          ].join("\n"),
          html: `
            <p>Assalamu Alaikum ${escapeHtml(pilgrimName)},</p>
            <p>Your FlyRaudah booking (<strong>${escapeHtml(bookingRef)}</strong>) has been automatically cancelled because payment was not completed within 24 hours, and your reserved slot has been released.</p>
            <ul>
              ${summary?.packageName ? `<li><strong>Package:</strong> ${escapeHtml(summary.packageName)}</li>` : ""}
              ${summary?.travelWindow ? `<li><strong>Travel Dates:</strong> ${escapeHtml(summary.travelWindow)}</li>` : ""}
              ${summary?.roomType ? `<li><strong>Room Type:</strong> ${escapeHtml(summary.roomType)}</li>` : ""}
            </ul>
            <p>If you still wish to travel, you can start a fresh booking anytime at <a href="${escapeHtml(appUrl)}/packages">${escapeHtml(appUrl)}/packages</a> (subject to availability).</p>
          `,
        });
      }
    });
    } catch (err) {
      logger.warn({ err, bookingId: id }, "Auto-cancel hold expiry failed for candidate (continuing)");
    }
  }

  for (const job of emailsToSend) {
    try {
      await sendEmail({
        to: job.to,
        subject: job.subject,
        text: job.text,
        html: job.html,
      });
    } catch (err) {
      logger.warn({ bookingId: job.bookingId }, "Auto-cancel notification email failed (non-blocking)");
    }
  }
}

// Independent stages keep email timeouts from blocking capacity release.
export async function maintainReminders() {
  try {
    await sendUnpaidBookingReminders();
  } catch (err) {
    logger.warn({ err }, "sendUnpaidBookingReminders failed");
  }
}

export async function maintainPackageHolds() {
  try {
    await expirePackageHolds();
  } catch (err) {
    logger.warn({ err }, "expirePackageHolds failed");
  }
  try {
    const { pruneFollowups } = await import("../../routes/packageFollowups");
    await pruneFollowups();
  } catch (err) {
    logger.warn({ err }, "Package follow-up maintenance failed");
  }
}
