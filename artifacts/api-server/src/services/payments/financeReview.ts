import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const balanceReviewMessage = "The booking balance needs finance review. Please contact support before paying again.";
export const duplicateMessage = "This transfer reference was already verified. Check the original bank entry before crediting it again.";

// The caller holds the booking row lock. Never silently repair a historic mismatch while taking money.
export async function creditMatches(tx: Tx, booking: { id: string; amountPaid: string }) {
  const result = await tx.execute(sql`
    SELECT COALESCE(SUM(amount), 0) = ${booking.amountPaid}::numeric AS matches
    FROM payments WHERE booking_id = ${booking.id} AND status = 'verified' AND NOT is_archived
  `);
  return result.rows[0]?.matches === true;
}

// Serialize the same proof across different bookings. Check after acquiring the lock
// so READ COMMITTED sees the winning transaction. Include archived verified proofs.
export async function duplicateTransfer(tx: Pick<Tx, "execute">, method: string, ref?: string | null, exceptId?: string) {
  if (!["bank_transfer", "ussd"].includes(method) || ref == null || ref === "") return false;
  if (typeof ref !== "string" || !ref.trim()) return true;
  const key = sql`lower(btrim(${ref.trim()}::text))`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bank-proof:' || ${key}, 0))`);
  const found = await tx.execute(sql`SELECT 1 FROM payments
    WHERE method IN ('bank_transfer','ussd') AND status='verified'
    AND lower(btrim(reference))=${key} AND id IS DISTINCT FROM ${exceptId ?? null}
    LIMIT 1`);
  return found.rows.length > 0;
}

// One snapshot. Expose only booking references and reconciliation totals to finance.
export const creditLedger = sql`
    WITH repeated AS (
      SELECT lower(btrim(reference)) ref, count(*) FILTER (WHERE status='verified') verified_count
      FROM payments
      WHERE method IN ('bank_transfer','ussd') AND nullif(btrim(reference),'') IS NOT NULL
        AND (status='verified' OR (status='pending' AND NOT is_archived))
      GROUP BY 1 HAVING count(*) > 1
    ), ledger AS (
      SELECT b.id, b.reference, b.status, b.total_price, b.amount_paid,
        coalesce(sum(p.amount) FILTER (WHERE p.status='verified'),0) AS verified,
        coalesce(sum(p.amount) FILTER (WHERE p.status='pending' AND p.checkout_retired_at IS NULL
          AND (p.checkout_expires_at IS NULL OR p.checkout_expires_at>now())),0) AS awaiting,
        -- A pending copy flags the new submission, never the original verified payer.
        bool_or(d.ref IS NOT NULL AND (p.status='pending' OR
          (p.status='verified' AND d.verified_count>1))) AS duplicate,
        bool_or(p.method='paystack' AND p.status='verified' AND p.checkout_mode='test') AS test_payment,
        bool_or(p.method='paystack' AND p.status='verified' AND s.reference IS NULL) AS missing_proof
      FROM bookings b LEFT JOIN payments p ON p.booking_id=b.id AND NOT p.is_archived
      LEFT JOIN repeated d ON p.method IN ('bank_transfer','ussd') AND lower(btrim(p.reference))=d.ref
      LEFT JOIN paystack_settlements s ON s.package_payment_id=p.id AND s.reference=p.reference
        AND s.kind='package' AND s.booking_id=b.id AND s.amount_kobo=p.amount*100
        AND s.mode=coalesce(p.checkout_mode,'live')
      WHERE NOT b.is_archived GROUP BY b.id
    ) SELECT * FROM ledger
`;

export async function paymentReview(offset = 0) {
  const result = await db.execute(sql`
    WITH ledger AS (${creditLedger}), flags AS (
      SELECT *, array_remove(ARRAY[
        CASE WHEN test_payment THEN 'Paystack test credit' END,
        CASE WHEN missing_proof THEN 'Missing Paystack settlement' END,
        CASE WHEN amount_paid<>verified THEN 'Saved credit differs' END,
        CASE WHEN verified>total_price THEN 'Excess credit' END,
        CASE WHEN duplicate THEN 'Repeated transfer reference' END,
        CASE WHEN awaiting>0 AND awaiting+verified>total_price THEN 'Pending exceeds balance' END,
        CASE WHEN status IN ('confirmed','completed') AND verified<total_price THEN 'Confirmed with balance due' END,
        CASE WHEN status='cancelled' AND verified>0 THEN 'Cancelled with credit' END
      ],NULL) reasons FROM ledger
    )
    SELECT reference, total_price, amount_paid, verified, awaiting, reasons, count(*) over()::int as total
    FROM flags WHERE cardinality(reasons)>0 ORDER BY missing_proof DESC NULLS LAST,
      (amount_paid<>verified) DESC, (verified>total_price) DESC, duplicate DESC, reference
    LIMIT 50 OFFSET ${offset}
  `);
  return { total: Number(result.rows[0]?.total ?? 0), rows: result.rows };
}

