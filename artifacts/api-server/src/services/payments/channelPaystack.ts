import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { bookingsTable, db, paymentsTable } from "@workspace/db";
import {
  getPackagePaystackKeys,
  packageBalanceKobo,
  packagePaystackMode,
  packageSalesModeAllowed,
  paystackKeyFingerprint,
} from "./packagePaystack";
import { getPaystackSessionTimeout } from "./paystackProof";

export interface ChannelPaystackCheckout {
  checkoutUrl: string;
  reference: string;
  amountNgn: number;
}

/**
 * Initializes a Paystack checkout session for a booking created via Telegram/WhatsApp
 * AI registration using the exact same `payments` table binding & metadata that
 * `/api/payments/paystack/webhook` verifies and settles automatically.
 * Returns null gracefully if Paystack is disabled or unconfigured.
 */
export async function createChannelPaystackCheckout(
  booking: Pick<
    typeof bookingsTable.$inferSelect,
    "id" | "reference" | "userId" | "email" | "fullName" | "totalPrice" | "amountPaid"
  >,
): Promise<ChannelPaystackCheckout | null> {
  const balanceKobo = packageBalanceKobo(booking);
  if (balanceKobo <= 0) return null;

  const { enabled, secretKey } = await getPackagePaystackKeys();
  const mode = packagePaystackMode(secretKey);
  if (!enabled || !secretKey || !mode || !packageSalesModeAllowed(mode)) {
    return null;
  }

  // Reuse an active unexpired Paystack checkout if one already exists for this booking
  const existing = await db.query.paymentsTable.findFirst({
    where: and(
      eq(paymentsTable.bookingId, booking.id),
      eq(paymentsTable.method, "paystack"),
      eq(paymentsTable.status, "pending"),
      isNull(paymentsTable.checkoutRetiredAt),
    ),
  });
  if (
    existing?.checkoutUrl &&
    (!existing.checkoutExpiresAt || existing.checkoutExpiresAt.getTime() > Date.now() + 60_000)
  ) {
    return {
      checkoutUrl: existing.checkoutUrl,
      reference: existing.reference || "",
      amountNgn: Number(existing.amount),
    };
  }

  const paymentId = randomUUID();
  const reference = `RDH-${randomUUID()}`;
  const amountNgn = Number((balanceKobo / 100).toFixed(2));
  const appUrl = (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, "");
  const payerEmail =
    booking.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(booking.email)
      ? booking.email
      : `pilgrim-${booking.id.slice(0, 8)}@flyraudah.com.ng`;

  const timeoutSeconds = await getPaystackSessionTimeout(secretKey).catch(() => 1800);
  const initializedAt = new Date();
  const expiresAt = timeoutSeconds > 0 ? new Date(initializedAt.getTime() + timeoutSeconds * 1000) : null;

  const response = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      email: payerEmail,
      amount: balanceKobo,
      currency: "NGN",
      reference,
      callback_url: `${appUrl}/api/payments/paystack/channel-return`,
      metadata: {
        type: "package_booking",
        bookingId: booking.id,
        userId: booking.userId,
        packagePaymentId: paymentId,
        bookingReference: booking.reference,
        pilgrimName: booking.fullName || undefined,
      },
    }),
  });

  if (!response.ok) return null;
  const payload = (await response.json()) as {
    status?: boolean;
    data?: { authorization_url?: string; access_code?: string; reference?: string };
  };
  const checkoutUrl = payload.data?.authorization_url;
  if (!payload.status || !checkoutUrl || payload.data?.reference !== reference) return null;

  await db.insert(paymentsTable).values({
    id: paymentId,
    bookingId: booking.id,
    userId: booking.userId,
    amount: amountNgn.toFixed(2),
    method: "paystack",
    status: "pending",
    reference,
    checkoutUrl,
    checkoutAccessCode: payload.data?.access_code || null,
    checkoutInitializedAt: initializedAt,
    checkoutExpiresAt: expiresAt,
    checkoutMode: mode,
    checkoutKeyFingerprint: paystackKeyFingerprint(secretKey),
    notes: "Paystack checkout initialized from AI registration channel",
  });

  return { checkoutUrl, reference, amountNgn };
}
