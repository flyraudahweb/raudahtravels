import { Router, type NextFunction, type Request, type Response } from "express";
import { getAuth } from "@clerk/express";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  agentsTable,
  db,
  profilesTable,
  staffPermissionsTable,
} from "@workspace/db";
import { activeBookingProfile } from "../lib/bookingAccess";
import {
  approveCommissionPayment,
  cancelOfflineCommissionRecord,
  cancelOrReverseCommissionPayment,
  CommissionServiceError,
  getAgentCommissionStatement,
  getCommissionRecordDetail,
  getCommissionReports,
  getCommissionSettings,
  getDashboardSummary,
  listAgentCommissionSummaries,
  listAuditLogs,
  listCommissionPayments,
  listCommissionRecords,
  reconcileCommissionPayment,
  recordCommissionPayment,
  registerOfflineCommission,
  updateCommissionSettings,
  type CommissionActor,
} from "../services/commissions/commissionPaymentService";

const router = Router();

export interface CommissionAccess {
  canView: boolean;
  canRecord: boolean;
  canApprove: boolean;
  canConfigure: boolean;
  roleLabel: string;
}

type CommissionAuthedRequest = Request & {
  commissionProfile?: typeof profilesTable.$inferSelect;
  commissionAccess?: CommissionAccess;
};

async function resolveCommissionAccess(
  profile: typeof profilesTable.$inferSelect,
): Promise<CommissionAccess> {
  if (profile.accountStatus !== "active") {
    return {
      canView: false,
      canRecord: false,
      canApprove: false,
      canConfigure: false,
      roleLabel: "Inactive",
    };
  }
  if (profile.role === "super_admin") {
    return {
      canView: true,
      canRecord: true,
      canApprove: true,
      canConfigure: true,
      roleLabel: "Super Admin",
    };
  }
  if (profile.role === "admin") {
    return {
      canView: true,
      canRecord: true,
      canApprove: true,
      canConfigure: true,
      roleLabel: "Admin",
    };
  }
  if (profile.role !== "staff") {
    return {
      canView: false,
      canRecord: false,
      canApprove: false,
      canConfigure: false,
      roleLabel: profile.role,
    };
  }

  const grants = await db.query.staffPermissionsTable.findMany({
    where: eq(staffPermissionsTable.userId, profile.id),
  });
  const perms = new Set(grants.map((g) => g.permission));

  const canApprove = perms.has("commission_approve");
  const canRecord = canApprove || perms.has("commission_payments");
  const canView =
    canRecord ||
    perms.has("commission_view") ||
    perms.has("bookings") ||
    perms.has("agents");
  const canConfigure = canApprove;

  const roleLabel = canApprove
    ? "Finance Manager"
    : canRecord
      ? "Accounts Staff"
      : canView
        ? "Booking Staff (View Only)"
        : "Staff";

  return { canView, canRecord, canApprove, canConfigure, roleLabel };
}

function requireCommissionAccess(level: "view" | "record" | "approve" | "configure") {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId: clerkUserId } = getAuth(req);
      if (!clerkUserId) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const profile = await activeBookingProfile(clerkUserId);
      if (!profile) {
        return res.status(403).json({ error: "Active account required" });
      }
      if (!["super_admin", "admin", "staff"].includes(profile.role)) {
        return res.status(403).json({ error: "Staff or administrator access required" });
      }
      const access = await resolveCommissionAccess(profile);
      const allowed =
        level === "view"
          ? access.canView
          : level === "record"
            ? access.canRecord
            : level === "approve"
              ? access.canApprove
              : access.canConfigure;

      if (!allowed) {
        return res.status(403).json({
          error: `Insufficient commission permissions (${level} access required)`,
        });
      }

      (req as CommissionAuthedRequest).commissionProfile = profile;
      (req as CommissionAuthedRequest).commissionAccess = access;
      return next();
    } catch (err) {
      return handleCommissionError(res, err);
    }
  };
}

function actorFromReq(req: Request): CommissionActor {
  const p = (req as CommissionAuthedRequest).commissionProfile!;
  return {
    id: p.id,
    fullName: p.fullName,
    role: p.role,
  };
}