// On-demand, read-only comparison. Never expose payer data, authorization details or raw provider errors.
export async function reviewPaystackMonth(key: string, month: string, page: number) {
  const from = new Date(month + "-01T00:00:00.000Z");
  const until = new Date(from);
  until.setUTCMonth(until.getUTCMonth() + 1);
  const params = new URLSearchParams({
    from: from.toISOString(), to: new Date(until.getTime()-1).toISOString(),
    perPage: "50", page: String(page),
  });
  const response = await fetch("https://api.paystack.co/transaction?" + params, {
    headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Paystack unavailable");
  const body = z.object({
    status: z.literal(true),
    meta: z.object({ page: z.coerce.number().int().optional(), pageCount: z.number().int().nonnegative() }),
    data: z.array(z.object({
      id: z.union([z.string().min(1), z.number().int()]), reference: z.string().min(1),
      status: z.string().min(1), currency: z.string().min(1), domain: z.string(),
      amount: z.number().int().nonnegative(), requested_amount: z.number().int().nullish(),
      metadata: z.object({bookingId:z.string().optional(), otaBookingId:z.string().optional()}).catch({}),
    })).max(50),
  }).parse(await response.json());
  if (body.meta.page != null && body.meta.page !== page) throw new Error("Incomplete response");
  const remote = body.data;
  const mode = key.startsWith("sk_live_") ? "live" : "test";
  if (remote.some(p => p.domain !== mode || !p.reference || !Number.isSafeInteger(p.amount) ||
      typeof p.status !== "string" || !p.currency)) throw new Error("Unexpected transaction");
  const refs = remote.map(p => p.reference);
  const local: { rows: Record<string, unknown>[] } = refs.length ? await db.execute(sql`SELECT s.reference,s.provider_id,s.amount_kobo,s.booking_id,s.kind,
      p.status AS payment_status,p.is_archived,p.amount*100 package_kobo,o.paid_at,o.amount_kobo ota_kobo
    FROM paystack_settlements s
    LEFT JOIN payments p ON p.id=s.package_payment_id AND p.booking_id=s.booking_id AND p.reference=s.reference AND p.method='paystack'
    LEFT JOIN ota_bookings o ON o.id=s.booking_id AND o.mode=s.mode AND o.paid_payment_reference=s.reference
    WHERE s.mode=${mode} AND s.reference IN (${sql.join(refs.map(r=>sql`${r}`),sql`, `)})`) : {rows:[]};
  const issues = remote.flatMap(p => {
    const saved = local.rows.find(r => r.reference === p.reference);
    let reason = "";
    if (p.status === "reversed") reason = "Reversal to reconcile";
    else if (p.status === "success") {
      if (!saved) reason = "Success without local settlement";
      else if (String(p.id) !== saved.provider_id || Number(saved.amount_kobo) !== p.amount || p.currency !== "NGN")
        reason = "Transaction or amount mismatch";
      else if (saved.kind === "package" ? saved.payment_status !== "verified" || saved.is_archived ||
        Number(saved.package_kobo) !== p.amount || p.metadata?.bookingId !== saved.booking_id :
        !saved.paid_at || Number(saved.ota_kobo) !== p.amount || p.metadata?.otaBookingId !== saved.booking_id)
        reason = "Booking credit needs review";
    } else if (saved) reason = "Provider status differs from settlement";
    else if (p.requested_amount != null && p.amount !== p.requested_amount)
      reason = "Requested and provider amounts differ";
    return reason ? [{reference:p.reference, reason, status:p.status, amount:p.amount/100,
      requested:p.requested_amount == null ? null : p.requested_amount/100, currency:p.currency}] : [];
  });
  return { mode, checked:remote.length, pages:body.meta.pageCount, issues };
}
