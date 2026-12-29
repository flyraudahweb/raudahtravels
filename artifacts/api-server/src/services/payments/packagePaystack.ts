import { db, paymentsTable, siteSettingsTable } from "@workspace/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { expiredUnpaidPaystackSession, getPaystackSessionTimeout, lookupPaystackTransaction, matchesPaystackBinding } from "./paystackProof";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const SESSION_TIMEOUT_CACHE_TTL_MS = 60_000;
const sessionTimeoutCache = new Map<string, { value: number; expiresAt: number }>();
const sessionTimeoutInFlight = new Map<string, Promise<number>>();

export function clearPaystackSessionTimeoutCache() {
  sessionTimeoutCache.clear();
  sessionTimeoutInFlight.clear();
}

export async function getCachedPaystackSessionTimeout(secret: string): Promise<number> {
  const key = secret.trim();
  if (!key) return getPaystackSessionTimeout(secret);
  const cacheKey = paystackKeyFingerprint(key);
  const now = Date.now();
  const cached = sessionTimeoutCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }
  const existing = sessionTimeoutInFlight.get(cacheKey);
  if (existing) return existing;
  const request = getPaystackSessionTimeout(key)
    .then((seconds) => {
      if (seconds > 0) {
        sessionTimeoutCache.set(cacheKey, {
          value: seconds,
          expiresAt: Date.now() + SESSION_TIMEOUT_CACHE_TTL_MS,
        });
      }
      return seconds;
    })
    .finally(() => {
      sessionTimeoutInFlight.delete(cacheKey);
    });
  sessionTimeoutInFlight.set(cacheKey, request);
  return request;
}

export async function getPackagePaystackKeys(executor: Transaction | typeof db = db) {
  const settings = await executor.query.siteSettingsTable.findMany({
    where: inArray(siteSettingsTable.key, ["paystack_public_key", "paystack_secret_key", "paystack_enabled"]),
  });
  const values = new Map(settings.map(({ key, value }) => [key, value]));
  const publicKey = values.get("paystack_public_key");
  const secretKey = values.get("paystack_secret_key");
  const resolvedPublicKey =
    typeof publicKey === "string" && publicKey.trim()
      ? publicKey.trim()
      : (process.env.PAYSTACK_PUBLIC_KEY ?? "").trim();
  const resolvedSecretKey =
    typeof secretKey === "string" && secretKey.trim()
      ? secretKey.trim()
      : (process.env.PAYSTACK_SECRET_KEY ?? "").trim();
  return {
    publicKey: resolvedPublicKey,
    secretKey: resolvedSecretKey,
    enabled: !values.has("paystack_enabled") || values.get("paystack_enabled") === true,
  };
}

export function packagePaystackMode(secret: string) {
  return /^sk_(test|live)_/.exec(secret)?.[1];
}

export function packageSalesModeAllowed(mode: string | undefined) {
  const configured = process.env.PACKAGE_PAYSTACK_MODE ??
    (process.env.NODE_ENV === "production" ? "live" : undefined);
  return !!mode && (!configured || mode === configured);
}

