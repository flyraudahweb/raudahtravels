import { maintainPackageHolds, maintainReminders } from "../payments/packageHolds";
import { db, otaBookingsTable as bookings, otaPrebookClaimsTable } from "@workspace/db";
import { and, eq, isNull, lt, or, asc, inArray, sql } from "drizzle-orm";
import { audit, refreshBooking } from "./booking";
import { sendEmail } from "../../utils/email";
import { logger } from "../../lib/logger";
import { processOtaPayments } from "./paymentQueue";
import { processDuffelEvents } from "./duffelWebhooks";
import { publishBookingUpdates } from "./bookingUpdates";
import { otaAppOrigin } from "./appOrigin";
import { workers } from "../workerActivity";
import { unblockedChannelJob } from "../channels/jobEligibility";
import { CONFIG_KEY } from "../registration/config";

const emailRetryMs = 30 * 60_000;

function escapeEmailText(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export async function maintainOta() {
  // Paid checkouts must continue processing even when new sales are disabled.
  await processOtaPayments();
  await processDuffelEvents();
  await maintainBookings();
  await Promise.all([maintainPackageHolds(), maintainReminders()]);
}

function recentTravel() {
  // Skip historical confirmed trips whose final arrival or hotel check-out is >48h in the past
  // so completed bookings do not starve active upcoming trips from supplier refreshes.
  return sql`NOT COALESCE(
    CASE
      WHEN ${bookings.kind} = 'hotel' THEN (
        COALESCE(
          NULLIF(${bookings.providerResult}->>'check_out_date', ''),
          NULLIF(${bookings.offer}->>'check_out_date', ''),
          NULLIF(${bookings.offer}->'nuiteeStay'->>'checkOut', '')
        ) ~ '^\\d{4}-\\d{2}-\\d{2}'
        AND left(
          COALESCE(
            NULLIF(${bookings.providerResult}->>'check_out_date', ''),
            NULLIF(${bookings.offer}->>'check_out_date', ''),
            NULLIF(${bookings.offer}->'nuiteeStay'->>'checkOut', '')
          ),
          10
        ) < to_char((now() AT TIME ZONE 'UTC') - interval '48 hours', 'YYYY-MM-DD')
      )
      WHEN ${bookings.kind} = 'flight' THEN (
        (
          SELECT max(left(d, 10))
          FROM (
            SELECT COALESCE(NULLIF(seg->>'arriving_at', ''), NULLIF(seg->>'departing_at', '')) AS d
            FROM jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(${bookings.providerResult}->'slices') = 'array'
                  AND EXISTS (
                    SELECT 1 FROM jsonb_array_elements(${bookings.providerResult}->'slices') s0
                    WHERE jsonb_typeof(s0->'segments') = 'array' AND jsonb_array_length(s0->'segments') > 0
                  )
                THEN ${bookings.providerResult}->'slices'
                WHEN jsonb_typeof(${bookings.offer}->'slices') = 'array'
                THEN ${bookings.offer}->'slices'
                ELSE '[]'::jsonb
              END
            ) AS sl
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(sl->'segments') = 'array' THEN sl->'segments' ELSE '[]'::jsonb END
            ) AS seg
          ) dates
          WHERE d ~ '^\\d{4}-\\d{2}-\\d{2}'
        ) < to_char((now() AT TIME ZONE 'UTC') - interval '48 hours', 'YYYY-MM-DD')
      )
      ELSE false
    END,
    false
  )`;
}

async function maintainBookings() {
  await db.transaction(async (tx) => {
    const expired = await tx.delete(otaPrebookClaimsTable)
      .where(sql`${otaPrebookClaimsTable.createdAt} < now() - interval '2 minutes'`)
      .returning({ id: otaPrebookClaimsTable.attemptId });
    if (expired.length) await tx.update(bookings).set({ checkoutEditClaim: null })
      .where(inArray(bookings.checkoutEditClaim, expired.map(({ id }) => id)));
  });
  const stale = await db
    .update(bookings)
    .set({
      revision: sql`${bookings.revision}+1`,
      status: "requires_review",
      issue:
        "Fulfillment was interrupted. Reconcile with the recorded supplier before any further booking attempt.",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(bookings.status, "processing"),
        or(
          sql`(${bookings.supplier} <> 'bilalsadasub' AND (${bookings.supplier} <> 'nuitee' OR ${bookings.kind} <> 'flight'))`,
          isNull(bookings.providerBookingId),
          sql`${bookings.paidAt} < now() - interval '1 day'`,
        ),
        lt(bookings.updatedAt, new Date(Date.now() - 10 * 60000)),
      ),
    )
    .returning();
  for (const row of stale)
    await audit(row.id, "system", "interrupted_fulfillment_detected");
  const syncDeadline = Date.now() + 30000;
  const syncCutoff = sql`now() - CASE
    WHEN ${bookings.supplier} = 'bilalsadasub' AND ${bookings.status} <> 'confirmed' THEN interval '30 seconds'
      WHEN ${bookings.supplier} IN ('nuitee', 'travelport') AND ${bookings.status} IN ('processing', 'requires_review') THEN interval '2 minutes'
    ELSE interval '15 minutes' END`;
  const travelStillRecent = recentTravel();
  const sync = await db.query.otaBookingsTable.findMany({
    where: and(
      or(
        and(eq(bookings.status, "confirmed"), travelStillRecent),
        and(
          eq(bookings.supplier, "bilalsadasub"),
          inArray(bookings.status, ["processing", "requires_review"]),
          sql`${bookings.paidAt} > now() - interval '1 day'`,
        ),
        and(
          eq(bookings.supplier, "travelport"),
          eq(bookings.kind, "flight"),
          eq(bookings.status, "requires_review"),
          isNull(bookings.paymentIssue),
          sql`${bookings.providerResult}->>'awaitingTickets' = 'true'`,
          sql`${bookings.providerBookingId} IS NOT NULL`,
          sql`${bookings.paidAt} > now() - interval '1 day'`,
        ),
        and(
          eq(bookings.supplier, "nuitee"),
          or(
            eq(bookings.status, "requires_review"),
            and(
              eq(bookings.status, "processing"),
              eq(bookings.kind, "flight"),
              sql`${bookings.providerBookingId} IS NOT NULL`,
            ),
          ),
          sql`${bookings.paidAt} > now() - interval '1 day'`,
        ),
      ),
      or(
        isNull(bookings.syncAttemptAt),
        lt(bookings.syncAttemptAt, syncCutoff),
      ),
      or(isNull(bookings.syncedAt), lt(bookings.syncedAt, syncCutoff)),
    ),
    orderBy: [sql`${bookings.syncAttemptAt} ASC NULLS FIRST`, asc(bookings.id)],
    limit: 10,
  });
  for (const row of sync) {
    if (Date.now() >= syncDeadline) break;
    const [claimedSync] = await db
      .update(bookings)
      .set({ syncAttemptAt: new Date() })
      .where(
        and(
          eq(bookings.id, row.id),
          eq(bookings.revision, row.revision),
          or(
            isNull(bookings.syncAttemptAt),
            lt(bookings.syncAttemptAt, syncCutoff),
          ),
        ),
      )
      .returning();
    if (!claimedSync) continue;
    try {
      await refreshBooking(claimedSync);
    } catch {
      logger.warn({ bookingId: row.id }, "OTA supplier refresh unavailable");
    }
  }
  await publishBookingUpdates();
  const origin = otaAppOrigin();
  if (!origin) return;
  const notify = await db.query.otaBookingsTable.findMany({
    where: and(
      inArray(bookings.status, [
        "confirmed",
        "cancelled",
        "requires_review",
        "refunded",
      ]),
      isNull(bookings.notificationSentAt),
      or(
        isNull(bookings.notificationAttemptAt),
        lt(bookings.notificationAttemptAt, new Date(Date.now() - emailRetryMs)),
      ),
    ),
    limit: 10,
  });
  for (const row of notify) {
    const [claimed] = await db
      .update(bookings)
      .set({ notificationAttemptAt: new Date() })
      .where(
        and(
          eq(bookings.id, row.id),
          eq(bookings.status, row.status),
          eq(bookings.revision, row.revision),
          isNull(bookings.notificationSentAt),
          or(
            isNull(bookings.notificationAttemptAt),
            lt(
              bookings.notificationAttemptAt,
              new Date(Date.now() - emailRetryMs),
            ),
          ),
        ),
      )
      .returning();
    if (!claimed) continue;
    // A notification claim must not acknowledge a newer booking update which
    // arrived while email delivery was in flight.
    const url = `${origin}/travel/bookings/${row.id}`;
    const label =
      row.status === "refunded"
        ? "Your travel booking has been fully refunded"
        : row.status === "cancelled"
          ? "Your travel reservation has been cancelled; contact support about refund options"
          : row.providerNotice
            ? "There is an important update to your travel reservation"
            : row.status === "confirmed"
              ? "Your travel reservation is confirmed"
              : "Your travel reservation needs support review";
    const result = row.providerResult as any;
    const confirmationDetails: string[] = [];
    if (row.status === "confirmed" && result) {
      const reference = result.booking_reference || result.reference;
      if (reference)
        confirmationDetails.push(`Supplier reference: ${reference}`);
      const slices =
        Array.isArray(result.slices) &&
        result.slices.some((slice: any) => slice?.segments?.length)
          ? result.slices
          : (row.offer as { slices?: unknown })?.slices;
      if (row.kind === "flight" && result.itineraryReview === true) {
        confirmationDetails.push("Contact the travel team to confirm your latest flight schedule.");
      } else if (row.kind === "flight" && Array.isArray(slices)) {
        for (const slice of slices) {
          if (!Array.isArray(slice?.segments)) continue;
          for (const segment of slice.segments) {
            const route = `${segment?.origin?.iata_code || ""} ${segment?.departing_at || ""} → ${segment?.destination?.iata_code || ""} ${segment?.arriving_at || ""}`;
            const carrier = segment?.operating_carrier?.name;
            confirmationDetails.push(
              carrier ? `${route} · Operated by ${carrier}` : route,
            );
          }
        }
      }
    }
    const confirmationHtml = confirmationDetails
      .map((line) => `<p>${escapeEmailText(line)}</p>`)
      .join("");
    try {
      const sent = await sendEmail({
        to: (row.contact as any).email,
        subject: `${label} · ${row.reference}`,
        text: [
          `${label}.`,
          `Reference: ${row.reference}`,
          ...confirmationDetails,
          `Sign in to view your itinerary and status: ${url}. Please do not pay again if payment was received.`,
        ].join("\n"),
        html: `<p>${label}.</p><p>Reference: ${row.reference}</p>${confirmationHtml}<p><a href="${url}">Sign in to view your booking and travel documents</a></p><p>If your payment was received, please do not pay again.</p>`,
      });
      if (sent) {
        await db
          .update(bookings)
          .set({ notificationSentAt: new Date() })
          .where(
            and(
              eq(bookings.id, row.id),
              eq(bookings.status, claimed.status),
              eq(
                bookings.notificationAttemptAt,
                claimed.notificationAttemptAt!,
              ),
              eq(bookings.revision, claimed.revision),
            ),
          );
        await audit(row.id, "system", "customer_email_sent");
      }
    } catch {
      logger.warn(
        { bookingId: row.id },
        "OTA notification delivery unavailable",
      );
    }
  }
}
// Check persistent work even after a restart. A false positive costs some
// polling, so err towards keeping the normal cadence for unresolved records.
export async function pendingWorkerActivity(executor: Pick<typeof db,"execute"> = db) {
  const notices = process.env.PACKAGE_NOTICES === "off"
    ? sql`false` : sql`EXISTS(SELECT 1 FROM package_notices WHERE outcome IS NULL)`;
  const result = await executor.execute(sql`
    SELECT (COALESCE((SELECT (value->>'enabled')::boolean FROM site_settings WHERE key=${CONFIG_KEY}),
              ${process.env.AI_REGISTRATION_ENABLED === "true"})
            AND EXISTS(SELECT 1 FROM ai_registration_jobs j WHERE ${unblockedChannelJob})) AS chat,
      (SELECT extract(epoch FROM min(coalesce(notification_attempt_at, to_timestamp(0)))) * 1000 FROM ota_bookings
        WHERE ${!!otaAppOrigin()} AND status IN ('confirmed','cancelled','requires_review','refunded')
        AND notification_sent_at IS NULL) AS oldest_email,
      (EXISTS(SELECT 1 FROM ota_payment_jobs WHERE completed_at IS NULL
        AND (attempts < 10 OR locked_until IS NOT NULL))
      OR EXISTS(SELECT 1 FROM ota_duffel_events WHERE completed_at IS NULL AND attempts < 10)
      OR EXISTS(SELECT 1 FROM ota_prebook_claims)
      OR EXISTS(SELECT 1 FROM ota_bookings WHERE status='processing'
        OR (status='confirmed' AND ${recentTravel()})
        OR (status='requires_review' AND paid_at > now() - interval '1 day'))
      OR EXISTS(SELECT 1 FROM bookings WHERE status='pending' AND NOT is_archived
        AND parent_booking_id IS NULL AND total_price > 0 AND amount_paid=0
        AND capacity_hold_expires_at IS NOT NULL)
      OR ${notices}) AS maintenance
  `);
  const row = result.rows[0];
  if (typeof row?.chat !== "boolean" || typeof row?.maintenance !== "boolean")
    throw new Error("Worker activity unavailable");
  const remaining = row.oldest_email == null ? null :
    Number(row.oldest_email) + emailRetryMs - Date.now();
  if (remaining !== null && !Number.isFinite(remaining)) throw new Error("Invalid email retry time");
  return {
    chat: row.chat,
    maintenance: row.maintenance || (remaining !== null && remaining <= 0),
    ...(remaining !== null && remaining > 0 ? { retryMs: remaining } : {}),
  };
}

export function startOtaMaintenance(
  stages: { name: string; run: () => Promise<void> }[] = [
    { name: "payment queue", run: processOtaPayments },
    { name: "supplier inbox", run: processDuffelEvents },
    { name: "booking maintenance", run: maintainBookings },
    { name: "package holds", run: maintainPackageHolds },
    { name: "package notices", run: async () => (await import("../payments/packageNotices")).maintainNotices() },
    { name: "package reminders", run: maintainReminders },
  ],
  probe = pendingWorkerActivity,
  activity = workers,
) {
  // Slow provider requests in one stage must not stop the other queues or alerts.
  const independent = stages.map((stage) => {
    let running = false;
    return async () => {
      if (running) {
        activity.wakeMaintenance();
        return;
      }
      running = true;
      try {
        await stage.run();
      } catch (err) {
        activity.wakeMaintenance();
        logger.warn(
          { err, stage: stage.name },
          "OTA worker unavailable; check settings and OTA migrations",
        );
      } finally {
        running = false;
      }
    };
  });
  let inspecting = false;
  async function inspect() {
    if (process.env.FLYRAUDAH_IDLE_MODE === "off" || inspecting) return;
    inspecting = true;
    try {
      const pending = await probe();
      if (pending.chat) activity.wakeChat();
      if (pending.maintenance) activity.wakeMaintenance();
      if (pending.retryMs !== undefined) activity.scheduleRetry(pending.retryMs);
    } catch {
      // Missing schema and temporary failures must never put workers to sleep.
      activity.wakeChat();
      logger.warn("Worker activity check unavailable; keeping workers active");
    } finally {
      inspecting = false;
    }
  }
  let first = true;
  const timer = setInterval(() => {
    if (!activity.maintenanceDue() && !inspecting && !first) return;
    first = false;
    void inspect();
    for (const run of independent) void run();
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
