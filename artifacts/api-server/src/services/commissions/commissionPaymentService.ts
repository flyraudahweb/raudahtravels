import { creditLedger } from "../payments/financeReview";
import { randomUUID } from "node:crypto";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  lte,
  ne,
  sql,
} from "drizzle-orm";
import {
  agentsTable,
  bookingsTable,
  commissionPaymentAllocationsTable,
  commissionPaymentAuditLogsTable,
  commissionPaymentsTable,
  commissionRecordsTable,
  commissionsTable,
  db,
  packagesTable,
  profilesTable,
  siteSettingsTable,
  staffPermissionsTable,
  type CommissionRecordStatus,
} from "@workspace/db";

export const COMMISSION_SETTINGS_KEY = "commission_payment_settings";

export interface CustomPaymentMethodConfig {
  key: string;
  label: string;
  requiresReference: boolean;
  active: boolean;
}

export interface CommissionPaymentSettings {
  approvalWorkflowEnabled: boolean;
  requireDualApproval: boolean;
  approvalThresholdAmount: number;
  allowAgentPortalStatements: boolean;
  customPaymentMethods: CustomPaymentMethodConfig[];
}

export const DEFAULT_COMMISSION_SETTINGS: CommissionPaymentSettings = {
  approvalWorkflowEnabled: false,
  requireDualApproval: true,
  approvalThresholdAmount: 0,
  allowAgentPortalStatements: true,
  customPaymentMethods: [
    { key: "cheque", label: "Cheque", requiresReference: true, active: false },
    { key: "mobile_money", label: "Mobile Money", requiresReference: true, active: false },
    { key: "wallet_offset", label: "Agent Wallet Credit", requiresReference: false, active: false },
  ],
};

export interface CommissionActor {
  id: string;
  fullName: string;
  role: string;
}

export class CommissionServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "CommissionServiceError";
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Store = typeof db | Tx;

const MAX_MONETARY_AMOUNT = 999_999_999_999.99;

function assertValidMoney(
  value: number,
  label: string,
  opts: { positive?: boolean } = {},
): void {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (opts.positive ? value <= 0 : value < 0) ||
    value > MAX_MONETARY_AMOUNT ||
    Math.abs(value * 100 - Math.round(value * 100)) >= 1e-6
  ) {
    throw new CommissionServiceError(
      400,
      `${label} must be a finite ${opts.positive ? "positive" : "non-negative"} amount up to ${MAX_MONETARY_AMOUNT.toLocaleString()} with at most 2 decimal places`,
    );
  }
}

export function toKobo(value: number | string | null | undefined): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function fromKobo(kobo: number): number {
  return Number((kobo / 100).toFixed(2));
}

function dbMoney(kobo: number): string {
  return (kobo / 100).toFixed(2);
}

function shortRefToken(seed?: string): string {
  return (seed || randomUUID()).replace(/-/g, "").slice(0, 8).toUpperCase();
}