function handleCommissionError(res: Response, err: unknown) {
  if (err instanceof CommissionServiceError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  if (err instanceof z.ZodError) {
    const first = err.issues[0];
    return res.status(400).json({
      error: first?.message || "Invalid request payload",
      issues: err.issues,
    });
  }
  console.error("[commission-payments] error:", err);
  return res.status(500).json({ error: "Internal server error" });
}

// ── Validation schemas ──────────────────────────────────────────────────────

const MAX_COMMISSION_AMOUNT = 999_999_999_999.99;
const hasAtMostTwoDecimals = (n: number) =>
  Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;

const nonNegativeMoney = (msg: string) =>
  z.coerce
    .number()
    .finite("Amount must be a finite number")
    .min(0, msg)
    .max(
      MAX_COMMISSION_AMOUNT,
      `Amount cannot exceed ${MAX_COMMISSION_AMOUNT.toLocaleString()}`,
    )
    .refine(hasAtMostTwoDecimals, "Amount must have at most 2 decimal places");

const positiveMoney = (msg: string) =>
  z.coerce
    .number()
    .finite("Amount must be a finite number")
    .positive(msg)
    .max(
      MAX_COMMISSION_AMOUNT,
      `Amount cannot exceed ${MAX_COMMISSION_AMOUNT.toLocaleString()}`,
    )
    .refine(hasAtMostTwoDecimals, "Amount must have at most 2 decimal places");

const offlineCommissionSchema = z.object({
  agentId: z.string().min(1, "Agent is required"),
  bookingReference: z.string().trim().min(1, "Booking reference is required").max(120),
  customerName: z.string().trim().min(1, "Customer name is required").max(180),
  packageOrService: z.string().trim().max(180).optional(),
  bookingAmount: nonNegativeMoney("Booking amount must be non-negative"),
  commissionAmount: positiveMoney("Commission amount must be greater than 0"),
  earnedAt: z.string().optional(),
  notes: z.string().max(2000).optional(),
});

const recordPaymentSchema = z.object({
  discountEvidence: z.string().trim().min(4).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._/-]*$/, "Use an internal document reference").optional(),
  agentId: z.string().min(1, "Agent is required"),
  allocations: z
    .array(
      z.object({
        commissionRecordId: z.string().min(1),
        amount: positiveMoney("Allocation amount must be positive"),
      }),
    )
    .min(1, "Select at least one commission record"),
  paymentMethod: z.string().trim().min(1, "Payment method is required").max(60),
  paymentMethodLabel: z.string().trim().max(100).optional(),
  paymentDate: z.string().optional(),
  transactionReference: z
    .string()
    .trim()
    .max(160)
    .refine(
      (v) => !/^WALLET-/i.test(v),
      "Transaction reference cannot start with WALLET-",
    )
    .optional(),
  description: z.string().trim().max(2000).optional(),
  evidenceUrl: z.string().trim().max(500).optional(),
  bankName: z.string().trim().max(120).optional(),
  accountNumber: z.string().trim().max(60).optional(),
  cashRecipientName: z.string().trim().max(160).optional(),
  cashVoucherNumber: z.string().trim().max(120).optional(),
  authorizedBy: z.string().trim().optional(),
  idempotencyKey: z.string().trim().max(160).optional(),
});

const approvePaymentSchema = z.object({
  notes: z.string().trim().max(1000).optional(),
});

const cancelReasonSchema = z.object({
  reason: z.string().trim().min(3, "Please provide a reason (at least 3 characters)").max(1000),
});

const cancelPaymentSchema = cancelReasonSchema.extend({
  expectedStatus: z.enum(["pending_verification", "completed"]),
});

const reconcileSchema = z.object({
  reconciled: z.boolean(),
  reconciliationReference: z.string().trim().max(160).optional(),
  reconciliationNotes: z.string().trim().max(1000).optional(),
});

