import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { bookingsTable, db, paymentsTable } from "@workspace/db";
import {
  getPackagePaystackKeys,
  packageBalanceKobo,
  packagePaystackMode,
  packageSalesModeAllowed,
  packageVerificationKey,
  paystackKeyFingerprint,
} from "./packagePaystack";
import {
  expiredUnpaidPaystackSession,
  getPaystackSessionTimeout,
  lookupPaystackTransaction,
} from "./paystackProof";

export interface ChannelPaystackCheckout {
  checkoutUrl: string;
  reference: string;
  amountNgn: number;
  expiresAt?: string | null;
  reused?: boolean;
  mode?: string;
}

export interface ChannelPaymentLinkOptions {
  /** Force generating a brand-new Paystack checkout link (retiring any unpaid active link). */
  regenerate?: boolean;
  /** Optional custom amount in NGN (defaults to full remaining booking balance). */
  amountNgn?: number;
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
 * Generates (or reuses) a canonical Paystack checkout payment link for a booking,
 * bound to the exact `payments` table schema that `/api/payments/paystack/webhook`
 * and `/api/payments/paystack/channel-return` automatically verify and settle.
 *
 * Throws `ChannelPaystackError` with an operator-readable message when Paystack
 * cannot or should not issue a link (already paid, Paystack disabled, etc.).
 */
export async function createChannelPaystackPaymentLink(
  booking: ChannelBookingSummary,
  options: ChannelPaymentLinkOptions = {},
): Promise<ChannelPaystackCheckout> {
  if (booking.status === "cancelled" || booking.isArchived) {
    throw new ChannelPaystackError("Cannot generate a payment link for a cancelled or archived booking.", 409);
  }

  const balanceKobo = packageBalanceKobo(booking);
  if (balanceKobo <= 0) {
    throw new ChannelPaystackError("This booking is already fully paid.", 409);
  }

  let requestedKobo = balanceKobo;
  if (options.amountNgn !== undefined) {
    const parsedKobo = Math.round(options.amountNgn * 100);
    if (!Number.isSafeInteger(parsedKobo) || parsedKobo <= 0) {
      throw new ChannelPaystackError("Enter a valid payment amount in Naira.", 400);
    }
    const minKobo = Math.min(balanceKobo, 100_000); // ₦1,000 minimum unless remaining balance is smaller
    if (parsedKobo < minKobo) {
      throw new ChannelPaystackError(
        `Minimum payment link amount is ₦${(minKobo / 100).toLocaleString("en-NG")}.`,
        400,
      );
    }
    if (parsedKobo > balanceKobo) {
      throw new ChannelPaystackError(
        `Amount cannot exceed the remaining balance of ₦${(balanceKobo / 100).toLocaleString("en-NG")}.`,
        400,
      );
    }
    requestedKobo = parsedKobo;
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
  const amountNgn = Number((requestedKobo / 100).toFixed(2));

  // Step 1: Under a booking lock, either reuse an active matching link or inspect an existing one
  const prep = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM bookings WHERE id = ${booking.id} FOR UPDATE`);
    const freshBooking = await tx.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, booking.id),
      columns: { id: true, status: true, isArchived: true, totalPrice: true, amountPaid: true },
    });
    if (!freshBooking) throw new ChannelPaystackError("Booking not found.", 404);
    if (freshBooking.status === "cancelled" || freshBooking.isArchived) {
      throw new ChannelPaystackError("Cannot generate a payment link for a cancelled or archived booking.", 409);
    }
    const freshBalanceKobo = packageBalanceKobo(freshBooking);
    if (freshBalanceKobo <= 0) {
      throw new ChannelPaystackError("This booking is already fully paid.", 409);
    }
    if (requestedKobo > freshBalanceKobo) {
      throw new ChannelPaystackError(
        `Amount exceeds remaining balance of ₦${(freshBalanceKobo / 100).toLocaleString("en-NG")}.`,
        400,
      );
    }

    const active = await tx.query.paymentsTable.findFirst({
      where: and(
        eq(paymentsTable.bookingId, booking.id),
        eq(paymentsTable.method, "paystack"),
        inArray(paymentsTable.status, ["pending", "rejected"]),
        isNull(paymentsTable.checkoutRetiredAt),
      ),
      orderBy: desc(paymentsTable.createdAt),
    });

    if (active) {
      const existingKobo = Math.round(Number(active.amount) * 100);
      const stillValid =
        active.status === "pending" &&
        Boolean(active.checkoutUrl) &&
        (!active.checkoutExpiresAt || active.checkoutExpiresAt.getTime() > Date.now() + 60_000);
      const sameMode = !active.checkoutMode || active.checkoutMode === mode;

      if (!options.regenerate && stillValid && existingKobo === requestedKobo && sameMode) {
        return {
          action: "reuse" as const,
          payment: active,
        };
      }
      return {
        action: "replace" as const,
        existing: active,
      };
    }

    const paymentId = randomUUID();
    const reference = `RDH-${randomUUID()}`;
    const initializedAt = new Date();
    const [created] = await tx
      .insert(paymentsTable)
      .values({
        id: paymentId,
        bookingId: booking.id,
        userId: booking.userId,
        amount: amountNgn.toFixed(2),
        method: "paystack",
        status: "pending",
        reference,
        checkoutInitializedAt: initializedAt,
        checkoutMode: mode,
        checkoutKeyFingerprint: fingerprint,
        notes: "Paystack payment link initialized from AI registration",
      })
      .returning();
    return {
      action: "initialize" as const,
      payment: created,
    };
  });

  if (prep.action === "reuse" && prep.payment.checkoutUrl) {
    return {
      checkoutUrl: prep.payment.checkoutUrl,
      reference: prep.payment.reference || "",
      amountNgn: Number(prep.payment.amount),
      expiresAt: prep.payment.checkoutExpiresAt ? prep.payment.checkoutExpiresAt.toISOString() : null,
      reused: true,
      mode: prep.payment.checkoutMode || mode,
    };
  }

  let draftPayment = prep.action === "initialize" ? prep.payment : null;

  // Step 2: If replacing an active checkout, verify it wasn't paid on Paystack before retiring
  if (prep.action === "replace") {
    const existing = prep.existing;
    const ref = existing.reference || existing.paystackReference;
    if (ref) {
      const verifyKey = packageVerificationKey(existing, secretKey);
      const verifyMode = packagePaystackMode(verifyKey);
      if (verifyKey && verifyMode) {
        try {
          const gateway = await lookupPaystackTransaction(ref, verifyKey);
          if (gateway?.status === "success") {
            throw new ChannelPaystackError(
              "A payment for this booking was already completed on Paystack and is settling. Refresh before generating another link.",
              409,
            );
          }
          // If not regenerating and not expired, check whether Paystack thinks it's active in an ambiguous state
          if (!options.regenerate && existing.status === "pending" && gateway && !["abandoned", "failed", "timeout"].includes(gateway.status)) {
            const timeout = await getPaystackSessionTimeout(verifyKey).catch(() => 1800);
            if (!expiredUnpaidPaystackSession(gateway, verifyMode, timeout, existing.checkoutExpiresAt, existing.createdAt)) {
              throw new ChannelPaystackError(
                "A previous Paystack checkout is currently in progress. Wait a moment or check 'Generate a fresh link' after confirming unpaid.",
                409,
              );
            }
          }
        } catch (err) {
          if (err instanceof ChannelPaystackError) throw err;
          // If Paystack verify timed out while regenerating an obviously expired/empty attempt, allow retirement only if locally expired or empty
          const locallyExpired =
            existing.status === "rejected" ||
            !existing.checkoutUrl ||
            Boolean(existing.checkoutExpiresAt && existing.checkoutExpiresAt.getTime() <= Date.now());
          if (!locallyExpired) {
            throw new ChannelPaystackError(
              "Could not verify the previous Paystack payment status right now. Please retry shortly.",
              503,
            );
          }
        }
      }
    }

    draftPayment = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM bookings WHERE id = ${booking.id} FOR UPDATE`);
      await tx
        .update(paymentsTable)
        .set({ checkoutRetiredAt: new Date() })
        .where(
          and(
            eq(paymentsTable.bookingId, booking.id),
            eq(paymentsTable.method, "paystack"),
            inArray(paymentsTable.status, ["pending", "rejected"]),
            isNull(paymentsTable.checkoutRetiredAt),
          ),
        );
      const paymentId = randomUUID();
      const reference = `RDH-${randomUUID()}`;
      const [created] = await tx
        .insert(paymentsTable)
        .values({
          id: paymentId,
          bookingId: booking.id,
          userId: booking.userId,
          amount: amountNgn.toFixed(2),
          method: "paystack",
          status: "pending",
          reference,
          checkoutInitializedAt: new Date(),
          checkoutMode: mode,
          checkoutKeyFingerprint: fingerprint,
          notes: "Paystack payment link initialized from AI registration",
        })
        .returning();
      return created;
    });
  }

  if (!draftPayment || !draftPayment.reference) {
    throw new ChannelPaystackError("Could not prepare Paystack payment record.", 500);
  }

  // Step 3: Initialize Paystack transaction outside DB transaction locks
  const appUrl = (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, "");
  const payerEmail =
    booking.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)
      ? booking.email
      : `pilgrim-${booking.id.slice(0, 8)}@flyraudah.com.ng`;

  const timeoutSeconds = await getPaystackSessionTimeout(secretKey).catch(() => 1800);
  const initializedAt = draftPayment.checkoutInitializedAt ?? new Date();
  const expiresAt = timeoutSeconds > 0 ? new Date(initializedAt.getTime() + timeoutSeconds * 1000) : null;

  let checkoutUrl: string | undefined;
  let accessCode: string | null = null;
  try {
    const response = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: payerEmail,
        amount: requestedKobo,
        currency: "NGN",
        reference: draftPayment.reference,
        callback_url: `${appUrl}/api/payments/paystack/channel-return`,
        metadata: {
          type: "package_booking",
          bookingId: booking.id,
          userId: booking.userId,
          packagePaymentId: draftPayment.id,
          bookingReference: booking.reference,
          pilgrimName: booking.fullName || undefined,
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
    checkoutUrl = payload.data.authorization_url;
    accessCode = payload.data.access_code || null;
  } catch (err) {
    // Retire unpublished draft so retries aren't blocked by payments_active_online_checkout
    await db
      .update(paymentsTable)
      .set({ checkoutRetiredAt: new Date() })
      .where(eq(paymentsTable.id, draftPayment.id))
      .catch(() => {});
    if (err instanceof ChannelPaystackError) throw err;
    throw new ChannelPaystackError("Paystack is temporarily unreachable. Please retry.", 502);
  }

  await db
    .update(paymentsTable)
    .set({
      checkoutUrl,
      checkoutAccessCode: accessCode,
      checkoutExpiresAt: expiresAt,
    })
    .where(eq(paymentsTable.id, draftPayment.id));

  return {
    checkoutUrl,
    reference: draftPayment.reference,
    amountNgn,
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
        eq(paymentsTable.method, "paystack"),
      ),
    )
    .orderBy(desc(paymentsTable.createdAt));

  const now = Date.now();
  for (const row of rows) {
    if (!row.checkoutUrl || result.has(row.bookingId)) continue;
    // Prefer unretired/active link; if only retired exists, still skip retired pending unless nothing else
    if (row.checkoutRetiredAt && row.status !== "verified") continue;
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
