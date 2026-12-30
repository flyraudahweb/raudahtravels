import { and, desc, eq, sql } from "drizzle-orm";
import {
  bookingsTable,
  db,
  paymentsTable,
  profilesTable,
  visaApplicationsTable,
} from "@workspace/db";
import { logger } from "../../lib/logger";
import { emailWrapper, sendEmail } from "../../utils/email";
import { deliverBookingReceipt } from "./bookingReceiptEmail";
import {
  resolveHoldRecipients,
  resolveNotificationEmail,
} from "./packageHolds";
import { enqueueOutboundJob, type DbExecutor } from "./channelNotifications";
import { resolveBookingPackageSummary } from "./packageSummary";
import type { PackageNotice } from "../channels/packageTemplates";

type Notice = {
  id: string;
  booking_id: string;
  kind: string;
  detail: string;
  attempts: number;
  allowed?: boolean;
};
export const packageNoticesReady = async () =>
  (
    await db.execute(
      sql`SELECT to_regclass('public.package_notices') IS NOT NULL AS ok`,
    )
  ).rows[0]?.ok === true;

// Older installations still send the immediate receipt before migration 0035.
export async function sendBookingReceipt(
  ...args: Parameters<typeof deliverBookingReceipt>
) {
  try {
    if (process.env.PACKAGE_NOTICES !== "off" && (await packageNoticesReady())) {
      const result =
        await db.execute(sql`SELECT id FROM package_notices WHERE kind='receipt'
        AND booking_id=${args[1]} AND detail=${args[0]}`);
      if (result.rows.length) {
        await drain(String(result.rows[0].id));
        return;
      }
    }
  } catch {
    logger.warn("Receipt dispatch deferred to package maintenance");
    return;
  }
  await deliverBookingReceipt(...args);
}

function dateInLagos(date: Date) {
  return date.toLocaleDateString("sv-SE", { timeZone: "Africa/Lagos" });
}

// Use the same eligible schedule at discovery, dispatch and delayed channel retries.
const departureSource = sql`FROM bookings b JOIN packages p ON p.id=b.package_id
  LEFT JOIN package_dates d ON d.id=b.package_date_id
    AND (d.package_id=b.package_id OR (d.package_id IS NULL AND p.type='umrah'))`;
const eligibleDeparture = (
  date: string,
) => sql`b.status='confirmed' AND NOT b.is_archived
  AND b.parent_booking_id IS NULL AND b.amount_paid=b.total_price AND b.total_price>0
  AND CASE WHEN b.package_date_id IS NULL THEN p.departure_date=${date}
    ELSE d.outbound=${date}::date AND d.status IN ('open','full','closed') END`;

export async function stillDeparting(
  executor: DbExecutor,
  id: string,
  date: string,
) {
  const result = await executor.execute(
    sql`SELECT 1 ${departureSource} WHERE b.id=${id} AND ${eligibleDeparture(date)}`,
  );
  return result.rows.length === 1;
}

export async function maintainNotices() {
  if (process.env.PACKAGE_NOTICES === "off" || !(await packageNoticesReady())) return;
  // Only active, fully paid schedules, one day before departure in Lagos.
  const date = dateInLagos(new Date(Date.now() + 86400000));
  await db.execute(sql`INSERT INTO package_notices(booking_id,kind,detail)
    SELECT b.id,'departure',${date} ${departureSource}
    WHERE ${eligibleDeparture(date)}
      AND (now() AT TIME ZONE 'Africa/Lagos')::time BETWEEN time '09:00' AND time '19:59'
    ON CONFLICT DO NOTHING`);
  for (let i = 0; i < 20; i++) if (!(await drain())) break;
}

// A manual retry must run within the original Resend idempotency window,
// including when a maintenance worker has been offline since the request.
export const canRetryNotice = sql`created_at > now() - interval '23 hours'
  AND EXISTS (SELECT 1 FROM site_settings WHERE key='email_provider' AND value #>> '{}' = 'resend')`;

