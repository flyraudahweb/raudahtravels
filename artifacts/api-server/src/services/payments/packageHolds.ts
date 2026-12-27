import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  aiChannelLinksTable,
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
import { packageBalanceKobo, retireExpiredPackageCheckouts } from "./packagePaystack";
import { buildChatPackageInfoLines, resolveBookingPackageSummary } from "./packageSummary";

/** Send unpaid payment reminder once <= 12 hours remain on a 24-hour slot hold. */
const REMINDER_LEAD_HOURS = 12;
/** Avoid blasting stale pre-deploy rows older than 7 days past expiry. */
const MAX_CANCEL_NOTIFY_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type BookingRow = typeof bookings.$inferSelect;

interface HoldRecipient {
  channel: AiChannel;
  channelUserId: string;
  sessionId: string | null;
  isOperator?: boolean;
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
  if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return false;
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
      isNotNull(paymentsTable.proofUrl),
      sql`btrim(${paymentsTable.proofUrl}) <> ''`,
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

async function resolveHoldRecipients(
  tx: Transaction,
  booking: BookingRow,
  profile: { email: string | null; phone: string | null; clerkUserId: string | null; role?: string | null } | null | undefined,
): Promise<HoldRecipient[]> {
  const config = await getRegistrationConfig().catch(() => null);
  const waReady = Boolean(config && resolveWhatsAppProvider(config) !== null);
  const tgReady = Boolean(config && config.telegramBotToken);
  if (!waReady && !tgReady) return [];

  const recipients = new Map<string, HoldRecipient>();
  let pilgrimHasDirectChatSession = false;

  if (booking.aiSessionId && (await hasTable("ai_registration_sessions", tx))) {
    const session = await tx.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, booking.aiSessionId),
      columns: { id: true, channel: true, channelUserId: true, collectedData: true },
    });
    if (session) {
      const cd =
        session.collectedData && typeof session.collectedData === "object"
          ? (session.collectedData as Record<string, unknown>)
          : {};
      const actorRole = typeof cd.actorRole === "string" ? cd.actorRole : null;
      const isOperatorSession = actorRole === "staff" || actorRole === "agent";
      const allowed = session.channel === "whatsapp" ? waReady : tgReady;
      let operatorStillLinked = true;
      if (isOperatorSession && allowed && (await hasTable("ai_channel_links", tx))) {
        const activeLink = await tx.query.aiChannelLinksTable.findFirst({
          where: and(
            eq(aiChannelLinksTable.channel, session.channel),
            eq(aiChannelLinksTable.channelUserId, session.channelUserId),
            eq(aiChannelLinksTable.role, actorRole!),
          ),
          columns: { id: true },
        });
        operatorStillLinked = Boolean(activeLink);
      }
      if (allowed && (!isOperatorSession || operatorStillLinked)) {
        if (!isOperatorSession) {
          pilgrimHasDirectChatSession = true;
        }
        recipients.set(`${session.channel}:${session.channelUserId}`, {
          channel: session.channel,
          channelUserId: session.channelUserId,
          sessionId: session.id,
          isOperator: isOperatorSession,
        });
      }
    }
  }

  const isPilgrimOwnedProfile =
    !profile?.role || profile.role === "user" || (!booking.registeredByStaffId && !booking.agentId);

  if (booking.userId && isPilgrimOwnedProfile && (await hasTable("ai_channel_links", tx))) {
    const links = await tx
      .select({
        channel: aiChannelLinksTable.channel,
        channelUserId: aiChannelLinksTable.channelUserId,
      })
      .from(aiChannelLinksTable)
      .where(eq(aiChannelLinksTable.profileId, booking.userId));
    for (const link of links) {
      const allowed = link.channel === "whatsapp" ? waReady : tgReady;
      if (!allowed) continue;
      pilgrimHasDirectChatSession = true;
      const key = `${link.channel}:${link.channelUserId}`;
      if (!recipients.has(key)) {
        recipients.set(key, {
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
    if (waDigits && !recipients.has(`whatsapp:${waDigits}`)) {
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
  tx: Transaction,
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

function resolveNotificationEmail(
  booking: BookingRow,
  profile: { email: string | null } | null | undefined,
): string | null {
  if (isRealEmail(booking.email)) return booking.email.trim();
  if (isRealEmail(profile?.email)) return profile!.email!.trim();
  return null;
}

/**
 * Sends a single unpaid booking payment reminder to pilgrims whose 24-hour
 * reservation hold has <= 12 hours remaining (covers both online & WhatsApp/Telegram bookings).
 */
export async function sendUnpaidBookingReminders(): Promise<{ reminded: number }> {
  const eligible = and(
    eq(bookings.status, "pending"),
    eq(bookings.isArchived, false),
    isNull(bookings.parentBookingId),
    eq(bookings.amountPaid, "0"),
    isNotNull(bookings.capacityHoldExpiresAt),
    sql`${bookings.capacityHoldExpiresAt} > now()`,
    sql`${bookings.capacityHoldExpiresAt} <= now() + ${REMINDER_LEAD_HOURS} * interval '1 hour'`,
    sql`(${bookings.customData} IS NULL OR (${bookings.customData}::jsonb ->> 'unpaidReminderSentAt') IS NULL)`,
    sql`NOT EXISTS (
      SELECT 1 FROM payments p
      LEFT JOIN bookings child ON child.id = p.booking_id
      WHERE (p.booking_id = ${bookings.id} OR child.parent_booking_id = ${bookings.id})
        AND p.is_archived = false
        AND (
          p.status = 'verified'
          OR (p.status = 'pending' AND p.method <> 'paystack' AND p.proof_url IS NOT NULL AND btrim(p.proof_url) <> '')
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

  const candidates = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(eligible)
    .orderBy(asc(bookings.capacityHoldExpiresAt))
    .limit(10);

  if (candidates.length === 0) return { reminded: 0 };

  const appUrl = (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, "");
  const emailsToSend: PendingEmailJob[] = [];
  let reminded = 0;

  for (const { id } of candidates) {
    try {
    await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookings)
        .where(and(eligible, eq(bookings.id, id)))
        .for("update", { skipLocked: true });
      if (!booking || !booking.capacityHoldExpiresAt) return;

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
      // Intentionally do NOT mutate `updatedAt` here: `approvalSnapshot()` hashes
      // `booking.updatedAt`, so changing it would invalidate active agent wallet approvals!
      await tx
        .update(bookings)
        .set({
          customData: mergeCustomData(booking.customData, {
            unpaidReminderSentAt: now.toISOString(),
          }),
        })
        .where(eq(bookings.id, booking.id));

      const [profile, summary, activePaystackUrl] = await Promise.all([
        booking.userId
          ? tx.query.profilesTable.findFirst({
              where: eq(profilesTable.id, booking.userId),
              columns: { email: true, phone: true, clerkUserId: true, role: true },
            })
          : Promise.resolve(null),
        resolveBookingPackageSummary(booking, tx).catch(() => null),
        resolveActivePaystackUrl(tx, booking.id).catch(() => null),
      ]);

      const bookingRef = booking.reference || booking.id.slice(0, 8).toUpperCase();
      const pilgrimName = booking.fullName?.trim() || "Pilgrim";
      const amountNgn = Math.max(0, Number((packageBalanceKobo(booking) / 100).toFixed(2)));
      const formattedAmt = formatNgn(amountNgn);
      const deadlineStr = formatDeadlineWat(booking.capacityHoldExpiresAt);
      const remainingHours = Math.max(
        1,
        Math.ceil((booking.capacityHoldExpiresAt.getTime() - now.getTime()) / (60 * 60 * 1000)),
      );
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
              `Booking for ${pilgrimName} (${bookingRef}) is still awaiting payment with about ${remainingHours} ${
                remainingHours === 1 ? "hour" : "hours"
              } left before the 24-hour slot hold expires.`,
              "",
              ...(summary?.packageName ? [`• Package: ${summary.packageName}`] : []),
              ...pkgLines,
              `• Amount Due: ${formattedAmt}`,
              `• Payment Deadline: ${deadlineStr}`,
              "",
              "If payment is not completed within 24 hours, the booking will be automatically cancelled and the slot released.",
              "",
              payActionLine,
            ]
          : [
              "⏰ Payment Reminder — FlyRaudah",
              "",
              `Assalamu Alaikum ${pilgrimName},`,
              `Your booking is still awaiting payment and has about ${remainingHours} ${
                remainingHours === 1 ? "hour" : "hours"
              } left before your reserved slot is automatically released.`,
              "",
              `• Booking Ref: ${bookingRef}`,
              ...(summary?.packageName ? [`• Package: ${summary.packageName}`] : []),
              ...pkgLines,
              `• Amount Due: ${formattedAmt}`,
              `• Payment Deadline: ${deadlineStr}`,
              "",
              "If payment is not completed within 24 hours of booking, your booking will be automatically cancelled and your slot released.",
              "",
              payActionLine,
            ];

        await enqueueOutboundJob(
          recipient.channel,
          recipient.channelUserId,
          {
            text: lines.join("\n"),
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
          `unpaid_reminder:${booking.id}:${booking.capacityHoldExpiresAt.getTime()}:${recipient.channel}:${recipient.channelUserId}`,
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
          title: "Payment Reminder — Complete Within 24 Hours",
          message: `Your booking ${bookingRef}${
            summary?.packageName ? ` (${summary.packageName})` : ""
          } of ${formattedAmt} is still unpaid. Complete payment by ${deadlineStr} or your slot will be released and the booking cancelled.`,
          type: "payment",
          link: `/dashboard/bookings/${booking.id}/pay`,
          isRead: false,
        });
      }

      const emailTo = resolveNotificationEmail(booking, profile);
      if (emailTo) {
        const isWalkInAccount = (profile?.clerkUserId || "").startsWith("walkin-");
        const payLinkHref = paymentUrl || (!isWalkInAccount ? `${appUrl}/dashboard/bookings/${booking.id}/pay` : null);
        emailsToSend.push({
          bookingId: booking.id,
          to: emailTo,
          subject: `Payment Reminder — Complete Booking ${bookingRef} Within 24 Hours`,
          text: [
            `Assalamu Alaikum ${pilgrimName},`,
            "",
            `Your FlyRaudah booking (${bookingRef}) is awaiting payment.`,
            ...(summary?.packageName ? [`Package: ${summary.packageName}`] : []),
            ...(summary?.travelWindow ? [`Travel Dates: ${summary.travelWindow}`] : []),
            ...(summary?.roomType ? [`Room Type: ${summary.roomType}`] : []),
            `Amount Due: ${formattedAmt}`,
            `Deadline: ${deadlineStr}`,
            "",
            "Unpaid bookings are automatically cancelled after 24 hours and their slots released.",
            payLinkHref
              ? `Complete your payment here: ${payLinkHref}`
              : "Please contact our WhatsApp/Telegram desk or support@flyraudah.com.ng for a fresh payment link.",
          ].join("\n"),
          html: `
            <p>Assalamu Alaikum ${escapeHtml(pilgrimName)},</p>
            <p>Your FlyRaudah booking (<strong>${escapeHtml(bookingRef)}</strong>) is awaiting payment and will be automatically cancelled if unpaid after 24 hours (deadline: <strong>${escapeHtml(deadlineStr)}</strong>).</p>
            <ul>
              ${summary?.packageName ? `<li><strong>Package:</strong> ${escapeHtml(summary.packageName)}</li>` : ""}
              ${summary?.travelWindow ? `<li><strong>Travel Dates:</strong> ${escapeHtml(summary.travelWindow)}</li>` : ""}
              ${summary?.roomType ? `<li><strong>Room Type:</strong> ${escapeHtml(summary.roomType)}</li>` : ""}
              <li><strong>Amount Due:</strong> ${escapeHtml(formattedAmt)}</li>
            </ul>
            ${
              payLinkHref
                ? `<p><a href="${escapeHtml(payLinkHref)}" style="display:inline-block;background:#2D3199;color:#ffffff;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:700;">Complete Payment Now</a></p>`
                : `<p>Please reply to our WhatsApp/Telegram desk or contact <a href="mailto:support@flyraudah.com.ng">support@flyraudah.com.ng</a> to receive a fresh payment link.</p>`
            }
          `,
        });
      }

      reminded++;
    });
    } catch (err) {
      logger.warn({ err, bookingId: id }, "Unpaid booking reminder failed for candidate (continuing)");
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
      logger.warn({ err, bookingId: job.bookingId }, "Unpaid booking reminder email failed (non-blocking)");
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
          OR (p.status = 'pending' AND p.method <> 'paystack' AND p.proof_url IS NOT NULL AND btrim(p.proof_url) <> '')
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
      if (paid || (await hasPendingManualProof(tx, ids)) || !await retireExpiredPackageCheckouts(tx, ids)) {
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

      const [profile, summary] = await Promise.all([
        booking.userId
          ? tx.query.profilesTable.findFirst({
              where: eq(profilesTable.id, booking.userId),
              columns: { email: true, phone: true, clerkUserId: true, role: true },
            })
          : Promise.resolve(null),
        resolveBookingPackageSummary(booking, tx).catch(() => null),
      ]);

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
          { text: lines.join("\n"), suppressButtonMenu: true },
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
      logger.warn({ err, bookingId: job.bookingId }, "Auto-cancel notification email failed (non-blocking)");
    }
  }
}

export async function maintainPackageHolds() {
  try {
    await sendUnpaidBookingReminders();
  } catch (err) {
    logger.warn({ err }, "sendUnpaidBookingReminders failed (continuing to expirePackageHolds)");
  }
  try {
    await expirePackageHolds();
  } catch (err) {
    logger.warn({ err }, "expirePackageHolds failed");
  }
}