const settingsSchema = z.object({
  approvalWorkflowEnabled: z.boolean().optional(),
  requireDualApproval: z.boolean().optional(),
  approvalThresholdAmount: nonNegativeMoney("Approval threshold must be non-negative").optional(),
  allowAgentPortalStatements: z.boolean().optional(),
  customPaymentMethods: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(40),
        label: z.string().trim().min(1).max(80),
        requiresReference: z.boolean().default(false),
        active: z.boolean().default(true),
      }),
    )
    .max(20)
    .optional(),
});

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN & STAFF ROUTES (/api/admin/commission-payments/*)
// ═════════════════════════════════════════════════════════════════════════════

router.get(
  "/admin/commission-payments/access",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const settings = await getCommissionSettings();
      const access = (req as CommissionAuthedRequest).commissionAccess!;
      const profile = (req as CommissionAuthedRequest).commissionProfile!;
      return res.json({
        access,
        actor: {
          id: profile.id,
          fullName: profile.fullName,
          role: profile.role,
        },
        settings,
      });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/dashboard",
  requireCommissionAccess("view"),
  async (_req, res) => {
    try {
      const summary = await getDashboardSummary();
      return res.json(summary);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/records",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const result = await listCommissionRecords({
        eligibility: q.eligibility,
        agentId: q.agentId,
        bookingReference: q.bookingReference,
        search: q.search,
        status: q.status,
        bookingType: q.bookingType,
        paymentMethod: q.paymentMethod,
        paymentDateFrom: q.paymentDateFrom,
        paymentDateTo: q.paymentDateTo,
        earnedDateFrom: q.earnedDateFrom,
        earnedDateTo: q.earnedDateTo,
        processedBy: q.processedBy,
        page: q.page ? Number(q.page) : 1,
        limit: q.limit ? Number(q.limit) : 50,
      });
      return res.json(result);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/records/:id",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const detail = await getCommissionRecordDetail(String(req.params.id));
      return res.json(detail);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.post(
  "/admin/commission-payments/records/offline",
  requireCommissionAccess("record"),
  async (req, res) => {
    try {
      const parsed = offlineCommissionSchema.parse(req.body);
      const record = await registerOfflineCommission(parsed, actorFromReq(req));
      return res.status(201).json({ record });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.post(
  "/admin/commission-payments/records/:id/cancel-offline",
  requireCommissionAccess("approve"),
  async (req, res) => {
    try {
      const { reason } = cancelReasonSchema.parse(req.body);
      const record = await cancelOfflineCommissionRecord(
        String(req.params.id),
        reason,
        actorFromReq(req),
      );
      return res.json({ record });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/payments",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const result = await listCommissionPayments({
        agentId: q.agentId,
        status: q.status,
        paymentMethod: q.paymentMethod,
        processedBy: q.processedBy,
        reconciled: q.reconciled,
        dateFrom: q.dateFrom,
        dateTo: q.dateTo,
        search: q.search,
        page: q.page ? Number(q.page) : 1,
        limit: q.limit ? Number(q.limit) : 50,
      });
      return res.json(result);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.post(
  "/admin/commission-payments/payments",
  requireCommissionAccess("record"),
  async (req, res) => {
    try {
      const parsed = recordPaymentSchema.parse(req.body);
      const result = await recordCommissionPayment(parsed, actorFromReq(req));
      return res.status(result.idempotentReplay ? 200 : 201).json(result);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.post(
  "/admin/commission-payments/payments/:id/approve",
  requireCommissionAccess("approve"),
  async (req, res) => {
    try {
      const { notes } = approvePaymentSchema.parse(req.body ?? {});
      const payment = await approveCommissionPayment(
        String(req.params.id),
        actorFromReq(req),
        notes,
      );
      return res.json({ payment });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.post(
  "/admin/commission-payments/payments/:id/cancel",
  requireCommissionAccess("approve"),
  async (req, res) => {
    try {
      const { reason, expectedStatus } = cancelPaymentSchema.parse(req.body);
      const payment = await cancelOrReverseCommissionPayment(
        String(req.params.id),
        reason,
        expectedStatus,
        actorFromReq(req),
      );
      return res.json({ payment });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.post(
  "/admin/commission-payments/payments/:id/reconcile",
  requireCommissionAccess("approve"),
  async (req, res) => {
    try {
      const parsed = reconcileSchema.parse(req.body);
      const payment = await reconcileCommissionPayment(
        String(req.params.id),
        parsed,
        actorFromReq(req),
      );
      return res.json({ payment });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/agents",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const search = (req.query.search as string | undefined) || undefined;
      const agents = await listAgentCommissionSummaries(search);
      return res.json({ agents });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/agents/:agentId/statement",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const statement = await getAgentCommissionStatement(
        String(req.params.agentId),
        { dateFrom: q.dateFrom, dateTo: q.dateTo },
      );
      return res.json(statement);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/reports",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const period =
        q.period === "weekly" || q.period === "monthly" ? q.period : "daily";
      const report = await getCommissionReports({
        period,
        dateFrom: q.dateFrom,
        dateTo: q.dateTo,
      });
      return res.json(report);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/audit-logs",
  requireCommissionAccess("view"),
  async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const result = await listAuditLogs({
        agentId: q.agentId,
        action: q.action,
        limit: q.limit ? Number(q.limit) : 100,
        offset: q.offset ? Number(q.offset) : 0,
      });
      return res.json(result);
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/settings",
  requireCommissionAccess("view"),
  async (_req, res) => {
    try {
      const settings = await getCommissionSettings();
      return res.json({ settings });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.put(
  "/admin/commission-payments/settings",
  requireCommissionAccess("configure"),
  async (req, res) => {
    try {
      const parsed = settingsSchema.parse(req.body);
      const settings = await updateCommissionSettings(parsed, actorFromReq(req));
      return res.json({ settings });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

router.get(
  "/admin/commission-payments/staff-options",
  requireCommissionAccess("view"),
  async (_req, res) => {
    try {
      const staff = await db
        .select({
          id: profilesTable.id,
          fullName: profilesTable.fullName,
          role: profilesTable.role,
        })
        .from(profilesTable)
        .where(
          and(
            eq(profilesTable.accountStatus, "active"),
            inArray(profilesTable.role, ["super_admin", "admin", "staff"]),
          ),
        )
        .orderBy(profilesTable.fullName);
      return res.json({ staff });
    } catch (err) {
      return handleCommissionError(res, err);
    }
  },
);

// ═════════════════════════════════════════════════════════════════════════════
// AGENT PORTAL READ-ONLY SELF-SERVICE ROUTES
// Strictly isolated to the authenticated agent's own records.
// ═════════════════════════════════════════════════════════════════════════════

router.get("/agent/commission-statement", async (req, res) => {
  try {
    const { userId: clerkUserId } = getAuth(req);
    if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

    const profile = await activeBookingProfile(clerkUserId);
    if (!profile) return res.status(403).json({ error: "Active account required" });
    if (profile.role !== "agent") {
      return res.status(403).json({ error: "Agent access required" });
    }

    const agent = await db.query.agentsTable.findFirst({
      where: eq(agentsTable.userId, profile.id),
    });
    if (!agent) {
      return res.status(404).json({ error: "Agent profile not found" });
    }
    if (agent.status !== "active") {
      return res.status(403).json({ error: "Agent account is not active" });
    }

    const settings = await getCommissionSettings();
    if (!settings.allowAgentPortalStatements) {
      return res.status(403).json({
        error: "Commission statements are currently disabled in the agent portal.",
      });
    }

    const q = req.query as Record<string, string | undefined>;
    // Security: Always derive agentId solely from the authenticated session, never req.query/req.params.
    const statement = await getAgentCommissionStatement(agent.id, {
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
    });

    // Omit internal reconciliation notes from agent self-service view
    return res.json({
      ...statement,
      records: statement.records.map(r => ({
        ...r, availableToPay: r.possibleDiscount ? 0 : r.availableToPay,
        payoutHold: r.payoutHold || (r.possibleDiscount && r.availableToPay > 0) ? "Awaiting finance review" : null,
      })),
      payments: statement.payments.map((p) => ({
        id: p.id,
        paymentNumber: p.paymentNumber,
        totalAmount: p.totalAmount,
        paymentMethod: p.paymentMethod,
        paymentMethodLabel: p.paymentMethodLabel,
        paymentDate: p.paymentDate,
        transactionReference: p.transactionReference,
        description: p.description,
        evidenceUrl: p.evidenceUrl,
        status: p.status,
        cancellationReason: p.cancellationReason,
        cancelledAt: p.cancelledAt,
        allocations: p.allocations,
      })),
    });
  } catch (err) {
    return handleCommissionError(res, err);
  }
});

export default router;