async function drain(id?: string) {
  // Lease one job at a time. External calls never hold a row lock.
  const [job] = (
    await db.execute(sql`UPDATE package_notices SET attempts=attempts+1,
    available_at=now()+interval '5 minutes' WHERE id=(
      SELECT id FROM package_notices WHERE outcome IS NULL AND available_at<=now()
        ${id ? sql`AND id=${id}` : sql``}
      ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id,booking_id,kind,detail,attempts,
      (attempts < 5 OR (attempts=5 AND ${canRetryNotice})) AS allowed`)
  ).rows as unknown as Notice[];
  if (!job) return false;
  let outcome: string | null = null;
  try {
    const result = job.allowed === true ? await deliver(job) : false;
    if (result !== false) outcome = result ? "sent" : "skipped";
  } catch {
    logger.warn({ noticeId: job.id }, "Package notification unavailable");
  }
  if (!outcome && job.attempts >= 4) {
    outcome = "failed";
    logger.warn({ noticeId: job.id }, "Package notification needs review");
  }
  await db.execute(sql`UPDATE package_notices SET outcome=${outcome},
    finished_at=CASE WHEN ${!!outcome} THEN now() END WHERE id=${job.id} AND attempts=${job.attempts}`);
  return true;
}

async function deliver(job: Notice) {
  const b = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, job.booking_id),
  });
  if (
    !b ||
    b.isArchived ||
    (b.parentBookingId && job.kind !== "receipt") ||
    Number(b.amountPaid) > Number(b.totalPrice)
  )
    return;
  if (job.kind === "receipt") {
    const p = await db.query.paymentsTable.findFirst({
      where: and(
        eq(paymentsTable.id, job.detail),
        eq(paymentsTable.bookingId, b.id),
        eq(paymentsTable.isArchived, false),
        eq(paymentsTable.status, "verified"),
      ),
    });
    if (!p || b.status === "cancelled" || p.checkoutMode === "test") return;
    return deliverBookingReceipt(
      p.id,
      b.id,
      Number(p.amount),
      p.reference ?? undefined,
      p.method,
      p.verifiedAt ?? p.createdAt,
    );
  }
  if (
    job.kind !== "booking" &&
    b.status !== "confirmed" &&
    b.status !== "pending"
  )
    return;
  // Ticket uploads can update bookings and visa_applications in the same transaction.
  const newer =
    await db.execute(sql`SELECT 1 FROM package_notices WHERE booking_id=${b.id}
    AND kind=${job.kind} AND id>${job.id} LIMIT 1`);
  if (newer.rows.length) return;
  const profile = b.userId
    ? await db.query.profilesTable.findFirst({
        where: eq(profilesTable.id, b.userId),
      })
    : null;
  if (profile && profile.accountStatus !== "active") return;
  const to = resolveNotificationEmail(
    b,
    profile?.role === "user" ? profile : null,
  );
  const reference = b.reference || b.id.slice(0, 8).toUpperCase();
  let heading: string, message: string, notice: PackageNotice;
  const summary = await resolveBookingPackageSummary(b);
  if (job.kind === "booking") {
    if (b.status !== job.detail) return;
    if (b.status === "pending") {
      if (
        !b.capacityHoldExpiresAt ||
        b.capacityHoldExpiresAt.getTime() <= Date.now() ||
        Number(b.amountPaid) > 0
      )
        return;
      const deadline =
        b.capacityHoldExpiresAt.toLocaleString("en-GB", {
          timeZone: "Africa/Lagos",
          dateStyle: "medium",
          timeStyle: "short",
        }) + " WAT";
      heading = "Reservation awaiting payment";
      message =
        "Your space is reserved until " +
        deadline +
        ". If you already paid, check your payment status before trying again.";
      notice = { kind: "reserved", reference, value: deadline };
    } else {
      if (
        b.status === "cancelled" &&
        (b.customData as { cancelReason?: string } | null)?.cancelReason ===
          "unpaid_24h_expired"
      )
        return;
      heading = "Booking " + b.status;
      message =
        b.status === "confirmed"
          ? "Your booking is confirmed. Check your travel details and follow visa and ticket updates in My Bookings."
          : b.status === "cancelled"
            ? "Your booking has been cancelled. Please contact us if you need assistance."
            : "Thank you for travelling with Raudah.";
      notice =
        b.status === "confirmed"
          ? { kind: "confirmed", reference }
          : { kind: "status", reference, value: b.status };
    }
  } else if (job.kind === "departure") {
    if (
      b.status !== "confirmed" ||
      Number(b.amountPaid) !== Number(b.totalPrice) ||
      !(await stillDeparting(db, b.id, job.detail)) ||
      job.detail !== dateInLagos(new Date(Date.now() + 86400000))
    )
      return;
    heading = "Your trip is tomorrow";
    message =
      "Please check your ticket for your departure time and airport, and have your passport and travel documents ready.";
    notice = { kind: "departure", reference, value: job.detail };
  } else {
    const visa = await db.query.visaApplicationsTable.findFirst({
      where: eq(visaApplicationsTable.bookingId, b.id),
      orderBy: [
        desc(visaApplicationsTable.updatedAt),
        desc(visaApplicationsTable.createdAt),
      ],
    });
    if (
      job.kind === "ticket" &&
      (b.ticketDocumentUrl || visa?.ticketDocumentUrl)
    ) {
      heading = "Your flight ticket is ready";
      message =
        "Check your name, route and departure time on the ticket. Contact us immediately if anything needs correcting.";
      notice = { kind: "ticket", reference };
    } else if (job.kind === "visa" && visa?.status === job.detail) {
      heading = "Visa update";
      message =
        "Your visa status is now " +
        visa.status +
        ". " +
        (visa.status === "approved" && visa.visaDocumentUrl
          ? "Your document is ready for review."
          : visa.status === "rejected"
            ? "Please contact our team for assistance."
            : "Check My Bookings for updates.");
      notice = { kind: "visa", reference, value: visa.status };
    } else return;
  }
  // Original WhatsApp chat approvals and journey updates already have their own channel jobs;
  // Telegram bookings are not covered by notifyJourney, so allow Telegram recipients through.
  const whatsappCoveredByJourney =
    Boolean(b.aiSessionId) &&
    notice.kind !== "departure" &&
    notice.kind !== "confirmed";
  const recipients = await resolveHoldRecipients(db, b, profile);
  for (const recipient of recipients) {
    if (whatsappCoveredByJourney && recipient.channel === "whatsapp") continue;
    // No phone-number-only fallback for new travel updates.
    if (
      recipient.isOperator ||
      (!recipient.binding &&
        (!b.aiSessionId || recipient.sessionId !== b.aiSessionId))
    )
      continue;
    await enqueueOutboundJob(
      recipient.channel,
      recipient.channelUserId,
      {
        text: heading + " · " + reference + "\n" + message,
        packageNotice: notice,
        packageEvent: { id: job.id, binding: recipient.binding },
        suppressButtonMenu: true,
      },
      "package_notice:" +
        job.id +
        ":" +
        recipient.channel +
        ":" +
        recipient.channelUserId,
      recipient.sessionId,
      db,
    );
  }
  if (!to) return;
  const text = [
    heading,
    "Booking " + reference,
    summary?.packageName,
    summary?.travelWindow,
    message,
  ]
    .filter(Boolean)
    .join("\n");
  const safe = text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", "<br>");
  const url = "https://flyraudah.com.ng/dashboard/bookings";
  return sendEmail({
    to,
    subject: heading + " · FlyRaudah",
    text: text + "\n" + url + "\ncontact@flyraudah.com.ng",
    html: emailWrapper(
      '<div style="background:#F4F6FF;border-left:4px solid #2D3199;padding:18px 20px;color:#1C1F66;line-height:1.7;margin-bottom:22px">' +
        safe +
        '</div><a style="display:inline-block;font-weight:bold;text-decoration:none;padding:14px 22px;background:#2D3199;color:#fff;border-radius:10px" href="' +
        url +
        '">View My Bookings</a>',
    ),
    idempotencyKey: "package-notice/" + job.id,
  });
}

