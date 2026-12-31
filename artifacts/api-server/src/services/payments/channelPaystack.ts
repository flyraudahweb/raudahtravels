import { awaitingFlight } from "../registration/packageFlights";
import { creditMatches, balanceReviewMessage } from "./financeReview";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { bookingsTable, db, paymentsTable } from "@workspace/db";
import {
  getCachedPaystackSessionTimeout,
  getPackagePaystackKeys,
  packageBalanceKobo,
  packagePaystackMode,
  packageSalesModeAllowed,
  canPayPackage,
  probeExpiredPackageCheckouts,
  retireExpiredPackageCheckouts,
  paystackKeyFingerprint,
} from "./packagePaystack";

export interface ChannelPaystackCheckout {
  checkoutUrl: string;
  reference: string;
  amountNgn: number;
  expiresAt?: string | null;
  reused?: boolean;
  mode?: string;
}

export interface ChannelPaymentLinkOptions {
  /** Request a new link only if the prior attempt is safely retired. */
  regenerate?: boolean;
}

export interface ActiveBookingPaymentLink {
  checkoutUrl: string;
  reference: string;
  amountNgn: number;
  expiresAt: string | null;
  status: string;
  createdAt: string;
  expired: boolean;
}

export class ChannelPaystackError extends Error {
  constructor(
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = "ChannelPaystackError";
  }
}

type ChannelBookingSummary = Pick<
  typeof bookingsTable.$inferSelect,
  "id" | "reference" | "userId" | "email" | "fullName" | "totalPrice" | "amountPaid"
> & {
  status?: string;
  isArchived?: boolean;
};

/**
 * Generates (or reuses) a canonical **full-amount** Paystack checkout payment link
 * for a booking, bound to the exact `payments` table schema that
 * `/api/payments/paystack/webhook` and `/api/payments/paystack/channel-return`
 * automatically verify and settle.
 *
 * Always charges 100% of the remaining booking balance — partial payment links are
 * intentionally disallowed so pilgrims complete full payment in one checkout.
 */