export function paystackKeyFingerprint(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

export function packageVerificationKey(attempt: {
  checkoutMode: string | null;
  checkoutKeyFingerprint: string | null;
}, currentKey: string) {
  const previous = process.env.PACKAGE_PAYSTACK_PREVIOUS_SECRET_KEY;
  if (previous && attempt.checkoutKeyFingerprint === paystackKeyFingerprint(previous) &&
      packagePaystackMode(previous) === attempt.checkoutMode) return previous;
  if (!attempt.checkoutMode || packagePaystackMode(currentKey) === attempt.checkoutMode) return currentKey;
  return "";
}

export function canPayPackage(
  booking: {
    status: string;
    isArchived: boolean;
    parentBookingId: string | null;
    totalPrice: string;
    amountPaid?: string;
    capacityHoldExpiresAt?: Date | null;
  },
  options?: { allowExpiredPendingHold?: boolean },
) {
  return (!booking.parentBookingId || Number(booking.totalPrice) > 0) && !booking.isArchived &&
    (booking.status === "confirmed" || (booking.status === "pending" &&
      (options?.allowExpiredPendingHold === true ||
        !booking.capacityHoldExpiresAt ||
        booking.capacityHoldExpiresAt.getTime() > Date.now() ||
        Number(booking.amountPaid) > 0)));
}

export function packageBalanceKobo(booking: { totalPrice: string; amountPaid: string }) {
  return Math.round(Number(booking.totalPrice) * 100) - Math.round(Number(booking.amountPaid) * 100);
}

export interface ExpiredCheckoutProbeEntry {
  reference: string | null;
  amount: string;
  bookingId: string;
  userId: string | null;
  status: string;
  checkoutUrl: string | null;
  checkoutInitializedAtMs: number | null;
  checkoutExpiresAtMs: number | null;
  checkoutMode: string | null;
  checkoutKeyFingerprint: string | null;
  canRetire: boolean;
}

export type ExpiredCheckoutProbeMap = Map<string, ExpiredCheckoutProbeEntry>;

type PaystackAttemptRow = typeof paymentsTable.$inferSelect;

function isAttemptStillActive(payment: {
  checkoutUrl: string | null;
  checkoutExpiresAt: Date | null;
  checkoutInitializedAt: Date | null;
}) {
  return (
    (Boolean(payment.checkoutUrl) &&
      Boolean(payment.checkoutExpiresAt) &&
      payment.checkoutExpiresAt!.getTime() > Date.now()) ||
    (!payment.checkoutUrl &&
      Boolean(payment.checkoutInitializedAt) &&
      Date.now() - payment.checkoutInitializedAt!.getTime() < 45000)
  );
}

function attemptSnapshot(payment: PaystackAttemptRow, canRetire: boolean): ExpiredCheckoutProbeEntry {
  return {
    reference: payment.reference || payment.paystackReference || null,
    amount: payment.amount,
    bookingId: payment.bookingId,
    userId: payment.userId,
    status: payment.status,
    checkoutUrl: payment.checkoutUrl,
    checkoutInitializedAtMs: payment.checkoutInitializedAt?.getTime() ?? null,
    checkoutExpiresAtMs: payment.checkoutExpiresAt?.getTime() ?? null,
    checkoutMode: payment.checkoutMode,
    checkoutKeyFingerprint: payment.checkoutKeyFingerprint,
    canRetire,
  };
}

function matchesProbeSnapshot(entry: ExpiredCheckoutProbeEntry, payment: PaystackAttemptRow): boolean {
  return (
    entry.reference === (payment.reference || payment.paystackReference || null) &&
    entry.amount === payment.amount &&
    entry.bookingId === payment.bookingId &&
    entry.userId === payment.userId &&
    entry.status === payment.status &&
    entry.checkoutUrl === payment.checkoutUrl &&
    entry.checkoutInitializedAtMs === (payment.checkoutInitializedAt?.getTime() ?? null) &&
    entry.checkoutExpiresAtMs === (payment.checkoutExpiresAt?.getTime() ?? null) &&
    entry.checkoutMode === payment.checkoutMode &&
    entry.checkoutKeyFingerprint === payment.checkoutKeyFingerprint
  );
}

async function verifyAttemptExpired(
  payment: PaystackAttemptRow,
  secretKey: string,
  timeouts: Map<string, Promise<number>>,
): Promise<boolean> {
  const reference = payment.reference || payment.paystackReference;
  if (!reference) return !payment.checkoutUrl && !payment.checkoutInitializedAt;
  const key = packageVerificationKey(payment, secretKey);
  const mode = packagePaystackMode(key);
  if (!mode) return false;
  const timeoutRequest = timeouts.get(key) ?? getCachedPaystackSessionTimeout(key);
  timeouts.set(key, timeoutRequest);
  const [timeout, proof] = await Promise.all([
    timeoutRequest,
    lookupPaystackTransaction(reference, key),
  ]);
  if (
    proof &&
    !matchesPaystackBinding(proof, {
      reference,
      amountKobo: Math.round(Number(payment.amount) * 100),
      bookingId: payment.bookingId,
      mode,
      purpose: "package",
      userId: payment.userId,
      packagePaymentId: payment.checkoutMode ? payment.id : undefined,
    })
  ) {
    return false;
  }
  return (
    expiredUnpaidPaystackSession(
      proof,
      mode,
      timeout,
      payment.checkoutExpiresAt,
      payment.createdAt,
    ) ||
    (!proof &&
      !!payment.checkoutInitializedAt &&
      !payment.checkoutUrl &&
      (!payment.checkoutKeyFingerprint ||
        payment.checkoutKeyFingerprint === paystackKeyFingerprint(key)))
  );
}

/**
 * Lock-free pre-probe for expired unretired pending/rejected Paystack attempts.
 * Call BEFORE entering `db.transaction` so Paystack HTTP calls never execute while
 * holding `bookings FOR UPDATE` locks, then pass the returned map into
 * `retireExpiredPackageCheckouts(tx, bookingIds, secretKey, preProbed)`.
 */
export async function probeExpiredPackageCheckouts(
  bookingIds: string[],
  secretKey?: string,
): Promise<ExpiredCheckoutProbeMap> {
  const results: ExpiredCheckoutProbeMap = new Map();
  const uniqueIds = [...new Set(bookingIds.filter(Boolean))];
  if (!uniqueIds.length) return results;

  const attempts = await db.query.paymentsTable.findMany({
    where: and(
      inArray(paymentsTable.bookingId, uniqueIds),
      eq(paymentsTable.method, "paystack"),
      inArray(paymentsTable.status, ["pending", "rejected"]),
      isNull(paymentsTable.checkoutRetiredAt),
    ),
  });
  if (!attempts.length) return results;

  const expiredCandidates: PaystackAttemptRow[] = [];
  for (const payment of attempts) {
    if (isAttemptStillActive(payment)) {
      results.set(payment.id, attemptSnapshot(payment, false));
    } else {
      expiredCandidates.push(payment);
    }
  }
  if (!expiredCandidates.length) return results;

  let resolvedSecret = typeof secretKey === "string" && secretKey.trim() ? secretKey.trim() : "";
  if (!resolvedSecret) {
    try {
      resolvedSecret = (await getPackagePaystackKeys(db)).secretKey;
    } catch {
      for (const payment of expiredCandidates) {
        results.set(payment.id, attemptSnapshot(payment, false));
      }
      return results;
    }
  }

  const timeouts = new Map<string, Promise<number>>();
  await Promise.all(
    expiredCandidates.map(async (payment) => {
      try {
        const canRetire = await verifyAttemptExpired(payment, resolvedSecret, timeouts);
        results.set(payment.id, attemptSnapshot(payment, canRetire));
      } catch {
        results.set(payment.id, attemptSnapshot(payment, false));
      }
    }),
  );
  return results;
}

// Call while holding the same booking locks used by settlement and initialization.
export async function retireExpiredPackageCheckouts(
  tx: Transaction,
  bookingIds: string[],
  secretKeyOrProbed?: string | ExpiredCheckoutProbeMap,
  preProbedArg?: ExpiredCheckoutProbeMap,
) {
  const uniqueIds = [...new Set(bookingIds.filter(Boolean))];
  if (!uniqueIds.length) return true;

  const explicitSecretKey = typeof secretKeyOrProbed === "string" ? secretKeyOrProbed.trim() : "";
  const preProbed = secretKeyOrProbed instanceof Map ? secretKeyOrProbed : preProbedArg;

  const attempts = await tx.query.paymentsTable.findMany({
    where: and(
      inArray(paymentsTable.bookingId, uniqueIds),
      eq(paymentsTable.method, "paystack"),
      inArray(paymentsTable.status, ["pending", "rejected"]),
      isNull(paymentsTable.checkoutRetiredAt),
    ),
  });
  if (!attempts.length) return true;
  if (attempts.some(isAttemptStillActive)) return false;

  const unprobed: PaystackAttemptRow[] = [];
  for (const payment of attempts) {
    const probed = preProbed?.get(payment.id);
    if (probed && matchesProbeSnapshot(probed, payment)) {
      if (!probed.canRetire) return false;
    } else {
      unprobed.push(payment);
    }
  }

  if (unprobed.length > 0) {
    try {
      const secretKey = explicitSecretKey || (await getPackagePaystackKeys(tx)).secretKey;
      const timeouts = new Map<string, Promise<number>>();
      const expired = await Promise.all(
        unprobed.map((payment) => verifyAttemptExpired(payment, secretKey, timeouts)),
      );
      if (!expired.every(Boolean)) return false;
    } catch {
      return false;
    }
  }

  await tx.update(paymentsTable).set({ checkoutRetiredAt: new Date() })
    .where(inArray(paymentsTable.id, attempts.map(({ id }) => id)));
  return true;
}