// A delayed job must still belong to the same chat and the same booking state.
export async function currentPackageRecipient(
  executor: DbExecutor,
  channel: string,
  chat: string,
  reply: import("../channels/ChannelAdapter").OutboundReply,
) {
  const event = reply.packageEvent;
  if (process.env.PACKAGE_NOTICES === "off" || !event || !reply.packageNotice)
    return false;
  const [row] = (
    await executor.execute(sql`SELECT n.booking_id,n.kind,n.detail FROM package_notices n
    WHERE n.id=${event.id} AND NOT EXISTS (SELECT 1 FROM package_notices newer
      WHERE newer.booking_id=n.booking_id AND newer.kind=n.kind AND newer.id>n.id)
    AND n.created_at>now()-interval '24 hours'`)
  ).rows as unknown as Notice[];
  if (!row) return false;
  const b = await executor.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, row.booking_id),
  });
  if (
    !b ||
    b.isArchived ||
    (b.reference || b.id.slice(0, 8).toUpperCase()) !==
      reply.packageNotice.reference
  )
    return false;
  if (row.kind === "booking" && row.detail !== b.status) return false;
  if (
    row.kind !== "booking" &&
    b.status !== "confirmed" &&
    b.status !== "pending"
  )
    return false;
  if (
    reply.packageNotice.kind === "reserved" &&
    (!b.capacityHoldExpiresAt ||
      b.capacityHoldExpiresAt.getTime() <= Date.now() ||
      Number(b.amountPaid) > 0)
  )
    return false;
  if (
    row.kind === "departure" &&
    (b.status !== "confirmed" ||
      Number(b.amountPaid) !== Number(b.totalPrice) ||
      row.detail !== dateInLagos(new Date(Date.now() + 86400000)) ||
      !(await stillDeparting(executor, b.id, row.detail)))
  )
    return false;
  if (row.kind === "visa" || row.kind === "ticket") {
    const visa = await executor.query.visaApplicationsTable.findFirst({
      where: eq(visaApplicationsTable.bookingId, b.id),
      orderBy: [
        desc(visaApplicationsTable.updatedAt),
        desc(visaApplicationsTable.createdAt),
      ],
    });
    if (row.kind === "visa" && row.detail !== visa?.status) return false;
    if (
      row.kind === "ticket" &&
      !b.ticketDocumentUrl &&
      !visa?.ticketDocumentUrl
    )
      return false;
  }
  const [preference] = (
    await executor.execute(sql`SELECT lower(trim(m.body)) AS command FROM ai_registration_messages m
    JOIN ai_registration_sessions s ON s.id=m.session_id WHERE s.channel=${channel}
      AND s.channel_user_id=${chat} AND m.direction='inbound'
      AND lower(trim(m.body)) IN ('stop','/stop_reminders','/resume_reminders')
    ORDER BY m.created_at DESC LIMIT 1`)
  ).rows;
  if (preference && preference.command !== "/resume_reminders") return false;
  const profile = b.userId
    ? await executor.query.profilesTable.findFirst({
        where: eq(profilesTable.id, b.userId),
      })
    : null;
  const recipients = await resolveHoldRecipients(executor, b, profile);
  return recipients.some(
    (r) =>
      !r.isOperator &&
      r.channel === channel &&
      r.channelUserId === chat &&
      (event.binding
        ? r.binding === event.binding
        : !r.binding && !!b.aiSessionId && r.sessionId === b.aiSessionId),
  );
}