export async function createChannelPaystackPaymentLink(
  booking: ChannelBookingSummary,
  options: ChannelPaymentLinkOptions = {},
): Promise<ChannelPaystackCheckout> {
  if (booking.status === "cancelled" || booking.isArchived) {
    throw new ChannelPaystackError("Cannot generate a payment link for a cancelled or archived booking.", 409);
  }

  const initialBalanceKobo = packageBalanceKobo(booking);
  if (initialBalanceKobo <= 0) {
    throw new ChannelPaystackError("This booking is already paid in full.", 409);
  }

  const { enabled, secretKey } = await getPackagePaystackKeys();
  const mode = packagePaystackMode(secretKey);
  if (!enabled || !secretKey || !mode) {
    throw new ChannelPaystackError(
      "Paystack is disabled or missing its secret key in Admin Settings.",
      503,
    );
  }
  if (!packageSalesModeAllowed(mode)) {
    throw new ChannelPaystackError(
      "Paystack is using a test key while production requires a live Paystack key.",
      503,
    );
  }

  const fingerprint = paystackKeyFingerprint(secretKey);

  // Prefetch Paystack session timeout and pre-probe any expired checkouts OUTSIDE
  // `db.transaction` so external HTTP calls never run while holding `bookings FOR UPDATE`.
  const [preProbed, prefetchedTimeout] = await Promise.all([
    probeExpiredPackageCheckouts([booking.id], secretKey),
    getCachedPaystackSessionTimeout(secretKey).catch(() => 0),
  ]);

  // Step 1: Under a booking lock, compute the authoritative full balance and check for an existing active link
  const prep = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM bookings WHERE id = ${booking.id} FOR UPDATE`);
    const freshBooking = await tx.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, booking.id),
      columns: { id: true, packageId: true, packageDateId: true, userId: true, status: true, isArchived: true, totalPrice: true, amountPaid: true, parentBookingId: true, capacityHoldExpiresAt: true },
    });
    if (!freshBooking) throw new ChannelPaystackError("Booking not found.", 404);
    if (!canPayPackage(freshBooking) || freshBooking.userId !== booking.userId) {
      throw new ChannelPaystackError("Cannot generate a payment link for a cancelled or archived booking.", 409);
    }
    if (await awaitingFlight(tx, freshBooking)) throw new ChannelPaystackError("Contact support to confirm your flight before payment.", 409);
    if (!await creditMatches(tx, freshBooking)) throw new ChannelPaystackError(balanceReviewMessage, 409);
    const fullBalanceKobo = packageBalanceKobo(freshBooking);
    if (fullBalanceKobo <= 0) {
      throw new ChannelPaystackError("This booking is already paid in full.", 409);
    }
    const fullAmountNgn = Number((fullBalanceKobo / 100).toFixed(2));

    const attempts = await tx.query.paymentsTable.findMany({
      limit: 2,
      where: and(
        eq(paymentsTable.bookingId, booking.id),
        eq(paymentsTable.method, "paystack"),
        inArray(paymentsTable.status, ["pending", "rejected"]),
        isNull(paymentsTable.checkoutRetiredAt),
      ),
      orderBy: desc(paymentsTable.createdAt),
    });

    if (attempts.length > 1)
      throw new ChannelPaystackError("Multiple Paystack attempts require reconciliation.", 409);
    const active = attempts[0];
    if (active) {
      const existingKobo = Math.round(Number(active.amount) * 100);
      const stillValid =
        active.status === "pending" &&
        Boolean(active.checkoutUrl) &&
        !!active.checkoutExpiresAt && active.checkoutExpiresAt.getTime() > Date.now();
      const sameMode = active.checkoutMode === mode && active.checkoutKeyFingerprint === fingerprint && !active.isArchived;

      // Only reuse when the active link matches the exact full remaining balance
      if (!options.regenerate && stillValid && existingKobo === fullBalanceKobo && sameMode) {
        return {
          action: "reuse" as const,
          payment: active,
          fullBalanceKobo,
          fullAmountNgn,
        };
      }
      // Verify all outstanding attempts under the same lock used for settlement.
      if (!await retireExpiredPackageCheckouts(tx, [booking.id], secretKey, preProbed)) {
        throw new ChannelPaystackError("An earlier payment may still complete. Reuse the existing link or wait for verified expiry.", 409);
      }
    }

    const timeout = prefetchedTimeout;
    if (!timeout) throw new ChannelPaystackError("A verified Paystack session timeout is required.", 503);
    const paymentId = randomUUID();
    const reference = `RDH-${randomUUID()}`;
    const initializedAt = new Date();
    const [created] = await tx
      .insert(paymentsTable)
      .values({
        id: paymentId,
        bookingId: booking.id,
        userId: booking.userId,
        amount: fullAmountNgn.toFixed(2),
        method: "paystack",
        status: "pending",
        reference,
        checkoutInitializedAt: initializedAt,
        checkoutExpiresAt: null,
        checkoutMode: mode,
        checkoutKeyFingerprint: fingerprint,
        notes: "Full-amount Paystack payment link initialized from AI registration",
      })
      .returning();
    return {
      action: "initialize" as const,
      payment: created,
      timeout,
      fullBalanceKobo,
      fullAmountNgn,
    };
  });

  if (prep.action === "reuse") {
    return {
      checkoutUrl: prep.payment.checkoutUrl!,
      reference: prep.payment.reference || "",
      amountNgn: Number(prep.payment.amount),
      expiresAt: prep.payment.checkoutExpiresAt ? prep.payment.checkoutExpiresAt.toISOString() : null,
      reused: true,
      mode: prep.payment.checkoutMode || mode,
    };
  }

  const { fullBalanceKobo, fullAmountNgn, timeout } = prep;
  const draftPayment = prep.payment;
  if (!draftPayment || !draftPayment.reference) {
    throw new ChannelPaystackError("Could not prepare Paystack payment record.", 500);
  }

  // Step 3: Initialize Paystack transaction outside DB transaction locks
  const appUrl = (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, "");
  const payerEmail =
    booking.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)
      ? booking.email
      : `pilgrim-${booking.id.slice(0, 8)}@flyraudah.com.ng`;

  let checkoutUrl: string | undefined;
  let accessCode: string | null = null;
  try {
    const response = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: payerEmail,
        amount: fullBalanceKobo,
        currency: "NGN",
        reference: draftPayment.reference,
        callback_url: `${appUrl}/api/payments/paystack/channel-return`,
        metadata: {
          type: "package_booking",
          paymentMode: "full",
          merchantName: "Raudah Travels & Tours",
          bookingId: booking.id,
          userId: booking.userId,
          packagePaymentId: draftPayment.id,
          bookingReference: booking.reference,
          pilgrimName: booking.fullName || undefined,
          custom_fields: [
            {
              display_name: "Merchant",
              variable_name: "merchant_name",
              value: "Raudah Travels & Tours",
            },
            {
              display_name: "Booking Reference",
              variable_name: "booking_reference",
              value: booking.reference || booking.id,
            },
            ...(booking.fullName
              ? [
                  {
                    display_name: "Pilgrim",
                    variable_name: "pilgrim_name",
                    value: booking.fullName,
                  },
                ]
              : []),
          ],
        },
      }),
    });

    const payload = (await response.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url?: string; access_code?: string; reference?: string };
    } | null;

    if (!response.ok || !payload?.status || !payload.data?.authorization_url || payload.data.reference !== draftPayment.reference) {
      throw new ChannelPaystackError(
        payload?.message ? `Paystack rejected initialization: ${payload.message}` : "Paystack could not create a payment link.",
        502,
      );
    }
    if (!/^https:\/\/checkout\.paystack\.com\/[A-Za-z0-9_-]+$/.test(payload.data.authorization_url))
      throw new ChannelPaystackError("Invalid Paystack checkout address.", 502);
    checkoutUrl = payload.data.authorization_url;
    accessCode = payload.data.access_code || null;
  } catch (err) {
    // No URL was published. Do not retire an uncertain gateway result on a network error.
    if (err instanceof ChannelPaystackError) throw err;
    throw new ChannelPaystackError("Paystack is temporarily unreachable. Please retry.", 502);
  }

  const expiresAt = new Date(Date.now() + timeout * 1000);
  await db.transaction(async tx => {
    const [current] = await tx.select().from(bookingsTable)
      .where(eq(bookingsTable.id, booking.id)).for("update");
    if (!current || current.userId !== booking.userId || !canPayPackage(current) ||
        packageBalanceKobo(current) !== fullBalanceKobo || expiresAt.getTime() <= Date.now())
      throw new ChannelPaystackError("The booking changed. Refresh before sending a payment link.", 409);
    const [saved] = await tx.update(paymentsTable).set({
      checkoutUrl,
      checkoutAccessCode: accessCode,
      checkoutExpiresAt: expiresAt,
    })
      .where(and(eq(paymentsTable.id, draftPayment.id), eq(paymentsTable.bookingId, current.id),
        eq(paymentsTable.status, "pending"), eq(paymentsTable.isArchived, false),
        eq(paymentsTable.amount, draftPayment.amount), eq(paymentsTable.checkoutInitializedAt, draftPayment.checkoutInitializedAt!),
        isNull(paymentsTable.checkoutRetiredAt),
        isNull(paymentsTable.checkoutUrl))).returning({ id: paymentsTable.id });
    if (!saved) throw new ChannelPaystackError("This checkout is no longer current. Refresh the booking.", 409);
  });

  return {
    checkoutUrl,
    reference: draftPayment.reference,
    amountNgn: fullAmountNgn,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    reused: false,
    mode,
  };
}

/**
 * Best-effort wrapper preserved for non-blocking post-approval / instant-book flows.
 * Returns null gracefully if Paystack is disabled, already paid, or temporarily unavailable.
 */
export async function createChannelPaystackCheckout(
  booking: ChannelBookingSummary,
): Promise<ChannelPaystackCheckout | null> {
  try {
    return await createChannelPaystackPaymentLink(booking);
  } catch {
    return null;
  }
}

/**
 * Returns the latest Paystack payment link per booking ID for display in Admin AI Registrations.
 */
export async function getLatestBookingPaymentLinks(
  bookingIds: string[],
): Promise<Map<string, ActiveBookingPaymentLink>> {
  const result = new Map<string, ActiveBookingPaymentLink>();
  const uniqueIds = [...new Set(bookingIds.filter(Boolean))];
  if (!uniqueIds.length) return result;

  const rows = await db
    .select({
      bookingId: paymentsTable.bookingId,
      checkoutUrl: paymentsTable.checkoutUrl,
      reference: paymentsTable.reference,
      amount: paymentsTable.amount,
      checkoutExpiresAt: paymentsTable.checkoutExpiresAt,
      status: paymentsTable.status,
      createdAt: paymentsTable.createdAt,
      checkoutRetiredAt: paymentsTable.checkoutRetiredAt,
    })
    .from(paymentsTable)
    .where(
      and(
        inArray(paymentsTable.bookingId, uniqueIds),
        eq(paymentsTable.isArchived, false),
        eq(paymentsTable.status, "pending"),
        isNull(paymentsTable.checkoutRetiredAt),
        eq(paymentsTable.method, "paystack"),
      ),
    )
    .orderBy(desc(paymentsTable.createdAt));

  const now = Date.now();
  for (const row of rows) {
    if (!row.checkoutUrl || result.has(row.bookingId)) continue;
    if (!row.checkoutExpiresAt) continue;
    result.set(row.bookingId, {
      checkoutUrl: row.checkoutUrl,
      reference: row.reference || "",
      amountNgn: Number(row.amount),
      expiresAt: row.checkoutExpiresAt ? row.checkoutExpiresAt.toISOString() : null,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      expired: Boolean(row.checkoutExpiresAt && row.checkoutExpiresAt.getTime() <= now),
    });
  }
  return result;
}