function generatePaymentNumber(date = new Date()): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `CPAY-${y}${m}${d}-${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

export function computeRecordStatus(params: {
  commissionKobo: number;
  paidKobo: number;
  pendingKobo: number;
  isCancelled?: boolean;
}): CommissionRecordStatus {
  if (params.isCancelled) return "cancelled";
  if (params.paidKobo >= params.commissionKobo) return "paid";
  if (params.pendingKobo > 0) return "pending_verification";
  if (params.paidKobo > 0) return "partially_paid";
  return "unpaid";
}

function normalizeSettings(raw: unknown): CommissionPaymentSettings {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }

  const methods = Array.isArray(obj.customPaymentMethods)
    ? obj.customPaymentMethods
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .map((m) => ({
          key: String(m.key ?? "")
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_]+/g, "_"),
          label: String(m.label ?? "").trim(),
          requiresReference: Boolean(m.requiresReference),
          active: Boolean(m.active),
        }))
        .filter(
          (m) =>
            m.key.length > 0 &&
            m.label.length > 0 &&
            !["bank_transfer", "cash", "other"].includes(m.key),
        )
    : DEFAULT_COMMISSION_SETTINGS.customPaymentMethods;

  const threshold = Number(obj.approvalThresholdAmount ?? 0);
  return {
    approvalWorkflowEnabled: Boolean(obj.approvalWorkflowEnabled ?? false),
    requireDualApproval: obj.requireDualApproval !== undefined ? Boolean(obj.requireDualApproval) : true,
    approvalThresholdAmount:
      Number.isFinite(threshold) && threshold >= 0 ? Math.round(threshold * 100) / 100 : 0,
    allowAgentPortalStatements:
      obj.allowAgentPortalStatements !== undefined
        ? Boolean(obj.allowAgentPortalStatements)
        : true,
    customPaymentMethods: methods,
  };
}

export async function getCommissionSettings(
  store: Store = db,
): Promise<CommissionPaymentSettings> {
  const row = await store.query.siteSettingsTable.findFirst({
    where: eq(siteSettingsTable.key, COMMISSION_SETTINGS_KEY),
  });
  return normalizeSettings(row?.value);
}

export async function updateCommissionSettings(
  patch: Partial<CommissionPaymentSettings>,
  actor: CommissionActor,
): Promise<CommissionPaymentSettings> {
  if (patch.approvalThresholdAmount !== undefined) {
    assertValidMoney(patch.approvalThresholdAmount, "Approval threshold");
  }
  const current = await getCommissionSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await db.transaction(async (tx) => {
    const existing = await tx.query.siteSettingsTable.findFirst({
      where: eq(siteSettingsTable.key, COMMISSION_SETTINGS_KEY),
    });
    if (existing) {
      await tx
        .update(siteSettingsTable)
        .set({ value: next, updatedAt: new Date(), updatedBy: actor.id })
        .where(eq(siteSettingsTable.key, COMMISSION_SETTINGS_KEY));
    } else {
      await tx.insert(siteSettingsTable).values({
        id: randomUUID(),
        key: COMMISSION_SETTINGS_KEY,
        value: next,
        updatedBy: actor.id,
      });
    }
    await tx.insert(commissionPaymentAuditLogsTable).values({
      id: randomUUID(),
      action: "settings_updated",
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      details: { previous: current, next },
    });
  });
  return next;
}

export function resolvePaymentMethodMeta(
  method: string,
  customLabel: string | null | undefined,
  settings: CommissionPaymentSettings,
): { key: string; label: string; requiresReference: boolean } {
  const normalized = method.trim().toLowerCase();
  if (normalized === "bank_transfer") {
    return { key: "bank_transfer", label: "Bank Transfer", requiresReference: true };
  }
  if (normalized === "cash") {
    return { key: "cash", label: "Cash Payment", requiresReference: false };
  }
  if (normalized === "other") {
    const label = (customLabel || "").trim();
    if (!label) {
      throw new CommissionServiceError(
        400,
        "Please specify a payment method description when selecting Other.",
      );
    }
    return { key: "other", label, requiresReference: false };
  }
  const match = settings.customPaymentMethods.find(
    (m) => m.key === normalized && m.active,
  );
  if (!match) {
    throw new CommissionServiceError(
      400,
      `Unsupported or inactive payment method: ${method}`,
    );
  }
  return {
    key: match.key,
    label: match.label,
    requiresReference: match.requiresReference,
  };
}

const SAFE_EVIDENCE_URL_RE = /^\/api\/files\/receipts\/[\w.-]+$/;

let syncInFlight: Promise<number> | null = null;

/**
 * Synchronizes commissions generated by existing online booking workflows
 * (`commissions` table) into `commission_records` without modifying or
 * duplicating the existing commission calculation logic.
 * Uses single-flight coalescing and bulk insert to avoid N+1 load spikes.
 */
export function syncOnlineCommissionRecords(): Promise<number> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSyncOnlineCommissionRecords().finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

async function runSyncOnlineCommissionRecords(): Promise<number> {
  const missingRows = await db
    .select({
      commissionId: commissionsTable.id,
      agentId: commissionsTable.agentId,
      bookingId: commissionsTable.bookingId,
      commissionAmount: commissionsTable.amount,
      legacyStatus: commissionsTable.status,
      earnedAt: commissionsTable.createdAt,
      bookingReference: bookingsTable.reference,
      customerName: bookingsTable.fullName,
      firstName: bookingsTable.firstName,
      lastName: bookingsTable.lastName,
      bookingTotalPrice: bookingsTable.totalPrice,
      packageName: packagesTable.name,
    })
    .from(commissionsTable)
    .innerJoin(agentsTable, eq(agentsTable.id, commissionsTable.agentId))
    .leftJoin(
      commissionRecordsTable,
      eq(commissionRecordsTable.sourceCommissionId, commissionsTable.id),
    )
    .leftJoin(bookingsTable, eq(bookingsTable.id, commissionsTable.bookingId))
    .leftJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
    .where(
      and(
        sql`${commissionRecordsTable.id} IS NULL`,
        ne(commissionsTable.status, "cancelled"),
      ),
    );

  if (missingRows.length === 0) return 0;

  // Keep funded records linked to their original payout history after a package change,
  // including when an earlier paid commission row still retains its sourceCommissionId.
  const bookingIds = [...new Set(missingRows.map((r) => r.bookingId).filter(Boolean))];
  const existingOnlineRows = bookingIds.length
    ? await db
        .select()
        .from(commissionRecordsTable)
        .where(
          and(
            eq(commissionRecordsTable.bookingType, "online"),
            inArray(commissionRecordsTable.bookingId, bookingIds),
            ne(commissionRecordsTable.status, "cancelled"),
          ),
        )
        .orderBy(commissionRecordsTable.id)
    : [];
  const fundedBookings = new Set(
    existingOnlineRows
      .filter(
        (r) =>
          r.status !== "unpaid" ||
          toKobo(r.amountPaid) > 0 ||
          toKobo(r.pendingVerificationAmount) > 0,
      )
      .map((r) => r.bookingId),
  );
  const orphanedByBookingAndAgent = new Map(
    existingOnlineRows
      .filter((r) => r.sourceCommissionId === null)
      .map((r) => [JSON.stringify([r.bookingId, r.agentId]), r]),
  );

  let synced = 0;
  const toInsert: (typeof commissionRecordsTable.$inferInsert)[] = [];

  for (const row of missingRows) {
    const commKobo = toKobo(row.commissionAmount);
    if (commKobo <= 0) continue;
    if (fundedBookings.has(row.bookingId)) continue;

    const netPriceKobo = toKobo(row.bookingTotalPrice);
    const originalBookingKobo = Math.max(netPriceKobo, netPriceKobo + commKobo);
    const customerName =
      row.customerName?.trim() ||
      [row.firstName, row.lastName].filter(Boolean).join(" ").trim() ||
      null;
    const bookingRef =
      row.bookingReference?.trim() || `BK-${shortRefToken(row.bookingId)}`;

    const isLegacyPaid = row.legacyStatus === "paid";
    const orphanedUnpaid = orphanedByBookingAndAgent.get(
      JSON.stringify([row.bookingId, row.agentId]),
    );
    if (orphanedUnpaid) {
      const adopted = await db
        .update(commissionRecordsTable)
        .set({
          sourceCommissionId: row.commissionId,
          bookingReference: bookingRef,
          customerName,
          packageOrService: row.packageName || orphanedUnpaid.packageOrService,
          bookingAmount: dbMoney(originalBookingKobo),
          commissionAmount: dbMoney(commKobo),
          ...(isLegacyPaid && { amountPaid: dbMoney(commKobo), status: "paid" }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(commissionRecordsTable.id, orphanedUnpaid.id),
            eq(commissionRecordsTable.agentId, row.agentId),
            sql`${commissionRecordsTable.sourceCommissionId} IS NULL`,
            eq(commissionRecordsTable.status, "unpaid"),
            eq(commissionRecordsTable.amountPaid, "0.00"),
            eq(commissionRecordsTable.pendingVerificationAmount, "0.00"),
          ),
        )
        .returning({ id: commissionRecordsTable.id });
      // A competing write may have funded or adopted the row while sync waited.
      synced += adopted.length;
      continue;
    }

    toInsert.push({
      id: randomUUID(),
      commissionReference: `COM-ONL-${shortRefToken(row.commissionId)}`,
      sourceCommissionId: row.commissionId,
      bookingType: "online",
      agentId: row.agentId,
      bookingId: row.bookingId,
      bookingReference: bookingRef,
      customerName,
      packageOrService: row.packageName || "Online Package Booking",
      bookingAmount: dbMoney(originalBookingKobo),
      commissionAmount: dbMoney(commKobo),
      amountPaid: isLegacyPaid ? dbMoney(commKobo) : "0.00",
      pendingVerificationAmount: "0.00",
      status: isLegacyPaid ? "paid" : "unpaid",
      earnedAt: row.earnedAt ?? new Date(),
      notes: isLegacyPaid ? "Synced pre-existing paid commission" : null,
    });
  }

  // Bulk insert in chunks of 100 for fast, safe synchronization
  for (let i = 0; i < toInsert.length; i += 100) {
    const chunk = toInsert.slice(i, i + 100);
    const inserted = await db
      .insert(commissionRecordsTable)
      .values(chunk)
      .onConflictDoNothing()
      .returning({ id: commissionRecordsTable.id });
    synced += inserted.length;
  }

  return synced;
}

/**
 * Recomputes a commission record's `amountPaid`, `pendingVerificationAmount`,
 * and `status` from its canonical `commission_payment_allocations` + `commission_payments`.
 * Caller MUST hold a FOR UPDATE lock on the commission_records row inside a transaction.
 */
async function recalculateCommissionRecordInTx(
  tx: Tx,
  recordId: string,
): Promise<typeof commissionRecordsTable.$inferSelect> {
  const [record] = await tx
    .select()
    .from(commissionRecordsTable)
    .where(eq(commissionRecordsTable.id, recordId));

  if (!record) {
    throw new CommissionServiceError(404, "Commission record not found");
  }

  const totals = await tx
    .select({
      paidSum: sql<string>`COALESCE(SUM(CASE WHEN ${commissionPaymentsTable.status} = 'completed' THEN ${commissionPaymentAllocationsTable.amount} ELSE 0 END), 0)`,
      pendingSum: sql<string>`COALESCE(SUM(CASE WHEN ${commissionPaymentsTable.status} = 'pending_verification' THEN ${commissionPaymentAllocationsTable.amount} ELSE 0 END), 0)`,
    })
    .from(commissionPaymentAllocationsTable)
    .innerJoin(
      commissionPaymentsTable,
      eq(commissionPaymentsTable.id, commissionPaymentAllocationsTable.paymentId),
    )
    .where(eq(commissionPaymentAllocationsTable.commissionRecordId, recordId));

  const commissionKobo = toKobo(record.commissionAmount);
  const paidKobo = toKobo(totals[0]?.paidSum ?? 0);
  const pendingKobo = toKobo(totals[0]?.pendingSum ?? 0);

  if (paidKobo + pendingKobo > commissionKobo) {
    throw new CommissionServiceError(
      400,
      `Overpayment prevented for ${record.commissionReference}`,
      "OVERPAYMENT",
    );
  }

  let bookingInactiveReason: string | null = null;
  if (
    record.bookingType === "online" &&
    paidKobo === 0 &&
    pendingKobo === 0 &&
    record.bookingId
  ) {
    const linkedBooking = await tx.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, record.bookingId),
      columns: { status: true, isArchived: true },
    });
    if (linkedBooking?.status === "cancelled") {
      bookingInactiveReason = "Linked booking is cancelled";
    } else if (linkedBooking?.isArchived) {
      bookingInactiveReason = "Linked booking is archived";
    }
  }

  const nextStatus = computeRecordStatus({
    commissionKobo,
    paidKobo,
    pendingKobo,
    isCancelled:
      (record.status === "cancelled" || bookingInactiveReason !== null) &&
      paidKobo === 0 &&
      pendingKobo === 0,
  });

  const [updated] = await tx
    .update(commissionRecordsTable)
    .set({
      amountPaid: dbMoney(paidKobo),
      pendingVerificationAmount: dbMoney(pendingKobo),
      status: nextStatus,
      ...(bookingInactiveReason !== null
        ? { cancelledReason: record.cancelledReason || bookingInactiveReason }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(commissionRecordsTable.id, recordId))
    .returning();

  // Keep existing online `commissions.status` synchronized so legacy dashboards remain accurate
  if (updated.bookingType === "online" && updated.sourceCommissionId) {
    const nextLegacyStatus =
      nextStatus === "paid"
        ? "paid"
        : nextStatus === "cancelled"
          ? "cancelled"
          : "pending";
    await tx
      .update(commissionsTable)
      .set({ status: nextLegacyStatus })
      .where(eq(commissionsTable.id, updated.sourceCommissionId));
  }

  return updated;
}

export interface RegisterOfflineCommissionInput {
  agentId: string;
  bookingReference: string;
  customerName: string;
  packageOrService?: string;
  bookingAmount: number;
  commissionAmount: number;
  earnedAt?: string;
  notes?: string;
}

export async function registerOfflineCommission(
  input: RegisterOfflineCommissionInput,
  actor: CommissionActor,
) {
  const bookingReference = input.bookingReference.trim();
  const customerName = input.customerName.trim();
  assertValidMoney(input.bookingAmount, "Booking amount");
  assertValidMoney(input.commissionAmount, "Commission amount", { positive: true });
  const bookingKobo = toKobo(input.bookingAmount);
  const commissionKobo = toKobo(input.commissionAmount);

  if (!bookingReference) {
    throw new CommissionServiceError(400, "Booking reference is required");
  }
  if (!customerName) {
    throw new CommissionServiceError(400, "Customer / passenger name is required");
  }
  if (bookingKobo < 0) {
    throw new CommissionServiceError(400, "Booking amount cannot be negative");
  }
  if (commissionKobo <= 0) {
    throw new CommissionServiceError(400, "Commission amount must be greater than zero");
  }
  if (bookingKobo > 0 && commissionKobo > bookingKobo) {
    throw new CommissionServiceError(
      400,
      "Commission amount cannot exceed the original booking amount",
    );
  }

  const earnedDate = input.earnedAt ? new Date(input.earnedAt) : new Date();
  if (Number.isNaN(earnedDate.getTime())) {
    throw new CommissionServiceError(400, "Invalid commission earning date");
  }

  try {
    return await db.transaction(async (tx) => {
      const agent = await tx.query.agentsTable.findFirst({
        where: eq(agentsTable.id, input.agentId),
      });
      if (!agent) {
        throw new CommissionServiceError(404, "Selected agent not found");
      }

      const id = randomUUID();
      const commissionReference = `COM-OFF-${shortRefToken(id)}`;

      const [record] = await tx
        .insert(commissionRecordsTable)
        .values({
          id,
          commissionReference,
          sourceCommissionId: null,
          bookingType: "offline",
          agentId: agent.id,
          bookingId: null,
          bookingReference,
          customerName,
          packageOrService:
            input.packageOrService?.trim() || "Offline Booking",
          bookingAmount: dbMoney(bookingKobo),
          commissionAmount: dbMoney(commissionKobo),
          amountPaid: "0.00",
          pendingVerificationAmount: "0.00",
          status: "unpaid",
          earnedAt: earnedDate,
          notes: input.notes?.trim() || null,
          createdBy: actor.id,
        })
        .returning();

      await tx.insert(commissionPaymentAuditLogsTable).values({
        id: randomUUID(),
        commissionRecordId: record.id,
        agentId: agent.id,
        action: "offline_created",
        actorId: actor.id,
        actorName: actor.fullName,
        actorRole: actor.role,
        details: {
          commissionReference: record.commissionReference,
          bookingReference,
          customerName,
          bookingAmount: fromKobo(bookingKobo),
          commissionAmount: fromKobo(commissionKobo),
          packageOrService: record.packageOrService,
        },
      });

      return serializeCommissionRecord(record, agent);
    });
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23505") {
      throw new CommissionServiceError(
        409,
        `An active offline commission for booking reference "${bookingReference}" already exists for this agent.`,
        "DUPLICATE_OFFLINE_COMMISSION",
      );
    }
    if (err instanceof CommissionServiceError) throw err;
    throw err;
  }
}

export async function cancelOfflineCommissionRecord(
  recordId: string,
  reason: string,
  actor: CommissionActor,
) {
  const trimmedReason = reason.trim();
  if (trimmedReason.length < 3) {
    throw new CommissionServiceError(400, "A cancellation reason is required");
  }

  return db.transaction(async (tx) => {
    const lockRes = await tx.execute(
      sql`SELECT id FROM commission_records WHERE id = ${recordId} FOR UPDATE`,
    );
    if (!lockRes.rows?.length) {
      throw new CommissionServiceError(404, "Commission record not found");
    }

    const [record] = await tx
      .select()
      .from(commissionRecordsTable)
      .where(eq(commissionRecordsTable.id, recordId));

    if (!record) {
      throw new CommissionServiceError(404, "Commission record not found");
    }
    if (record.bookingType !== "offline") {
      throw new CommissionServiceError(
        400,
        "Only offline commission records can be cancelled directly here.",
      );
    }
    if (record.status === "cancelled") {
      throw new CommissionServiceError(409, "Commission record is already cancelled");
    }
    if (toKobo(record.amountPaid) > 0 || toKobo(record.pendingVerificationAmount) > 0) {
      throw new CommissionServiceError(
        409,
        "Cannot cancel a commission record that has active or completed payments. Reverse or cancel its payments first.",
      );
    }

    const [updated] = await tx
      .update(commissionRecordsTable)
      .set({
        status: "cancelled",
        cancelledReason: trimmedReason,
        updatedAt: new Date(),
      })
      .where(eq(commissionRecordsTable.id, recordId))
      .returning();

    await tx.insert(commissionPaymentAuditLogsTable).values({
      id: randomUUID(),
      commissionRecordId: record.id,
      agentId: record.agentId,
      action: "offline_cancelled",
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      details: {
        commissionReference: record.commissionReference,
        reason: trimmedReason,
      },
    });

    const agent = await tx.query.agentsTable.findFirst({
      where: eq(agentsTable.id, updated.agentId),
    });
    return serializeCommissionRecord(updated, agent ?? null);
  });
}

export interface RecordPaymentAllocationInput {
  commissionRecordId: string;
  amount: number;
}

export interface RecordCommissionPaymentInput {
  discountEvidence?: string;
  agentId: string;
  allocations: RecordPaymentAllocationInput[];
  paymentMethod: string;
  paymentMethodLabel?: string;
  paymentDate?: string;
  transactionReference?: string;
  description?: string;
  evidenceUrl?: string;
  bankName?: string;
  accountNumber?: string;
  cashRecipientName?: string;
  cashVoucherNumber?: string;
  authorizedBy?: string;
  idempotencyKey?: string;
}

// Lock parent bookings in deterministic order BEFORE locking commission_records
// so our lock order (bookings -> commission_records -> commissions) matches package upgrades.
async function lockOnlineBookingSources(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  await tx.execute(sql`
    SELECT b.id FROM bookings b
    WHERE b.id IN (
      SELECT r.booking_id FROM commission_records r
      WHERE r.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
        AND r.booking_type = 'online'
        AND r.booking_id IS NOT NULL
    )
    ORDER BY b.id
    FOR SHARE
  `);
}

// Call after locking bookings (FOR SHARE) and ledger rows (FOR UPDATE), both at submission and at approval.
async function checkOnlineSources(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  await tx.execute(sql`
    SELECT c.id FROM commissions c
    WHERE c.id IN (
      SELECT r.source_commission_id FROM commission_records r
      WHERE r.id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
        AND r.booking_type = 'online'
        AND r.source_commission_id IS NOT NULL
    )
    ORDER BY c.id
    FOR SHARE
  `);
  const review = await tx.execute(sql`
    SELECT id,reason,possible_discount FROM (${payoutReview}) checked
      WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})
  `);
  if (review.rows.length !== ids.length || review.rows.some(row => row.reason != null)) throw new CommissionServiceError(409,
    "The booking or commission needs finance review before payout. Check verified payments, booking status and the commission source.",
    "COMMISSION_SOURCE_CHANGED");
  return review.rows.some(row => row.possible_discount === true);
}

export async function recordCommissionPayment(
  input: RecordCommissionPaymentInput,
  actor: CommissionActor,
) {
  await syncOnlineCommissionRecords();

  if (!input.agentId) {
    throw new CommissionServiceError(400, "Agent is required");
  }
  if (!Array.isArray(input.allocations) || input.allocations.length === 0) {
    throw new CommissionServiceError(
      400,
      "At least one commission record must be selected for payment",
    );
  }

  // Deduplicate / validate allocation inputs
  const seenIds = new Set<string>();
  const normalizedAllocations: { commissionRecordId: string; amountKobo: number }[] = [];
  for (const a of input.allocations) {
    if (!a.commissionRecordId || seenIds.has(a.commissionRecordId)) {
      throw new CommissionServiceError(
        400,
        "Duplicate or invalid commission record in payment allocation",
      );
    }
    seenIds.add(a.commissionRecordId);
    assertValidMoney(a.amount, "Allocation amount", { positive: true });
    const amountKobo = toKobo(a.amount);
    if (amountKobo <= 0) {
      throw new CommissionServiceError(
        400,
        "Each payment allocation amount must be greater than zero",
      );
    }
    normalizedAllocations.push({
      commissionRecordId: a.commissionRecordId,
      amountKobo,
    });
  }

  const totalKobo = normalizedAllocations.reduce((s, a) => s + a.amountKobo, 0);
  const paymentDate = input.paymentDate ? new Date(input.paymentDate) : new Date();
  if (Number.isNaN(paymentDate.getTime())) {
    throw new CommissionServiceError(400, "Invalid payment date");
  }
  if (paymentDate.getTime() > Date.now()) {
    throw new CommissionServiceError(400, "Payment date cannot be in the future");
  }

  const txRef = input.transactionReference?.trim() || null;
  if (txRef && /^WALLET-/i.test(txRef)) {
    throw new CommissionServiceError(
      400,
      "Transaction reference cannot start with WALLET-",
    );
  }
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const evidenceUrl = input.evidenceUrl?.trim() || null;
  const submittedDetails = {
    evidenceUrl,
    description: input.description?.trim() || null,
    bankName: input.bankName?.trim() || null,
    accountNumber: input.accountNumber?.trim() || null,
    cashRecipientName: input.cashRecipientName?.trim() || null,
    cashVoucherNumber: input.cashVoucherNumber?.trim() || null,
  };
  const { cashVoucherNumber } = submittedDetails;
  const discountEvidence = input.discountEvidence?.trim() || null;
  const requestedAuthorizer = input.authorizedBy?.trim() || null;

  if (
    evidenceUrl &&
    (!SAFE_EVIDENCE_URL_RE.test(evidenceUrl) || evidenceUrl.includes(".."))
  ) {
    throw new CommissionServiceError(
      400,
      "Invalid payment evidence URL. Upload receipts through the built-in uploader.",
    );
  }

  try {
    return await db.transaction(async (tx) => {
      const settings = await getCommissionSettings(tx);
      const methodMeta = resolvePaymentMethodMeta(
        input.paymentMethod,
        input.paymentMethodLabel,
        settings,
      );

      if (methodMeta.requiresReference && !txRef) {
        throw new CommissionServiceError(
          400,
          `Transaction reference is required for ${methodMeta.label} payments`,
        );
      }

      // Serialize requests sharing a key before checking for a saved payout.
      if (idempotencyKey) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`commission-payout:${idempotencyKey}`}, 0))`,
        );
        const existingByKey = await tx.query.commissionPaymentsTable.findFirst({
          where: eq(commissionPaymentsTable.idempotencyKey, idempotencyKey),
        });
        if (existingByKey) {
          const originalAudit = await tx.query.commissionPaymentAuditLogsTable.findFirst({
            where: and(
              eq(commissionPaymentAuditLogsTable.paymentId, existingByKey.id),
              inArray(commissionPaymentAuditLogsTable.action, [
                "payment_initiated",
                "payment_completed",
              ]),
            ),
          });
          const originalDetails = originalAudit?.details as
            | { requestedAuthorizer?: string | null; discountEvidence?: string | null }
            | undefined;
          const existingAllocs = await tx
            .select({
              commissionRecordId:
                commissionPaymentAllocationsTable.commissionRecordId,
              amount: commissionPaymentAllocationsTable.amount,
            })
            .from(commissionPaymentAllocationsTable)
            .where(eq(commissionPaymentAllocationsTable.paymentId, existingByKey.id));

          const existingSig = existingAllocs
            .map((a) => `${a.commissionRecordId}:${toKobo(a.amount)}`)
            .sort()
            .join("|");
          const incomingSig = normalizedAllocations
            .map((a) => `${a.commissionRecordId}:${a.amountKobo}`)
            .sort()
            .join("|");

          if (
            existingByKey.agentId !== input.agentId ||
            toKobo(existingByKey.totalAmount) !== totalKobo ||
            existingByKey.paymentMethod !== methodMeta.key ||
            (methodMeta.key === "other" &&
              existingByKey.paymentMethodLabel !== methodMeta.label) ||
            existingByKey.transactionReference?.toLowerCase() !==
              txRef?.toLowerCase() ||
            (Object.keys(submittedDetails) as (keyof typeof submittedDetails)[])
              .some((key) => existingByKey[key] !== submittedDetails[key]) ||
            (originalDetails?.discountEvidence ?? null) !== discountEvidence ||
            (originalDetails?.requestedAuthorizer !== undefined &&
              originalDetails.requestedAuthorizer !== requestedAuthorizer) ||
            (input.paymentDate &&
              existingByKey.paymentDate.getTime() !== paymentDate.getTime()) ||
            existingSig !== incomingSig
          ) {
            throw new CommissionServiceError(
              409,
              "Duplicate payment submission key used with different payment details",
              "IDEMPOTENCY_CONFLICT",
            );
          }
          const enriched = await hydrateSinglePayment(tx, existingByKey.id);
          return { payment: enriched, idempotentReplay: true };
        }
      }

      if (methodMeta.key === "cash") {
        if (!cashVoucherNumber) {
          throw new CommissionServiceError(400, "A cash voucher or receipt reference is required.");
        }
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(
            hashtextextended('commission-cash-voucher:' || lower(${cashVoucherNumber}), 0)
          )
        `);
        const duplicate = await tx.execute(sql`
          SELECT payment_number FROM commission_payments
          WHERE payment_method = 'cash'
            AND lower(cash_voucher_number) = lower(${cashVoucherNumber})
            AND status IN ('pending_verification', 'completed')
          LIMIT 1
        `);
        if (duplicate.rows.length > 0) {
          throw new CommissionServiceError(
            409,
            `Cash voucher already recorded on payout ${duplicate.rows[0].payment_number}.`,
            "DUPLICATE_CASH_VOUCHER",
          );
        }
      }

      // 2. Duplicate transaction reference guard
      if (txRef) {
        const dupRef = await tx.execute(sql`
          SELECT id, payment_number FROM commission_payments
          WHERE lower(transaction_reference) = lower(${txRef})
            AND status IN ('pending_verification', 'completed')
          LIMIT 1
        `);
        if (dupRef.rows.length > 0) {
          const existingNum = (dupRef.rows[0] as any).payment_number;
          throw new CommissionServiceError(
            409,
            `Duplicate transaction reference "${txRef}" already recorded on payment ${existingNum}`,
            "DUPLICATE_REFERENCE",
          );
        }
      }

      // 3. Verify agent exists
      const agent = await tx.query.agentsTable.findFirst({
        where: eq(agentsTable.id, input.agentId),
      });
      if (!agent) {
        throw new CommissionServiceError(404, "Agent not found");
      }

      // 4. Lock parent bookings (FOR SHARE) then targeted commission records (FOR UPDATE) in deterministic ID order
      const sortedIds = [...normalizedAllocations]
        .map((a) => a.commissionRecordId)
        .sort();
      await lockOnlineBookingSources(tx, sortedIds);
      await tx.execute(sql`
        SELECT id FROM commission_records
        WHERE id IN (${sql.join(sortedIds.map((id) => sql`${id}`), sql`, `)})
        ORDER BY id
        FOR UPDATE
      `);

      const records = await tx
        .select()
        .from(commissionRecordsTable)
        .where(inArray(commissionRecordsTable.id, sortedIds));

      if (records.length !== sortedIds.length) {
        throw new CommissionServiceError(
          404,
          "One or more selected commission records were not found",
        );
      }

      const recordMap = new Map(records.map((r) => [r.id, r]));

      // 5. Validate ownership, status, and remaining payable balance (strict overpayment prevention)
      for (const alloc of normalizedAllocations) {
        const rec = recordMap.get(alloc.commissionRecordId)!;
        if (rec.agentId !== agent.id) {
          throw new CommissionServiceError(
            400,
            `Commission record ${rec.commissionReference} does not belong to the selected agent`,
          );
        }
        if (rec.status === "cancelled") {
          throw new CommissionServiceError(
            400,
            `Commission record ${rec.commissionReference} is cancelled and cannot be paid`,
          );
        }
        if (rec.bookingType === "online" && !rec.sourceCommissionId) {
          throw new CommissionServiceError(
            409,
            "The source commission changed. Review the booking before recording another payout.",
            "COMMISSION_SOURCE_CHANGED",
          );
        }
        const commissionKobo = toKobo(rec.commissionAmount);
        const paidKobo = toKobo(rec.amountPaid);
        const pendingKobo = toKobo(rec.pendingVerificationAmount);
        const payableKobo = commissionKobo - paidKobo - pendingKobo;

        if (payableKobo <= 0) {
          throw new CommissionServiceError(
            400,
            `Commission record ${rec.commissionReference} has no remaining payable balance`,
            "OVERPAYMENT",
          );
        }
        if (alloc.amountKobo > payableKobo) {
          throw new CommissionServiceError(
            400,
            `Overpayment prevented for ${rec.commissionReference}: attempted ₦${fromKobo(alloc.amountKobo).toLocaleString()} but remaining payable balance is ₦${fromKobo(payableKobo).toLocaleString()}`,
            "OVERPAYMENT",
          );
        }
      }

      if (await checkOnlineSources(tx, sortedIds) && !discountEvidence)
        throw new CommissionServiceError(409,
          "Check that the agent did not already receive this commission as a discount. Enter the internal evidence reference.",
          "DISCOUNT_REVIEW_REQUIRED");

      // 6. Determine workflow status (pending_verification vs completed)
      const thresholdKobo = toKobo(settings.approvalThresholdAmount);
      const anyRecordMeetsThreshold = normalizedAllocations.some(
        (alloc) =>
          toKobo(recordMap.get(alloc.commissionRecordId)!.commissionAmount) >=
          thresholdKobo,
      );
      const requiresApproval =
        settings.approvalWorkflowEnabled &&
        (totalKobo >= thresholdKobo || anyRecordMeetsThreshold);
      const paymentStatus = requiresApproval ? "pending_verification" : "completed";

      // Resolve optional authorizer when immediate completion is used
      let authorizedById: string | null = null;
      let authorizedByName: string | null = null;
      let authorizedAt: Date | null = null;
      let confirmedById: string | null = null;
      let confirmedByName: string | null = null;
      let confirmedAt: Date | null = null;

      if (!requiresApproval) {
        const now = new Date();
        confirmedById = actor.id;
        confirmedByName = actor.fullName;
        confirmedAt = now;

        if (requestedAuthorizer) {
          const authProfile = await tx.query.profilesTable.findFirst({
            where: and(
              eq(profilesTable.id, requestedAuthorizer),
              eq(profilesTable.accountStatus, "active"),
              inArray(profilesTable.role, ["super_admin", "admin", "staff"]),
            ),
          });
          if (!authProfile) {
            throw new CommissionServiceError(
              400,
              "Selected authorizing staff member is invalid or inactive",
            );
          }
          if (authProfile.role === "staff") {
            const approveGrant = await tx.query.staffPermissionsTable.findFirst({
              where: and(
                eq(staffPermissionsTable.userId, authProfile.id),
                eq(staffPermissionsTable.permission, "commission_approve"),
              ),
            });
            if (!approveGrant) {
              throw new CommissionServiceError(
                400,
                "Selected authorizing staff member does not have commission approval permission",
              );
            }
          }
          authorizedById = authProfile.id;
          authorizedByName = authProfile.fullName;
          authorizedAt = now;
        } else {
          authorizedById = actor.id;
          authorizedByName = actor.fullName;
          authorizedAt = now;
        }
      }

      const paymentId = randomUUID();
      const paymentNumber = generatePaymentNumber(paymentDate);

      await tx.insert(commissionPaymentsTable).values({
        id: paymentId,
        paymentNumber,
        agentId: agent.id,
        totalAmount: dbMoney(totalKobo),
        paymentMethod: methodMeta.key,
        paymentMethodLabel: methodMeta.label,
        paymentDate,
        transactionReference: txRef,
        idempotencyKey,
        ...submittedDetails,
        status: paymentStatus,
        processedBy: actor.id,
        processedByName: actor.fullName,
        authorizedBy: authorizedById,
        authorizedByName,
        authorizedAt,
        confirmedBy: confirmedById,
        confirmedByName,
        confirmedAt,
      });

      await tx.insert(commissionPaymentAllocationsTable).values(
        normalizedAllocations.map((a) => ({
          id: randomUUID(),
          paymentId,
          commissionRecordId: a.commissionRecordId,
          amount: dbMoney(a.amountKobo),
        })),
      );

      // 7. Recompute all allocated commission records from canonical allocations
      for (const a of normalizedAllocations) {
        await recalculateCommissionRecordInTx(tx, a.commissionRecordId);
      }

      // 8. Write permanent audit log
      await tx.insert(commissionPaymentAuditLogsTable).values({
        id: randomUUID(),
        paymentId,
        commissionRecordId:
          normalizedAllocations.length === 1
            ? normalizedAllocations[0].commissionRecordId
            : null,
        agentId: agent.id,
        action: requiresApproval ? "payment_initiated" : "payment_completed",
        actorId: actor.id,
        actorName: actor.fullName,
        actorRole: actor.role,
        details: {
          paymentNumber,
          totalAmount: fromKobo(totalKobo),
          paymentMethod: methodMeta.key,
          paymentMethodLabel: methodMeta.label,
          transactionReference: txRef,
          evidenceUrl,
          bankName: input.bankName?.trim() || null,
          cashRecipientName: input.cashRecipientName?.trim() || null,
          cashVoucherNumber,
          status: paymentStatus,
          requestedAuthorizer,
          discountEvidence,
          authorizedByName,
          allocations: normalizedAllocations.map((a) => ({
            commissionRecordId: a.commissionRecordId,
            commissionReference: recordMap.get(a.commissionRecordId)?.commissionReference,
            amount: fromKobo(a.amountKobo),
          })),
        },
      });

      const hydrated = await hydrateSinglePayment(tx, paymentId);
      return { payment: hydrated, idempotentReplay: false };
    });
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23505") {
      throw new CommissionServiceError(
        409,
        "Duplicate payment detected (matching transaction reference or idempotency key).",
        "DUPLICATE_PAYMENT",
      );
    }
    if (pgCode === "23514") {
      throw new CommissionServiceError(
        400,
        "Payment rejected by database balance constraint (overpayment prevented).",
        "OVERPAYMENT",
      );
    }
    if (err instanceof CommissionServiceError) throw err;
    throw err;
  }
}

export async function approveCommissionPayment(
  paymentId: string,
  actor: CommissionActor,
  notes?: string,
) {
  return db.transaction(async (tx) => {
    const lockRes = await tx.execute(
      sql`SELECT id FROM commission_payments WHERE id = ${paymentId} FOR UPDATE`,
    );
    if (!lockRes.rows?.length) {
      throw new CommissionServiceError(404, "Commission payment not found");
    }

    const payment = await tx.query.commissionPaymentsTable.findFirst({
      where: eq(commissionPaymentsTable.id, paymentId),
    });
    if (!payment) {
      throw new CommissionServiceError(404, "Commission payment not found");
    }
    if (payment.status !== "pending_verification") {
      throw new CommissionServiceError(
        409,
        `Payment ${payment.paymentNumber} cannot be approved because its status is "${payment.status}".`,
      );
    }

    const settings = await getCommissionSettings(tx);
    if (settings.requireDualApproval && payment.processedBy === actor.id) {
      throw new CommissionServiceError(
        403,
        "Dual approval is enabled: the staff member who initiated this payment cannot approve it. Another authorized finance officer or administrator must approve.",
        "DUAL_APPROVAL_REQUIRED",
      );
    }

    const allocations = await tx
      .select()
      .from(commissionPaymentAllocationsTable)
      .where(eq(commissionPaymentAllocationsTable.paymentId, paymentId));

    const recordIds = allocations.map((a) => a.commissionRecordId).sort();
    if (recordIds.length > 0) {
      await lockOnlineBookingSources(tx, recordIds);
      await tx.execute(sql`
        SELECT id FROM commission_records
        WHERE id IN (${sql.join(recordIds.map((id) => sql`${id}`), sql`, `)})
        ORDER BY id
        FOR UPDATE
      `);
    }

    if (await checkOnlineSources(tx, recordIds)) {
      const submission = await tx.query.commissionPaymentAuditLogsTable.findFirst({
        where: and(eq(commissionPaymentAuditLogsTable.paymentId, paymentId),
          eq(commissionPaymentAuditLogsTable.action, "payment_initiated")),
      });
      if (!(submission?.details as { discountEvidence?: string } | undefined)?.discountEvidence)
        throw new CommissionServiceError(409,
          "Discount evidence is missing. Cancel this request and resubmit with a supporting reference.",
          "DISCOUNT_REVIEW_REQUIRED");
    }
    const now = new Date();
    await tx
      .update(commissionPaymentsTable)
      .set({
        status: "completed",
        authorizedBy: actor.id,
        authorizedByName: actor.fullName,
        authorizedAt: now,
        confirmedBy: actor.id,
        confirmedByName: actor.fullName,
        confirmedAt: now,
        updatedAt: now,
      })
      .where(eq(commissionPaymentsTable.id, paymentId));

    for (const recordId of recordIds) {
      await recalculateCommissionRecordInTx(tx, recordId);
    }

    await tx.insert(commissionPaymentAuditLogsTable).values({
      id: randomUUID(),
      paymentId,
      commissionRecordId: recordIds.length === 1 ? recordIds[0] : null,
      agentId: payment.agentId,
      action: "payment_approved",
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      details: {
        paymentNumber: payment.paymentNumber,
        totalAmount: Number(payment.totalAmount),
        initiatedBy: payment.processedByName,
        approvalNotes: notes?.trim() || null,
      },
    });

    return hydrateSinglePayment(tx, paymentId);
  });
}

export async function cancelOrReverseCommissionPayment(
  paymentId: string,
  reason: string,
  expectedStatus: "pending_verification" | "completed",
  actor: CommissionActor,
) {
  const trimmedReason = reason.trim();
  if (trimmedReason.length < 3) {
    throw new CommissionServiceError(
      400,
      "Please provide a clear reason (at least 3 characters) for cancelling or reversing this payment.",
    );
  }

  return db.transaction(async (tx) => {
    const lockRes = await tx.execute(
      sql`SELECT id FROM commission_payments WHERE id = ${paymentId} FOR UPDATE`,
    );
    if (!lockRes.rows?.length) {
      throw new CommissionServiceError(404, "Commission payment not found");
    }

    const payment = await tx.query.commissionPaymentsTable.findFirst({
      where: eq(commissionPaymentsTable.id, paymentId),
    });
    if (!payment) {
      throw new CommissionServiceError(404, "Commission payment not found");
    }

    if (payment.status !== expectedStatus) {
      throw new CommissionServiceError(
        409,
        "This payout status changed. Close the dialog and review the latest status before trying again.",
        "PAYOUT_STATUS_CHANGED",
      );
    }

    const nextStatus =
      expectedStatus === "pending_verification" ? "cancelled" : "reversed";
    const auditAction =
      nextStatus === "cancelled" ? "payment_cancelled" : "payment_reversed";

    const allocations = await tx
      .select()
      .from(commissionPaymentAllocationsTable)
      .where(eq(commissionPaymentAllocationsTable.paymentId, paymentId));

    const recordIds = allocations.map((a) => a.commissionRecordId).sort();
    if (recordIds.length > 0) {
      await lockOnlineBookingSources(tx, recordIds);
      await tx.execute(sql`
        SELECT id FROM commission_records
        WHERE id IN (${sql.join(recordIds.map((id) => sql`${id}`), sql`, `)})
        ORDER BY id
        FOR UPDATE
      `);
    }

    const now = new Date();
    await tx
      .update(commissionPaymentsTable)
      .set({
        status: nextStatus,
        cancelledBy: actor.id,
        cancelledByName: actor.fullName,
        cancelledAt: now,
        cancellationReason: trimmedReason,
        reconciled: false,
        updatedAt: now,
      })
      .where(eq(commissionPaymentsTable.id, paymentId));

    for (const recordId of recordIds) {
      await recalculateCommissionRecordInTx(tx, recordId);
    }

    await tx.insert(commissionPaymentAuditLogsTable).values({
      id: randomUUID(),
      paymentId,
      commissionRecordId: recordIds.length === 1 ? recordIds[0] : null,
      agentId: payment.agentId,
      action: auditAction,
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      details: {
        paymentNumber: payment.paymentNumber,
        previousStatus: payment.status,
        newStatus: nextStatus,
        totalAmount: Number(payment.totalAmount),
        reason: trimmedReason,
      },
    });

    return hydrateSinglePayment(tx, paymentId);
  });
}

export async function reconcileCommissionPayment(
  paymentId: string,
  input: {
    reconciled: boolean;
    reconciliationReference?: string;
    reconciliationNotes?: string;
  },
  actor: CommissionActor,
) {
  return db.transaction(async (tx) => {
    const lockRes = await tx.execute(
      sql`SELECT id FROM commission_payments WHERE id = ${paymentId} FOR UPDATE`,
    );
    if (!lockRes.rows?.length) {
      throw new CommissionServiceError(404, "Commission payment not found");
    }

    const payment = await tx.query.commissionPaymentsTable.findFirst({
      where: eq(commissionPaymentsTable.id, paymentId),
    });
    if (!payment) {
      throw new CommissionServiceError(404, "Commission payment not found");
    }
    if (payment.status !== "completed") {
      throw new CommissionServiceError(
        400,
        "Only completed commission payments can be reconciled.",
      );
    }

    const now = new Date();
    await tx
      .update(commissionPaymentsTable)
      .set({
        reconciled: Boolean(input.reconciled),
        reconciledBy: input.reconciled ? actor.id : null,
        reconciledByName: input.reconciled ? actor.fullName : null,
        reconciledAt: input.reconciled ? now : null,
        reconciliationReference: input.reconciliationReference?.trim() || null,
        reconciliationNotes: input.reconciliationNotes?.trim() || null,
        updatedAt: now,
      })
      .where(eq(commissionPaymentsTable.id, paymentId));

    await tx.insert(commissionPaymentAuditLogsTable).values({
      id: randomUUID(),
      paymentId,
      agentId: payment.agentId,
      action: "payment_reconciled",
      actorId: actor.id,
      actorName: actor.fullName,
      actorRole: actor.role,
      details: {
        paymentNumber: payment.paymentNumber,
        reconciled: Boolean(input.reconciled),
        reconciliationReference: input.reconciliationReference?.trim() || null,
        reconciliationNotes: input.reconciliationNotes?.trim() || null,
      },
    });

    return hydrateSinglePayment(tx, paymentId);
  });
}

// Same classification at display, submission and approval. No catalogue repricing.
const waitingReason = "Waiting for full payment and confirmation";
const payoutReview = sql`
  SELECT r.id, r.status, r.commission_amount, r.amount_paid, r.pending_verification_amount,
    COALESCE(r.booking_type='online' AND
      b.total_price+r.commission_amount=p.price*b.pilgrim_count,false) AS possible_discount,
    CASE
      WHEN r.status='cancelled' THEN 'Commission cancelled'
      WHEN r.amount_paid+r.pending_verification_amount>r.commission_amount THEN 'Allocation exceeds commission'
      WHEN r.booking_type='offline' THEN NULL
      WHEN b.id IS NULL OR b.status='cancelled' OR b.is_archived THEN 'Booking cancelled, archived or missing'
      WHEN c.id IS NULL OR a.id IS NULL OR c.agent_id<>r.agent_id OR c.booking_id<>r.booking_id
        OR b.agent_id IS DISTINCT FROM r.agent_id OR c.amount<>r.commission_amount
        OR c.status::text<>CASE WHEN r.status='paid' THEN 'paid' ELSE 'pending' END
        OR (a.commission_type='percentage' AND a.commission_rate>100)
        OR (c.amount>b.total_price AND c.amount>p.price*GREATEST(b.pilgrim_count,1)
          AND b.pilgrim_type='adult' AND p.price>0) THEN 'Commission source needs review'
      WHEN t.duplicate THEN 'Repeated bank reference'
      WHEN t.test_payment THEN 'Paystack test credit'
      WHEN t.missing_proof THEN 'Missing Paystack settlement'
      WHEN b.amount_paid IS DISTINCT FROM t.verified OR b.amount_paid>b.total_price
        OR b.total_price<=0 THEN 'Booking credit needs review'
      WHEN t.awaiting>0 AND t.awaiting+t.verified>b.total_price THEN 'Pending payments exceed the balance'
      WHEN b.status NOT IN ('confirmed','completed') OR t.verified<b.total_price THEN ${waitingReason}::text
      ELSE NULL
    END reason
  FROM commission_records r LEFT JOIN commissions c ON c.id=r.source_commission_id
  LEFT JOIN bookings b ON b.id=r.booking_id LEFT JOIN agents a ON a.id=r.agent_id
  LEFT JOIN packages p ON p.id=b.package_id LEFT JOIN (${creditLedger}) t ON t.id=b.id
`;

async function holdReasons(ids: string[]) {
  if (!ids.length) return new Map<string,string | null>();
  const rows = await db.execute(sql`SELECT id,reason FROM (${payoutReview}) checked
    WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})`);
  return new Map(rows.rows.map(row => [String(row.id), row.reason == null ? null : String(row.reason)]));
}

async function payoutTotals() {
  const result = await db.execute(sql`
    SELECT
      coalesce(sum(amount_paid + CASE WHEN reason IS NOT NULL THEN 0
        WHEN possible_discount THEN pending_verification_amount ELSE commission_amount-amount_paid END),0) earned,
      coalesce(sum(available) FILTER (WHERE reason IS NULL AND NOT possible_discount),0) eligible,
      coalesce(sum(available) FILTER (WHERE reason IS NULL AND possible_discount),0) discount,
      coalesce(sum(available) FILTER (WHERE reason=${waitingReason}),0) waiting,
      coalesce(sum(available) FILTER (WHERE reason<>${waitingReason}),0) disputed,
      coalesce(sum(pending_verification_amount),0) reserved
    FROM (
      SELECT *, greatest(commission_amount-amount_paid-pending_verification_amount,0) available
      FROM (${payoutReview}) checked WHERE status<>'cancelled'
    ) balances
  `);
  const row = result.rows[0];
  return { earned:Number(row.earned), eligible:Number(row.eligible), discount:Number(row.discount), waiting:Number(row.waiting),
    disputed:Number(row.disputed), reserved:Number(row.reserved) };
}

// The current catalogue price is a review signal only. It may have changed
// since booking and must never be used to recompute an existing entitlement.
const bookingReviewFields = {
  cancelled: sql<boolean>`COALESCE(${bookingsTable.status} = 'cancelled' OR ${bookingsTable.isArchived} = true, false)`,
  possibleDiscount: sql<boolean>`COALESCE(
    ${bookingsTable.totalPrice} + ${commissionRecordsTable.commissionAmount} =
      ${packagesTable.price} * ${bookingsTable.pilgrimCount}, false)`,
};

function serializeCommissionRecord(
  r: typeof commissionRecordsTable.$inferSelect,
  agent?: Pick<
    typeof agentsTable.$inferSelect,
    "id" | "businessName" | "contactPerson" | "agentCode" | "email" | "phone"
  > | null,
  review?: { cancelled: boolean; possibleDiscount: boolean },
  hold?: string | null,
) {
  const commissionAmount = Number(r.commissionAmount);
  const amountPaid = Number(r.amountPaid);
  const pendingVerificationAmount = Number(r.pendingVerificationAmount);
  const outstandingBalance = fromKobo(
    Math.max(0, toKobo(commissionAmount) - toKobo(amountPaid)),
  );
  const sourceChanged = r.bookingType === "online" && !r.sourceCommissionId;
  const bookingCancelled = r.bookingType === "online" && !!review?.cancelled;
  const payoutHold = r.bookingType === "online" && hold === undefined ? "Refresh to check eligibility" : hold ?? null;
  const availableToPay = payoutHold || sourceChanged || bookingCancelled || r.status === "cancelled"
    ? 0
    : fromKobo(Math.max(0, toKobo(outstandingBalance) - toKobo(pendingVerificationAmount)));
  return {
    id: r.id,
    commissionReference: r.commissionReference,
    bookingCancelled,
    payoutHold,
    possibleDiscount: r.bookingType === "online" && !!review?.possibleDiscount,
    sourceCommissionId: r.sourceCommissionId,
    bookingType: r.bookingType as "online" | "offline",
    agentId: r.agentId,
    agentName: agent?.businessName || "Unknown Agent",
    agentCode: agent?.agentCode || null,
    agentContact: agent?.contactPerson || null,
    agentEmail: agent?.email || null,
    agentPhone: agent?.phone || null,
    bookingId: r.bookingId,
    bookingReference: r.bookingReference,
    customerName: r.customerName,
    packageOrService: r.packageOrService,
    bookingAmount: Number(r.bookingAmount),
    commissionAmount,
    amountPaid,
    pendingVerificationAmount,
    outstandingBalance,
    availableToPay,
    status: r.status as CommissionRecordStatus,
    earnedAt: r.earnedAt,
    notes: r.notes,
    cancelledReason: r.cancelledReason,
    createdBy: r.createdBy,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

async function hydrateSinglePayment(store: Store, paymentId: string) {
  const payment = await store.query.commissionPaymentsTable.findFirst({
    where: eq(commissionPaymentsTable.id, paymentId),
  });
  if (!payment) return null;

  const agent = await store.query.agentsTable.findFirst({
    where: eq(agentsTable.id, payment.agentId),
  });
  const allocRows = await store
    .select({
      allocationId: commissionPaymentAllocationsTable.id,
      commissionRecordId: commissionPaymentAllocationsTable.commissionRecordId,
      amount: commissionPaymentAllocationsTable.amount,
      commissionReference: commissionRecordsTable.commissionReference,
      bookingReference: commissionRecordsTable.bookingReference,
      bookingType: commissionRecordsTable.bookingType,
      customerName: commissionRecordsTable.customerName,
    })
    .from(commissionPaymentAllocationsTable)
    .innerJoin(
      commissionRecordsTable,
      eq(
        commissionRecordsTable.id,
        commissionPaymentAllocationsTable.commissionRecordId,
      ),
    )
    .where(eq(commissionPaymentAllocationsTable.paymentId, paymentId));

  return {
    ...payment,
    totalAmount: Number(payment.totalAmount),
    agentName: agent?.businessName || "Unknown Agent",
    agentCode: agent?.agentCode || null,
    allocations: allocRows.map((a) => ({
      ...a,
      amount: Number(a.amount),
    })),
  };
}

export async function getDashboardSummary() {
  await syncOnlineCommissionRecords();

  const now = new Date();
  const startOfToday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0),
  );
  const startOfMonth = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0),
  );

  const [recordStats, paymentStats, methodStats, typeStats, bookingStats] = await Promise.all([
    db.execute(sql`
      SELECT
        COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN commission_amount ELSE 0 END), 0) AS total_earned,
        COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN amount_paid ELSE 0 END), 0) AS total_paid,
        COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN (commission_amount - amount_paid) ELSE 0 END), 0) AS total_awaiting,
        COALESCE(SUM(CASE WHEN status = 'partially_paid' THEN amount_paid ELSE 0 END), 0) AS partially_paid_amount,
        COALESCE(SUM(CASE WHEN status = 'partially_paid' THEN (commission_amount - amount_paid) ELSE 0 END), 0) AS partially_paid_outstanding,
        COUNT(*) FILTER (WHERE status = 'partially_paid')::int AS partially_paid_count,
        COUNT(*) FILTER (WHERE status IN ('unpaid', 'partially_paid', 'pending_verification'))::int AS pending_records_count,
        COUNT(*) FILTER (WHERE status = 'unpaid')::int AS unpaid_records_count,
        COUNT(*) FILTER (WHERE status = 'paid')::int AS paid_records_count,
        COUNT(*) FILTER (WHERE status = 'pending_verification')::int AS pending_verification_records_count,
        COUNT(*) FILTER (WHERE status <> 'cancelled')::int AS active_records_count
      FROM commission_records
    `),
    db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_payments_count,
        COUNT(*) FILTER (WHERE status = 'pending_verification')::int AS pending_verification_payments_count,
        COUNT(*) FILTER (WHERE status IN ('cancelled', 'reversed'))::int AS cancelled_reversed_count,
        COALESCE(SUM(CASE WHEN status = 'completed' AND payment_date >= ${startOfToday} THEN total_amount ELSE 0 END), 0) AS paid_today,
        COALESCE(SUM(CASE WHEN status = 'completed' AND payment_date >= ${startOfMonth} THEN total_amount ELSE 0 END), 0) AS paid_this_month,
        COALESCE(SUM(CASE WHEN status = 'pending_verification' THEN total_amount ELSE 0 END), 0) AS pending_verification_total,
        COUNT(*) FILTER (WHERE status = 'completed' AND reconciled = false)::int AS unreconciled_count,
        COALESCE(SUM(CASE WHEN status = 'completed' AND reconciled = false THEN total_amount ELSE 0 END), 0) AS unreconciled_amount
      FROM commission_payments
    `),
    db.execute(sql`
      SELECT
        payment_method,
        COALESCE(MAX(payment_method_label), payment_method) AS label,
        COUNT(*)::int AS count,
        COALESCE(SUM(total_amount), 0) AS total
      FROM commission_payments
      WHERE status = 'completed'
      GROUP BY payment_method
      ORDER BY total DESC
    `),
    db.execute(sql`
      SELECT
        booking_type,
        COUNT(*)::int AS count,
        COALESCE(SUM(commission_amount), 0) AS earned,
        COALESCE(SUM(amount_paid), 0) AS paid,
        COALESCE(SUM(commission_amount - amount_paid), 0) AS outstanding
      FROM commission_records
      WHERE status <> 'cancelled'
      GROUP BY booking_type
    `),
    db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE b.status = 'cancelled' OR b.is_archived = true)::int AS cancelled_count,
        COALESCE(SUM(r.commission_amount) FILTER (WHERE b.status = 'cancelled' OR b.is_archived = true), 0) AS cancelled_total,
        COUNT(*) FILTER (WHERE b.status <> 'cancelled' AND b.is_archived = false AND b.amount_paid = 0)::int AS unpaid_count,
        COALESCE(SUM(r.commission_amount) FILTER (WHERE b.status <> 'cancelled' AND b.is_archived = false AND b.amount_paid = 0), 0) AS unpaid_total
      FROM commission_records r INNER JOIN bookings b ON b.id = r.booking_id
      WHERE r.booking_type = 'online' AND r.status <> 'cancelled'
    `),
  ]);

  const r = (recordStats.rows[0] || {}) as Record<string, any>;
  const p = (paymentStats.rows[0] || {}) as Record<string, any>;

  const onlineRow = (typeStats.rows as any[]).find((x) => x.booking_type === "online");
  const offlineRow = (typeStats.rows as any[]).find((x) => x.booking_type === "offline");

  return {
    payoutTotals: await payoutTotals(),
    cancelledBookingCount: Number(bookingStats.rows[0]?.cancelled_count ?? 0),
    cancelledBookingCommission: Number(bookingStats.rows[0]?.cancelled_total ?? 0),
    unpaidBookingCount: Number(bookingStats.rows[0]?.unpaid_count ?? 0),
    unpaidBookingCommission: Number(bookingStats.rows[0]?.unpaid_total ?? 0),
    totalCommissionEarned: Number(r.total_earned || 0),
    totalCommissionAwaitingPayment: Number(r.total_awaiting || 0),
    totalCommissionPaid: Number(r.total_paid || 0),
    partiallyPaidAmount: Number(r.partially_paid_amount || 0),
    partiallyPaidOutstanding: Number(r.partially_paid_outstanding || 0),
    partiallyPaidCount: Number(r.partially_paid_count || 0),
    pendingPaymentsCount: Number(r.pending_records_count || 0),
    unpaidRecordsCount: Number(r.unpaid_records_count || 0),
    paidRecordsCount: Number(r.paid_records_count || 0),
    pendingVerificationRecordsCount: Number(r.pending_verification_records_count || 0),
    pendingVerificationPaymentsCount: Number(p.pending_verification_payments_count || 0),
    pendingVerificationTotal: Number(p.pending_verification_total || 0),
    completedPaymentsCount: Number(p.completed_payments_count || 0),
    cancelledReversedCount: Number(p.cancelled_reversed_count || 0),
    totalPaidToday: Number(p.paid_today || 0),
    totalPaidThisMonth: Number(p.paid_this_month || 0),
    unreconciledCount: Number(p.unreconciled_count || 0),
    unreconciledAmount: Number(p.unreconciled_amount || 0),
    activeRecordsCount: Number(r.active_records_count || 0),
    byBookingType: {
      online: {
        count: Number(onlineRow?.count || 0),
        earned: Number(onlineRow?.earned || 0),
        paid: Number(onlineRow?.paid || 0),
        outstanding: Number(onlineRow?.outstanding || 0),
      },
      offline: {
        count: Number(offlineRow?.count || 0),
        earned: Number(offlineRow?.earned || 0),
        paid: Number(offlineRow?.paid || 0),
        outstanding: Number(offlineRow?.outstanding || 0),
      },
    },
    byPaymentMethod: (methodStats.rows as any[]).map((m) => ({
      method: m.payment_method,
      label: m.label,
      count: Number(m.count || 0),
      total: Number(m.total || 0),
    })),
  };
}

export interface ListCommissionRecordsFilters {
  eligibility?: string;
  agentId?: string;
  bookingReference?: string;
  search?: string;
  status?: string;
  bookingType?: string;
  paymentMethod?: string;
  paymentDateFrom?: string;
  paymentDateTo?: string;
  earnedDateFrom?: string;
  earnedDateTo?: string;
  processedBy?: string;
  page?: number;
  limit?: number;
}

export async function listCommissionRecords(
  filters: ListCommissionRecordsFilters,
) {
  await syncOnlineCommissionRecords();

  const page = Math.max(1, Number(filters.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(filters.limit) || 50));
  const offset = (page - 1) * limit;

  const conditions: any[] = [];

  if (filters.agentId && filters.agentId !== "all") {
    conditions.push(eq(commissionRecordsTable.agentId, filters.agentId));
  }
  if (filters.status && filters.status !== "all") {
    conditions.push(eq(commissionRecordsTable.status, filters.status));
  }
  if (filters.bookingType && filters.bookingType !== "all") {
    conditions.push(eq(commissionRecordsTable.bookingType, filters.bookingType));
  }
  if (["eligible","discount","waiting","disputed","reserved"].includes(filters.eligibility ?? "")) {
    const match = filters.eligibility === "eligible" ? sql`reason IS NULL AND NOT possible_discount` :
      filters.eligibility === "discount" ? sql`reason IS NULL AND possible_discount` :
      filters.eligibility === "waiting" ? sql`reason=${waitingReason}` : sql`reason<>${waitingReason}`;
    conditions.push(sql`${commissionRecordsTable.id} IN (
      SELECT id FROM (${payoutReview}) reviewed WHERE status<>'cancelled' AND
      ${filters.eligibility === "reserved" ? sql`pending_verification_amount>0` :
        sql`commission_amount>amount_paid+pending_verification_amount AND ${match}`}
    )`);
  }
  if (filters.bookingReference?.trim()) {
    const q = `%${filters.bookingReference.trim().toLowerCase()}%`;
    conditions.push(sql`LOWER(${commissionRecordsTable.bookingReference}) LIKE ${q}`);
  }
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    conditions.push(sql`(
      LOWER(${commissionRecordsTable.commissionReference}) LIKE ${q}
      OR LOWER(${commissionRecordsTable.bookingReference}) LIKE ${q}
      OR LOWER(COALESCE(${commissionRecordsTable.customerName}, '')) LIKE ${q}
      OR LOWER(COALESCE(${commissionRecordsTable.packageOrService}, '')) LIKE ${q}
      OR LOWER(COALESCE(${agentsTable.businessName}, '')) LIKE ${q}
      OR LOWER(COALESCE(${agentsTable.agentCode}, '')) LIKE ${q}
    )`);
  }
  if (filters.earnedDateFrom) {
    const d = new Date(filters.earnedDateFrom);
    if (!Number.isNaN(d.getTime())) {
      conditions.push(gte(commissionRecordsTable.earnedAt, d));
    }
  }
  if (filters.earnedDateTo) {
    const d = new Date(filters.earnedDateTo);
    if (!Number.isNaN(d.getTime())) {
      d.setUTCHours(23, 59, 59, 999);
      conditions.push(lte(commissionRecordsTable.earnedAt, d));
    }
  }

  // Filters tied to payment records (paymentMethod, paymentDateFrom/To, processedBy)
  const paymentSubConditions: any[] = [];
  if (filters.paymentMethod && filters.paymentMethod !== "all") {
    paymentSubConditions.push(
      sql`cp.payment_method = ${filters.paymentMethod}`,
    );
  }
  if (filters.processedBy && filters.processedBy !== "all") {
    paymentSubConditions.push(sql`cp.processed_by = ${filters.processedBy}`);
  }
  if (filters.paymentDateFrom) {
    const d = new Date(filters.paymentDateFrom);
    if (!Number.isNaN(d.getTime())) {
      paymentSubConditions.push(sql`cp.payment_date >= ${d}`);
    }
  }
  if (filters.paymentDateTo) {
    const d = new Date(filters.paymentDateTo);
    if (!Number.isNaN(d.getTime())) {
      d.setUTCHours(23, 59, 59, 999);
      paymentSubConditions.push(sql`cp.payment_date <= ${d}`);
    }
  }
  if (paymentSubConditions.length > 0) {
    conditions.push(sql`EXISTS (
      SELECT 1
      FROM commission_payment_allocations cpa
      INNER JOIN commission_payments cp ON cp.id = cpa.payment_id
      WHERE cpa.commission_record_id = ${commissionRecordsTable.id}
        AND cp.status IN ('completed', 'pending_verification')
        AND ${sql.join(paymentSubConditions, sql` AND `)}
    )`);
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [countRes, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(commissionRecordsTable)
      .leftJoin(agentsTable, eq(agentsTable.id, commissionRecordsTable.agentId))
      .where(where),
    db
      .select({
        record: commissionRecordsTable,
        ...bookingReviewFields,
        agent: {
          id: agentsTable.id,
          businessName: agentsTable.businessName,
          contactPerson: agentsTable.contactPerson,
          agentCode: agentsTable.agentCode,
          email: agentsTable.email,
          phone: agentsTable.phone,
        },
      })
      .from(commissionRecordsTable)
      .leftJoin(bookingsTable, eq(bookingsTable.id, commissionRecordsTable.bookingId))
      .leftJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
      .leftJoin(agentsTable, eq(agentsTable.id, commissionRecordsTable.agentId))
      .where(where)
      .orderBy(desc(commissionRecordsTable.earnedAt), desc(commissionRecordsTable.createdAt))
      .limit(limit)
      .offset(offset),
  ]);

  const recordIds = rows.map((r) => r.record.id);
  const holds = await holdReasons(recordIds);
  const paymentRows = recordIds.length
    ? await db
        .select({
          commissionRecordId: commissionPaymentAllocationsTable.commissionRecordId,
          allocatedAmount: commissionPaymentAllocationsTable.amount,
          paymentId: commissionPaymentsTable.id,
          paymentNumber: commissionPaymentsTable.paymentNumber,
          paymentMethod: commissionPaymentsTable.paymentMethod,
          paymentMethodLabel: commissionPaymentsTable.paymentMethodLabel,
          paymentDate: commissionPaymentsTable.paymentDate,
          transactionReference: commissionPaymentsTable.transactionReference,
          status: commissionPaymentsTable.status,
          processedBy: commissionPaymentsTable.processedBy,
          processedByName: commissionPaymentsTable.processedByName,
          authorizedByName: commissionPaymentsTable.authorizedByName,
          reconciled: commissionPaymentsTable.reconciled,
        })
        .from(commissionPaymentAllocationsTable)
        .innerJoin(
          commissionPaymentsTable,
          eq(
            commissionPaymentsTable.id,
            commissionPaymentAllocationsTable.paymentId,
          ),
        )
        .where(
          inArray(commissionPaymentAllocationsTable.commissionRecordId, recordIds),
        )
        .orderBy(desc(commissionPaymentsTable.paymentDate))
    : [];

  const paymentsByRecord = new Map<string, any[]>();
  for (const p of paymentRows) {
    const list = paymentsByRecord.get(p.commissionRecordId) || [];
    list.push({
      ...p,
      allocatedAmount: Number(p.allocatedAmount),
    });
    paymentsByRecord.set(p.commissionRecordId, list);
  }

  return {
    records: rows.map((row) => ({
      ...serializeCommissionRecord(row.record, row.agent, row, holds.get(row.record.id)),
      payments: paymentsByRecord.get(row.record.id) || [],
    })),
    total: Number(countRes[0]?.count || 0),
    page,
    limit,
  };
}

export async function getCommissionRecordDetail(recordId: string) {
  await syncOnlineCommissionRecords();

  const row = await db
    .select({
      record: commissionRecordsTable,
      ...bookingReviewFields,
      agent: {
        id: agentsTable.id,
        businessName: agentsTable.businessName,
        contactPerson: agentsTable.contactPerson,
        agentCode: agentsTable.agentCode,
        email: agentsTable.email,
        phone: agentsTable.phone,
      },
    })
    .from(commissionRecordsTable)
    .leftJoin(bookingsTable, eq(bookingsTable.id, commissionRecordsTable.bookingId))
    .leftJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
    .leftJoin(agentsTable, eq(agentsTable.id, commissionRecordsTable.agentId))
    .where(eq(commissionRecordsTable.id, recordId))
    .limit(1);

  if (!row.length) {
    throw new CommissionServiceError(404, "Commission record not found");
  }

  const allocations = await db
    .select({
      allocationId: commissionPaymentAllocationsTable.id,
      allocatedAmount: commissionPaymentAllocationsTable.amount,
      payment: commissionPaymentsTable,
    })
    .from(commissionPaymentAllocationsTable)
    .innerJoin(
      commissionPaymentsTable,
      eq(commissionPaymentsTable.id, commissionPaymentAllocationsTable.paymentId),
    )
    .where(eq(commissionPaymentAllocationsTable.commissionRecordId, recordId))
    .orderBy(desc(commissionPaymentsTable.paymentDate));

  const paymentIds = allocations.map((a) => a.payment.id);
  const auditWhere = paymentIds.length
    ? sql`${commissionPaymentAuditLogsTable.commissionRecordId} = ${recordId} OR ${commissionPaymentAuditLogsTable.paymentId} IN (${sql.join(paymentIds.map((id) => sql`${id}`), sql`, `)})`
    : eq(commissionPaymentAuditLogsTable.commissionRecordId, recordId);

  const auditLogs = await db
    .select()
    .from(commissionPaymentAuditLogsTable)
    .where(auditWhere)
    .orderBy(desc(commissionPaymentAuditLogsTable.createdAt));

  return {
    record: serializeCommissionRecord(row[0].record, row[0].agent, row[0], (await holdReasons([recordId])).get(recordId)),
    payments: allocations.map((a) => ({
      ...a.payment,
      totalAmount: Number(a.payment.totalAmount),
      allocatedAmount: Number(a.allocatedAmount),
    })),
    auditLogs,
  };
}

export interface ListCommissionPaymentsFilters {
  agentId?: string;
  status?: string;
  paymentMethod?: string;
  processedBy?: string;
  reconciled?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export async function listCommissionPayments(
  filters: ListCommissionPaymentsFilters,
) {
  const page = Math.max(1, Number(filters.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(filters.limit) || 50));
  const offset = (page - 1) * limit;

  const conditions: any[] = [];
  if (filters.agentId && filters.agentId !== "all") {
    conditions.push(eq(commissionPaymentsTable.agentId, filters.agentId));
  }
  if (filters.status && filters.status !== "all") {
    conditions.push(eq(commissionPaymentsTable.status, filters.status));
  }
  if (filters.paymentMethod && filters.paymentMethod !== "all") {
    conditions.push(eq(commissionPaymentsTable.paymentMethod, filters.paymentMethod));
  }
  if (filters.processedBy && filters.processedBy !== "all") {
    conditions.push(eq(commissionPaymentsTable.processedBy, filters.processedBy));
  }
  if (filters.reconciled === "true") {
    conditions.push(eq(commissionPaymentsTable.reconciled, true));
  } else if (filters.reconciled === "false") {
    conditions.push(eq(commissionPaymentsTable.reconciled, false));
  }
  if (filters.dateFrom) {
    const d = new Date(filters.dateFrom);
    if (!Number.isNaN(d.getTime())) {
      conditions.push(gte(commissionPaymentsTable.paymentDate, d));
    }
  }
  if (filters.dateTo) {
    const d = new Date(filters.dateTo);
    if (!Number.isNaN(d.getTime())) {
      d.setUTCHours(23, 59, 59, 999);
      conditions.push(lte(commissionPaymentsTable.paymentDate, d));
    }
  }
  if (filters.search?.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    conditions.push(sql`(
      LOWER(${commissionPaymentsTable.paymentNumber}) LIKE ${q}
      OR LOWER(COALESCE(${commissionPaymentsTable.transactionReference}, '')) LIKE ${q}
      OR LOWER(COALESCE(${commissionPaymentsTable.cashVoucherNumber}, '')) LIKE ${q}
      OR LOWER(COALESCE(${commissionPaymentsTable.description}, '')) LIKE ${q}
      OR LOWER(COALESCE(${commissionPaymentsTable.processedByName}, '')) LIKE ${q}
      OR LOWER(COALESCE(${agentsTable.businessName}, '')) LIKE ${q}
    )`);
  }

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [countRes, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(commissionPaymentsTable)
      .leftJoin(agentsTable, eq(agentsTable.id, commissionPaymentsTable.agentId))
      .where(where),
    db
      .select({
        payment: commissionPaymentsTable,
        discountEvidence: sql<string | null>`(
          SELECT log.details->>'discountEvidence' FROM commission_payment_audit_logs log
          WHERE log.payment_id=${commissionPaymentsTable.id} AND log.action IN ('payment_initiated','payment_completed')
          LIMIT 1
        )`,
        agentName: agentsTable.businessName,
        agentCode: agentsTable.agentCode,
      })
      .from(commissionPaymentsTable)
      .leftJoin(agentsTable, eq(agentsTable.id, commissionPaymentsTable.agentId))
      .where(where)
      .orderBy(desc(commissionPaymentsTable.paymentDate), desc(commissionPaymentsTable.createdAt))
      .limit(limit)
      .offset(offset),
  ]);

  const paymentIds = rows.map((r) => r.payment.id);
  const allocRows = paymentIds.length
    ? await db
        .select({
          paymentId: commissionPaymentAllocationsTable.paymentId,
          commissionRecordId: commissionPaymentAllocationsTable.commissionRecordId,
          amount: commissionPaymentAllocationsTable.amount,
          commissionReference: commissionRecordsTable.commissionReference,
          bookingReference: commissionRecordsTable.bookingReference,
          bookingType: commissionRecordsTable.bookingType,
          customerName: commissionRecordsTable.customerName,
        })
        .from(commissionPaymentAllocationsTable)
        .innerJoin(
          commissionRecordsTable,
          eq(
            commissionRecordsTable.id,
            commissionPaymentAllocationsTable.commissionRecordId,
          ),
        )
        .where(inArray(commissionPaymentAllocationsTable.paymentId, paymentIds))
    : [];

  const allocMap = new Map<string, any[]>();
  for (const a of allocRows) {
    const list = allocMap.get(a.paymentId) || [];
    list.push({ ...a, amount: Number(a.amount) });
    allocMap.set(a.paymentId, list);
  }

  return {
    payments: rows.map((r) => ({
      ...r.payment,
      totalAmount: Number(r.payment.totalAmount),
      agentName: r.agentName || "Unknown Agent",
      agentCode: r.agentCode || null,
      discountEvidence: r.discountEvidence,
      allocations: allocMap.get(r.payment.id) || [],
    })),
    total: Number(countRes[0]?.count || 0),
    page,
    limit,
  };
}

export async function listAgentCommissionSummaries(search?: string) {
  await syncOnlineCommissionRecords();

  const searchClause = search?.trim()
    ? sql`WHERE LOWER(a.business_name) LIKE ${`%${search.trim().toLowerCase()}%`}
          OR LOWER(COALESCE(a.agent_code, '')) LIKE ${`%${search.trim().toLowerCase()}%`}
          OR LOWER(COALESCE(a.contact_person, '')) LIKE ${`%${search.trim().toLowerCase()}%`}
          OR LOWER(COALESCE(a.email, '')) LIKE ${`%${search.trim().toLowerCase()}%`}`
    : sql``;

  const res = await db.execute(sql`
    SELECT
      a.id AS agent_id,
      a.business_name,
      a.contact_person,
      a.email,
      a.phone,
      a.agent_code,
      a.commission_rate,
      a.commission_type,
      a.status AS agent_status,
      COUNT(cr.id) FILTER (WHERE cr.status <> 'cancelled')::int AS total_records,
      COUNT(cr.id) FILTER (WHERE cr.booking_type = 'online' AND cr.status <> 'cancelled')::int AS online_records,
      COUNT(cr.id) FILTER (WHERE cr.booking_type = 'offline' AND cr.status <> 'cancelled')::int AS offline_records,
      COALESCE(SUM(CASE WHEN cr.status <> 'cancelled' THEN cr.commission_amount ELSE 0 END), 0) AS total_earned,
      COALESCE(SUM(CASE WHEN cr.status <> 'cancelled' THEN cr.amount_paid ELSE 0 END), 0) AS total_paid,
      COALESCE(SUM(CASE WHEN cr.status <> 'cancelled' THEN cr.pending_verification_amount ELSE 0 END), 0) AS pending_verification,
      COALESCE(SUM(CASE WHEN cr.status <> 'cancelled' THEN (cr.commission_amount - cr.amount_paid) ELSE 0 END), 0) AS outstanding_balance,
      MAX(cr.earned_at) AS last_earned_at
    FROM agents a
    LEFT JOIN commission_records cr ON cr.agent_id = a.id
    ${searchClause}
    GROUP BY a.id
    ORDER BY outstanding_balance DESC, total_earned DESC, a.business_name ASC
  `);

  return (res.rows as any[]).map((row) => ({
    agentId: row.agent_id,
    businessName: row.business_name,
    contactPerson: row.contact_person,
    email: row.email,
    phone: row.phone,
    agentCode: row.agent_code,
    commissionRate: Number(row.commission_rate || 0),
    commissionType: row.commission_type,
    agentStatus: row.agent_status,
    totalRecords: Number(row.total_records || 0),
    onlineRecords: Number(row.online_records || 0),
    offlineRecords: Number(row.offline_records || 0),
    totalEarned: Number(row.total_earned || 0),
    totalPaid: Number(row.total_paid || 0),
    pendingVerification: Number(row.pending_verification || 0),
    outstandingBalance: Number(row.outstanding_balance || 0),
    lastEarnedAt: row.last_earned_at,
  }));
}

export async function getAgentCommissionStatement(
  agentId: string,
  options: { dateFrom?: string; dateTo?: string } = {},
) {
  await syncOnlineCommissionRecords();

  const agent = await db.query.agentsTable.findFirst({
    where: eq(agentsTable.id, agentId),
  });
  if (!agent) {
    throw new CommissionServiceError(404, "Agent not found");
  }

  const recordConditions: any[] = [eq(commissionRecordsTable.agentId, agentId)];
  const paymentConditions: any[] = [eq(commissionPaymentsTable.agentId, agentId)];

  let fromDate: Date | null = null;
  let toDate: Date | null = null;

  if (options.dateFrom) {
    const d = new Date(options.dateFrom);
    if (Number.isNaN(d.getTime())) {
      throw new CommissionServiceError(400, "Invalid statement start date");
    }
    fromDate = d;
    recordConditions.push(gte(commissionRecordsTable.earnedAt, d));
    paymentConditions.push(gte(commissionPaymentsTable.paymentDate, d));
  }
  if (options.dateTo) {
    const d = new Date(options.dateTo);
    if (Number.isNaN(d.getTime())) {
      throw new CommissionServiceError(400, "Invalid statement end date");
    }
    d.setUTCHours(23, 59, 59, 999);
    toDate = d;
    recordConditions.push(lte(commissionRecordsTable.earnedAt, d));
    paymentConditions.push(lte(commissionPaymentsTable.paymentDate, d));
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw new CommissionServiceError(400, "Start date cannot be after end date");
  }

  const [recordRows, payments] = await Promise.all([
    db
      .select({
        record: commissionRecordsTable,
        ...bookingReviewFields,
      })
      .from(commissionRecordsTable)
      .leftJoin(bookingsTable, eq(bookingsTable.id, commissionRecordsTable.bookingId))
      .leftJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
      .where(and(...recordConditions))
      .orderBy(desc(commissionRecordsTable.earnedAt)),
    db
      .select()
      .from(commissionPaymentsTable)
      .where(and(...paymentConditions))
      .orderBy(desc(commissionPaymentsTable.paymentDate)),
  ]);
  const records = recordRows.map((row) => row.record);

  const paymentIds = payments.map((p) => p.id);
  const allocations = paymentIds.length
    ? await db
        .select({
          paymentId: commissionPaymentAllocationsTable.paymentId,
          commissionRecordId: commissionPaymentAllocationsTable.commissionRecordId,
          amount: commissionPaymentAllocationsTable.amount,
          commissionReference: commissionRecordsTable.commissionReference,
          bookingReference: commissionRecordsTable.bookingReference,
          bookingType: commissionRecordsTable.bookingType,
        })
        .from(commissionPaymentAllocationsTable)
        .innerJoin(
          commissionRecordsTable,
          eq(
            commissionRecordsTable.id,
            commissionPaymentAllocationsTable.commissionRecordId,
          ),
        )
        .where(inArray(commissionPaymentAllocationsTable.paymentId, paymentIds))
    : [];

  const allocByPayment = new Map<string, any[]>();
  for (const a of allocations) {
    const list = allocByPayment.get(a.paymentId) || [];
    list.push({ ...a, amount: Number(a.amount) });
    allocByPayment.set(a.paymentId, list);
  }

  const holds = await holdReasons(recordRows.map(row => row.record.id));
  const activeRecords = records.filter((r) => r.status !== "cancelled");
  const totalEarnedKobo = activeRecords.reduce((s, r) => s + toKobo(r.commissionAmount), 0);
  const totalPaidKobo = activeRecords.reduce((s, r) => s + toKobo(r.amountPaid), 0);
  const pendingVerKobo = activeRecords.reduce(
    (s, r) => s + toKobo(r.pendingVerificationAmount),
    0,
  );
  const onlineEarnedKobo = activeRecords
    .filter((r) => r.bookingType === "online")
    .reduce((s, r) => s + toKobo(r.commissionAmount), 0);
  const offlineEarnedKobo = activeRecords
    .filter((r) => r.bookingType === "offline")
    .reduce((s, r) => s + toKobo(r.commissionAmount), 0);

  const periodDisbursedKobo = payments
    .filter((p) => p.status === "completed")
    .reduce((s, p) => s + toKobo(p.totalAmount), 0);

  return {
    generatedAt: new Date().toISOString(),
    period: {
      dateFrom: fromDate ? fromDate.toISOString() : null,
      dateTo: toDate ? toDate.toISOString() : null,
    },
    agent: {
      id: agent.id,
      businessName: agent.businessName,
      contactPerson: agent.contactPerson,
      email: agent.email,
      phone: agent.phone,
      agentCode: agent.agentCode,
      commissionRate: Number(agent.commissionRate),
      commissionType: agent.commissionType,
      status: agent.status,
    },
    summary: {
      totalCommissionEarned: fromKobo(totalEarnedKobo),
      totalCommissionPaid: fromKobo(totalPaidKobo),
      periodDisbursedAmount: fromKobo(periodDisbursedKobo),
      pendingVerificationAmount: fromKobo(pendingVerKobo),
      outstandingBalance: fromKobo(Math.max(0, totalEarnedKobo - totalPaidKobo)),
      onlineCommissionEarned: fromKobo(onlineEarnedKobo),
      offlineCommissionEarned: fromKobo(offlineEarnedKobo),
      recordsCount: activeRecords.length,
      completedPaymentsCount: payments.filter((p) => p.status === "completed").length,
    },
    records: recordRows.map((row) => serializeCommissionRecord(row.record, agent, row, holds.get(row.record.id))),
    payments: payments.map((p) => ({
      ...p,
      totalAmount: Number(p.totalAmount),
      allocations: allocByPayment.get(p.id) || [],
    })),
  };
}

export async function getCommissionReports(options: {
  period?: "daily" | "weekly" | "monthly";
  dateFrom?: string;
  dateTo?: string;
} = {}) {
  await syncOnlineCommissionRecords();

  const period = options.period || "daily";
  const now = new Date();
  const defaultFrom = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      period === "monthly" ? now.getUTCMonth() - 11 : now.getUTCMonth() - 1,
      1,
    ),
  );
  const fromDate = options.dateFrom ? new Date(options.dateFrom) : defaultFrom;
  const toDate = options.dateTo ? new Date(options.dateTo) : now;
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw new CommissionServiceError(400, "Invalid report date range");
  }
  toDate.setUTCHours(23, 59, 59, 999);
  if (fromDate > toDate) {
    throw new CommissionServiceError(400, "Start date cannot be after end date");
  }

  const truncUnit =
    period === "monthly" ? "month" : period === "weekly" ? "week" : "day";

  const [
    timeSeriesRes,
    byAgentRes,
    byStaffRes,
    byMethodRes,
    onlineVsOfflineRes,
    outstandingRes,
    reconciliationRes,
  ] = await Promise.all([
    db.execute(sql`
      SELECT
        date_trunc(${sql.raw(`'${truncUnit}'`)}, payment_date)::date::text AS bucket,
        COUNT(*)::int AS payment_count,
        COALESCE(SUM(total_amount), 0) AS total_paid,
        COALESCE(SUM(CASE WHEN payment_method = 'bank_transfer' THEN total_amount ELSE 0 END), 0) AS bank_transfer_total,
        COALESCE(SUM(CASE WHEN payment_method = 'cash' THEN total_amount ELSE 0 END), 0) AS cash_total,
        COALESCE(SUM(CASE WHEN payment_method NOT IN ('bank_transfer', 'cash') THEN total_amount ELSE 0 END), 0) AS other_total
      FROM commission_payments
      WHERE status = 'completed'
        AND payment_date >= ${fromDate}
        AND payment_date <= ${toDate}
      GROUP BY bucket
      ORDER BY bucket ASC
    `),
    db.execute(sql`
      SELECT
        a.id AS agent_id,
        a.business_name,
        a.agent_code,
        COUNT(cp.id)::int AS payment_count,
        COALESCE(SUM(cp.total_amount), 0) AS total_paid
      FROM commission_payments cp
      INNER JOIN agents a ON a.id = cp.agent_id
      WHERE cp.status = 'completed'
        AND cp.payment_date >= ${fromDate}
        AND cp.payment_date <= ${toDate}
      GROUP BY a.id
      ORDER BY total_paid DESC
    `),
    db.execute(sql`
      SELECT
        processed_by AS staff_id,
        MAX(processed_by_name) AS staff_name,
        COUNT(*)::int AS payment_count,
        COALESCE(SUM(total_amount), 0) AS total_paid,
        COUNT(*) FILTER (WHERE reconciled = true)::int AS reconciled_count
      FROM commission_payments
      WHERE status = 'completed'
        AND payment_date >= ${fromDate}
        AND payment_date <= ${toDate}
      GROUP BY processed_by
      ORDER BY total_paid DESC
    `),
    db.execute(sql`
      SELECT
        payment_method,
        COALESCE(MAX(payment_method_label), payment_method) AS label,
        COUNT(*)::int AS payment_count,
        COALESCE(SUM(total_amount), 0) AS total_paid,
        COUNT(*) FILTER (WHERE reconciled = true)::int AS reconciled_count,
        COALESCE(SUM(CASE WHEN reconciled = true THEN total_amount ELSE 0 END), 0) AS reconciled_amount
      FROM commission_payments
      WHERE status = 'completed'
        AND payment_date >= ${fromDate}
        AND payment_date <= ${toDate}
      GROUP BY payment_method
      ORDER BY total_paid DESC
    `),
    db.execute(sql`
      SELECT
        booking_type,
        COUNT(*)::int AS records_count,
        COALESCE(SUM(booking_amount), 0) AS total_booking_amount,
        COALESCE(SUM(commission_amount), 0) AS total_earned,
        COALESCE(SUM(amount_paid), 0) AS total_paid,
        COALESCE(SUM(commission_amount - amount_paid), 0) AS total_outstanding
      FROM commission_records
      WHERE status <> 'cancelled'
        AND earned_at >= ${fromDate}
        AND earned_at <= ${toDate}
      GROUP BY booking_type
    `),
    db.execute(sql`
      SELECT
        a.id AS agent_id,
        a.business_name,
        a.agent_code,
        COUNT(cr.id)::int AS unpaid_records,
        COALESCE(SUM(cr.commission_amount), 0) AS total_earned,
        COALESCE(SUM(cr.amount_paid), 0) AS total_paid,
        COALESCE(SUM(cr.pending_verification_amount), 0) AS pending_verification,
        COALESCE(SUM(cr.commission_amount - cr.amount_paid), 0) AS outstanding_balance
      FROM commission_records cr
      INNER JOIN agents a ON a.id = cr.agent_id
      WHERE cr.status IN ('unpaid', 'partially_paid', 'pending_verification')
      GROUP BY a.id
      HAVING SUM(cr.commission_amount - cr.amount_paid) > 0
      ORDER BY outstanding_balance DESC
    `),
    db.execute(sql`
      SELECT
        payment_method,
        COALESCE(MAX(payment_method_label), payment_method) AS label,
        COUNT(*) FILTER (WHERE reconciled = true)::int AS reconciled_count,
        COALESCE(SUM(CASE WHEN reconciled = true THEN total_amount ELSE 0 END), 0) AS reconciled_total,
        COUNT(*) FILTER (WHERE reconciled = false)::int AS unreconciled_count,
        COALESCE(SUM(CASE WHEN reconciled = false THEN total_amount ELSE 0 END), 0) AS unreconciled_total
      FROM commission_payments
      WHERE status = 'completed'
        AND payment_date >= ${fromDate}
        AND payment_date <= ${toDate}
      GROUP BY payment_method
      ORDER BY payment_method ASC
    `),
  ]);

  return {
    period,
    dateFrom: fromDate.toISOString(),
    dateTo: toDate.toISOString(),
    timeSeries: (timeSeriesRes.rows as any[]).map((r) => ({
      bucket: r.bucket,
      paymentCount: Number(r.payment_count || 0),
      totalPaid: Number(r.total_paid || 0),
      bankTransferTotal: Number(r.bank_transfer_total || 0),
      cashTotal: Number(r.cash_total || 0),
      otherTotal: Number(r.other_total || 0),
    })),
    byAgent: (byAgentRes.rows as any[]).map((r) => ({
      agentId: r.agent_id,
      businessName: r.business_name,
      agentCode: r.agent_code,
      paymentCount: Number(r.payment_count || 0),
      totalPaid: Number(r.total_paid || 0),
    })),
    byStaff: (byStaffRes.rows as any[]).map((r) => ({
      staffId: r.staff_id,
      staffName: r.staff_name,
      paymentCount: Number(r.payment_count || 0),
      totalPaid: Number(r.total_paid || 0),
      reconciledCount: Number(r.reconciled_count || 0),
    })),
    byPaymentMethod: (byMethodRes.rows as any[]).map((r) => ({
      method: r.payment_method,
      label: r.label,
      paymentCount: Number(r.payment_count || 0),
      totalPaid: Number(r.total_paid || 0),
      reconciledCount: Number(r.reconciled_count || 0),
      reconciledAmount: Number(r.reconciled_amount || 0),
    })),
    onlineVsOffline: (onlineVsOfflineRes.rows as any[]).map((r) => ({
      bookingType: r.booking_type,
      recordsCount: Number(r.records_count || 0),
      totalBookingAmount: Number(r.total_booking_amount || 0),
      totalEarned: Number(r.total_earned || 0),
      totalPaid: Number(r.total_paid || 0),
      totalOutstanding: Number(r.total_outstanding || 0),
    })),
    outstandingByAgent: (outstandingRes.rows as any[]).map((r) => ({
      agentId: r.agent_id,
      businessName: r.business_name,
      agentCode: r.agent_code,
      unpaidRecords: Number(r.unpaid_records || 0),
      totalEarned: Number(r.total_earned || 0),
      totalPaid: Number(r.total_paid || 0),
      pendingVerification: Number(r.pending_verification || 0),
      outstandingBalance: Number(r.outstanding_balance || 0),
    })),
    reconciliationSummary: (reconciliationRes.rows as any[]).map((r) => ({
      method: r.payment_method,
      label: r.label,
      reconciledCount: Number(r.reconciled_count || 0),
      reconciledTotal: Number(r.reconciled_total || 0),
      unreconciledCount: Number(r.unreconciled_count || 0),
      unreconciledTotal: Number(r.unreconciled_total || 0),
    })),
  };
}

export async function listAuditLogs(options: {
  agentId?: string;
  action?: string;
  limit?: number;
  offset?: number;
} = {}) {
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 100));
  const offset = Math.max(0, Number(options.offset) || 0);
  const conditions: any[] = [];
  if (options.agentId && options.agentId !== "all") {
    conditions.push(eq(commissionPaymentAuditLogsTable.agentId, options.agentId));
  }
  if (options.action && options.action !== "all") {
    conditions.push(eq(commissionPaymentAuditLogsTable.action, options.action));
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [countRes, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(commissionPaymentAuditLogsTable)
      .where(where),
    db
      .select({
        log: commissionPaymentAuditLogsTable,
        agentName: agentsTable.businessName,
      })
      .from(commissionPaymentAuditLogsTable)
      .leftJoin(
        agentsTable,
        eq(agentsTable.id, commissionPaymentAuditLogsTable.agentId),
      )
      .where(where)
      .orderBy(desc(commissionPaymentAuditLogsTable.createdAt))
      .limit(limit)
      .offset(offset),
  ]);

  return {
    logs: rows.map((r) => ({
      ...r.log,
      agentName: r.agentName || null,
    })),
    total: Number(countRes[0]?.count || 0),
  };
}
