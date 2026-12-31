import { allocateFlight, allocationInput, previewAllocation } from "../services/registration/flightAllocation";
import { FlightPlanError } from "../services/registration/packageFlights";
import { notifyJourney } from "../services/registration/journeyProgress";
import { agentCommission, commissionRateError } from "../services/commissions/rates";
import { changeAgentStatus } from "../services/agentStatus";
import { registrationTransaction, registrationDb } from "../services/registration/database";
import { Router, type Request, type Response, type NextFunction } from "express";
import { getAuth } from "@clerk/express";
import { db } from "@workspace/db";
import { sendEmail, sendAgentApprovalEmail, sendStaffWelcomeEmail } from "../utils/email.js";
import { createNotification } from "../utils/notify.js";
import { createBooking, RegistrationError } from "../services/registration/RegistrationService";
import { childFareNgn, validateChildInfantPricingSetting } from "../services/registration/pricing";
import { lookupPassportRegistrationHistory } from "../services/registration/DuplicateDetectionService";
import { scheduleAvailability } from "../services/registration/scheduleAvailability";
import { packageFlightScope, availableFlight, unavailableDeparture } from "../services/registration/departure";
import { CONFIG_KEY, getRegistrationConfig, registrationConfigSchema, secretFields, encryptSetting, redactConfig } from "../services/registration/config";
import { OTA_WALLET_FUNDING_KEY } from "../services/ota/walletFunding";
import { assertRegistrationReady } from "../services/registration/readiness";
import { checkRegistrationConnections } from "../services/registration/ConnectionChecks";
import { allowChannelMessage } from "../services/channels/channelRateLimit";

import {
  profilesTable, staffPermissionsTable, bookingsTable, paymentsTable,
  packagesTable, packageDatesTable, agentsTable, supportTicketsTable, bankAccountsTable,
  siteSettingsTable, bookingFormFieldsTable, userActivityTable,
  bookingAmendmentRequestsTable, staffMessagesTable, chatChannelsTable,
  visaApplicationsTable, visaProvidersTable,
  staffSupportSpecialtiesTable, agentApplicationsTable,
  agentPackageDiscountsTable, agentWalletsTable, walletTransactionsTable,
  adminOtpRequestsTable, contactMessagesTable,
  notificationsTable, supportMessagesTable, loginSessionsTable, commissionsTable,
  commissionRecordsTable, aiRegistrationSubmissionsTable, walletApprovalsTable,
} from "@workspace/db";
import { analyticsPeriod } from "../services/analyticsPeriod";
import { eq, ilike, and, sql, or, desc, ne, gte, lte, inArray, isNull, isNotNull, lt, gt } from "drizzle-orm";
import { createHash } from "crypto";
import { randomUUID } from "crypto";
import multer from "multer";
import path from "path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { getFromR2, isR2Configured, uploadToR2 } from "../lib/r2";
import { canAttachTravelDocument, ownsPrivateDocument, documentType, privateDocumentKey, safeDocumentContentType, storedDocumentData } from "../lib/privateDocuments";
import { landingHeroSchema } from "../services/landingHero";
import { packagePaystackMode, packageSalesModeAllowed, retireExpiredPackageCheckouts } from "../services/payments/packagePaystack";
import { confirmPaidGroup, packageDependants } from "../services/payments/packageConfirmation";
import { hasStaffGrant } from "../lib/bookingAccess";
import { groundStaffRoster, groundPilgrim, groundDocument, groundUpdate, updateGroundCheck } from "../services/groundStaff";
import {
  getSpecialRequestAddons,
  normalizeSpecialRequestAddons,
  parseBookingSpecialRequestSnapshots,
  resolveSelectedSpecialRequests,
  SPECIAL_REQUEST_ADDONS_SETTING_KEY,
  specialRequestAddonIdsSchema,
  validateSpecialRequestAddonsInput,
} from "../services/specialRequests";
import { packageIncludesRoom, roomPreference as selectedRoom, roomUpgradePrice } from "../services/roomUpgradePricing";

const _upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 2 },
});

const router = Router();

class AdminOperationError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

type AdminTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function hasTableInTx(tableName: string, tx: AdminTx): Promise<boolean> {
  const res = await tx.execute(
    sql`SELECT to_regclass(${`public.${tableName}`}) IS NOT NULL AS ok`,
  );
  const rows =
    ((res as unknown as { rows?: { ok: boolean }[] })?.rows) ??
    (Array.isArray(res) ? (res as unknown as { ok: boolean }[]) : []);
  return Boolean(rows[0]?.ok);
}

async function revokeAgentWalletApprovalsInTx(tx: AdminTx, agentId: string): Promise<void> {
  if (!(await hasTableInTx("wallet_approvals", tx))) return;
  await tx
    .update(walletApprovalsTable)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(walletApprovalsTable.agentId, agentId),
        isNull(walletApprovalsTable.spentAt),
        isNull(walletApprovalsTable.revokedAt),
      ),
    );
}

async function assertAgentDeletableInTx(tx: AdminTx, agentId: string) {
  const [lockedAgent] = await tx
    .select()
    .from(agentsTable)
    .where(eq(agentsTable.id, agentId))
    .for("update");
  if (!lockedAgent) return null;

  const [wallet] = await tx
    .select()
    .from(agentWalletsTable)
    .where(eq(agentWalletsTable.agentId, agentId))
    .for("update");
  if (wallet && Math.round(Number(wallet.balance) * 100) !== 0) {
    throw new AdminOperationError(
      "Cannot delete agent with a non-zero wallet balance. Settle the wallet balance or suspend the agent instead.",
      409,
    );
  }

  const [txCountRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(walletTransactionsTable)
    .where(eq(walletTransactionsTable.agentId, agentId));
  if ((txCountRow?.count ?? 0) > 0) {
    throw new AdminOperationError(
      "Cannot delete agent with existing wallet transaction history. Suspend the agent instead.",
      409,
    );
  }

  const [bookingCountRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(bookingsTable)
    .where(eq(bookingsTable.agentId, agentId));
  if ((bookingCountRow?.count ?? 0) > 0) {
    throw new AdminOperationError(
      `Cannot delete agent with existing booking (${bookingCountRow.count}) history. Suspend the agent instead.`,
      409,
    );
  }

  const [commCountRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(commissionsTable)
    .where(eq(commissionsTable.agentId, agentId));
  if ((commCountRow?.count ?? 0) > 0) {
    throw new AdminOperationError(
      `Cannot delete agent with existing commission (${commCountRow.count}) history. Suspend the agent instead.`,
      409,
    );
  }

  if (await hasTableInTx("commission_records", tx)) {
    const [commRecordCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(commissionRecordsTable)
      .where(eq(commissionRecordsTable.agentId, agentId));
    if ((commRecordCountRow?.count ?? 0) > 0) {
      throw new AdminOperationError(
        `Cannot delete agent with existing commission (${commRecordCountRow.count}) history. Suspend the agent instead.`,
        409,
      );
    }
  }

  return lockedAgent;
}

async function validatePaymentProofUrl(
  paymentProofUrl: unknown,
  actorId: string,
): Promise<{ ok: true; value: string | undefined } | { ok: false; error: string }> {
  if (paymentProofUrl === undefined || paymentProofUrl === null || paymentProofUrl === "") {
    return { ok: true, value: undefined };
  }
  if (typeof paymentProofUrl !== "string") {
    return { ok: false, error: "Invalid payment proof URL." };
  }
  const trimmed = paymentProofUrl.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (trimmed.startsWith("data:")) {
    if (trimmed.length > 300_000) {
      return { ok: false, error: "Payment proof file is too large. Please upload via the file uploader." };
    }
    if (!storedDocumentData(trimmed)) {
      return { ok: false, error: "Invalid payment proof file. Upload a valid PDF or image receipt." };
    }
    return { ok: true, value: trimmed };
  }
  if (!(await ownsPrivateDocument(trimmed, "receipts", actorId))) {
    return { ok: false, error: "Upload the payment proof using your own private file upload." };
  }
  return { ok: true, value: trimmed };
}

// ── Admin guard — applied to every route in this file ────────────────────────

async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.clerkUserId, clerkUserId),
  });
  if (!profile) return res.status(404).json({ error: "Profile not found" });
  if (profile.accountStatus !== "active" || !["admin", "super_admin", "staff"].includes(profile.role)) {
    return res.status(403).json({ error: "Admin access required" });
  }
  (req as any).adminProfile = profile;
  return next();
}
function requireAccountAdmin(req: Request, res: Response, next: NextFunction) {
  const actor = (req as any).adminProfile;
  if (!actor || !["admin", "super_admin"].includes(actor.role)) return res.status(403).json({ error: "Only administrators can manage roles and permissions" });
  if (req.body?.role === "super_admin" && actor.role !== "super_admin") return res.status(403).json({ error: "Only super admins can grant super_admin" });
  return next();
}

router.use(requireAdmin as any);

function requireStaffGrant(...permissions: string[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const profile = (req as any).adminProfile;
    if (!profile || !await hasStaffGrant(profile, ...permissions))
      return res.status(403).json({ error: "Staff permission required" });
    return next();
  };
}
router.use("/admin/pilgrims", requireStaffGrant("pilgrims", "id_tags", "agents"));
router.use("/admin/bookings", requireStaffGrant("bookings", "pilgrims"));
router.use("/admin/book-pilgrim", requireStaffGrant("register_pilgrim"));
router.use("/admin/agents", requireStaffGrant("agents"));
router.use("/admin/agents-activity", requireStaffGrant("agents"));
router.use("/admin/agent-applications", requireStaffGrant("agents"));
router.use("/admin/agents-list", requireStaffGrant("register_pilgrim", "agents", "bookings", "pilgrims", "payments", "commission_view", "commission_payments", "commission_approve", "ai_registrations"));
router.use("/admin/amendments", requireStaffGrant("amendments"));
router.use("/admin/booking-form-fields", requireStaffGrant("booking_form"));
router.use("/admin/activity", requireStaffGrant("activity_log"));
router.use("/admin/enquiries", requireStaffGrant("support_tickets"));
router.use("/admin/channels", requireStaffGrant("team_chat"));
router.use("/admin/chat", requireStaffGrant("team_chat"));
router.use("/admin/bank-accounts", requireStaffGrant("bank_accounts"));
// Mount returning-pilgrim passport history BEFORE /admin/passports so register_pilgrim staff can access it
router.get("/admin/passports/history", requireStaffGrant("passports", "register_pilgrim"), async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const passport = typeof req.query.passport === "string" ? req.query.passport.trim() : "";
  if (!passport || passport.length > 40) {
    return res.json({
      found: false,
      normalizedPassport: null,
      previousCount: 0,
      nextRegistrationNumber: 1,
      ordinalLabel: "1st Registration",
      latestRecord: null,
      history: [],
    });
  }
  const history = await lookupPassportRegistrationHistory(passport);
  return res.json(history);
});
router.use("/admin/passports", requireStaffGrant("passports"));
router.use("/admin/passports-stats", requireStaffGrant("passports"));
router.use("/admin/visa", requireStaffGrant("visa_management"));
router.use("/admin/visa-stats", requireStaffGrant("visa_management"));
router.use("/admin/visa-providers", requireStaffGrant("visa_management"));
router.use("/admin/upload", requireStaffGrant("visa_management", "bookings"));

router.use("/admin/ground-staff", requireStaffGrant("ground_staff"), (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});
router.get("/admin/ground-staff", async (_req, res) => {
  return res.json(await groundStaffRoster());
});

router.get("/admin/ground-staff/:id", async (req, res) => {
  const person = await groundPilgrim(req.params.id);
  if (!person) return res.status(404).json({ error: "Confirmed pilgrim not found" });
  return res.json(person);
});

router.put("/admin/ground-staff/:id/check", async (req, res) => {
  const input = groundUpdate.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: "Invalid ground check" });
  const status = await updateGroundCheck(req.params.id, (req as any).adminProfile.id, input.data);
  if (status === 404) return res.status(404).json({ error: "Confirmed pilgrim not found" });
  if (status === 409) return res.status(409).json({ error: "This record changed. Review the latest details before continuing." });
  if (status === 422) return res.status(422).json({ error: input.data.task === "arrival"
    ? "Review the room limit, sharing and upgrade payment with the booking team."
    : "Attach the correct document and confirm visa approval before completing the relevant check." });
  return res.json({ success: true });
});

router.get("/admin/ground-staff/:id/documents/:kind", async (req, res) => {
  const { kind, id } = req.params;
  if (kind !== "visa" && kind !== "ticket" && kind !== "portrait") return res.sendStatus(404);
  const file = await groundDocument(id, kind);
  if (!file) return res.status(404).send("No document attached.");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Content-Security-Policy", "sandbox; default-src 'none'");
  const folder = kind === "visa" ? "visa" : "tickets";
  const local = /^\/api\/uploads\/(visa|tickets)\/([\w-]+\.(?:pdf|jpe?g|png|webp))$/i.exec(file);
  if (local && local[1] === folder) {
    return res.sendFile(local[2], { root: path.resolve("uploads", folder), cacheControl: false });
  }
  const key = privateDocumentKey(file, kind === "portrait" ? "photos" : "documents");
  if (!key && kind === "portrait") return res.sendStatus(404);
  if (!key) {
    const legacy = storedDocumentData(file);
    if (!legacy) return res.status(409).send("Ask the booking team to upload this document again.");
    return res.type(legacy.contentType).send(legacy.bytes);
  }
  try {
    const object = await getFromR2(key);
    const type = safeDocumentContentType(object.contentType);
    if (!type || (kind === "portrait" && !type.startsWith("image/")) || !object.body || !object.contentLength || object.contentLength > 15 * 1024 * 1024) {
      (object.body as Readable | undefined)?.destroy();
      return res.status(404).send("Document unavailable.");
    }
    res.type(type);
    await pipeline(object.body as Readable, res);
  } catch {
    if (!res.headersSent && !res.destroyed) res.status(503).send("Could not open the document. Please try again.");
  }
});

// ── Users Management ──────────────────────────────────────────────────────────

router.get("/admin/users", requireStaffGrant("staff_management"), async (req, res) => {
  const { role, status, search, page: pageStr = "1", limit: limitStr = "50" } = req.query as Record<string, string>;
  const page = Math.max(1, parseInt(pageStr) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(limitStr) || 50));

  const VALID_ROLES = ["user", "agent", "staff", "admin", "super_admin", "moderator"];
  const VALID_ACCOUNT_STATUSES = ["active", "suspended", "blocked"];
  if (role && role !== "all" && !VALID_ROLES.includes(role)) {
    return res.status(400).json({ error: "Invalid role filter" });
  }
  if (status && status !== "all" && !VALID_ACCOUNT_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid status filter" });
  }
  const conditions: any[] = [];
  if (role && role !== "all") conditions.push(eq(profilesTable.role, role as any));
  if (status && status !== "all") conditions.push(eq(profilesTable.accountStatus, status));
  if (search && search.trim()) {
    const q = `%${search.trim().toLowerCase()}%`;
    conditions.push(
      or(
        ilike(profilesTable.fullName, q),
        ilike(profilesTable.email, q),
        ilike(profilesTable.phone, q),
      )
    );
  }

  const where = conditions.length ? and(...conditions) : undefined;
  const [countResult] = await db.select({ count: sql<number>`count(*)::int` }).from(profilesTable).where(where);
  const total = countResult?.count ?? 0;

  const users = await db.select().from(profilesTable)
    .where(where)
    .orderBy(desc(profilesTable.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);

  // Status counts (independent of pagination filters — always reflect the full dataset)
  const [activeCount, suspendedCount, blockedCount] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` }).from(profilesTable).where(eq(profilesTable.accountStatus, "active")),
    db.select({ count: sql<number>`count(*)::int` }).from(profilesTable).where(eq(profilesTable.accountStatus, "suspended")),
    db.select({ count: sql<number>`count(*)::int` }).from(profilesTable).where(eq(profilesTable.accountStatus, "blocked")),
  ]);

  return res.json({
    users, total, page, limit, totalPages: Math.ceil(total / limit),
    counts: {
      active: activeCount[0]?.count ?? 0,
      suspended: suspendedCount[0]?.count ?? 0,
      blocked: blockedCount[0]?.count ?? 0,
    },
  });
});

router.put("/admin/users/:id/status", requireAccountAdmin, async (req, res) => {
  const { accountStatus } = req.body as { accountStatus: string };
  const validStatuses = ["active", "suspended", "blocked"];
  if (!validStatuses.includes(accountStatus)) {
    return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` });
  }

  const user = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, String(req.params.id)) });
  if (!user) return res.status(404).json({ error: "User not found" });

  // Prevent suspending super_admins
  if (user.role === "super_admin" && accountStatus !== "active") {
    return res.status(403).json({ error: "Cannot suspend or block a super admin account." });
  }

  const [updated] = await db.update(profilesTable)
    .set({ accountStatus, updatedAt: new Date() })
    .where(eq(profilesTable.id, String(req.params.id)))
    .returning();

  // Activity log
  try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "user_status_changed", metadata: { actorName: _c.fullName, actorRole: _c.role, targetName: user.fullName || user.email, oldStatus: user.accountStatus, newStatus: accountStatus } }); } } catch (_) { /* non-blocking */ }

  return res.json({ ...updated, message: `User account status updated to "${accountStatus}".` });
});

// ── Delete User (Clerk + Neon atomic) ─────────────────────────────────────────

router.delete("/admin/users/:id", requireAccountAdmin as any, async (req, res) => {
  try {
    const { userId: callerClerkId } = getAuth(req);
    if (!callerClerkId) return res.status(401).json({ error: "Unauthorized" });
    const caller = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, callerClerkId) });
    if (!caller) return res.status(404).json({ error: "Caller profile not found" });

    const targetId = req.params.id;
    const target = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, targetId) });
    if (!target) return res.status(404).json({ error: "User not found" });

    // Guards
    if (target.id === caller.id) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }
    if (target.role === "super_admin" && caller.role !== "super_admin") {
      return res.status(403).json({ error: "Only a super admin can delete another super admin." });
    }

    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    const isWalkIn = target.clerkUserId.startsWith("walkin-");
    if (!isWalkIn && !clerkSecretKey) {
      return res.status(500).json({ error: "Clerk secret key not configured" });
    }

    // Step 1: Database cleanup in a transaction FIRST so FK/ledger constraints abort cleanly
    // BEFORE deleting the user's authentication account in Clerk.
    try {
      await db.transaction(async (tx) => {
        // Lock super_admin rows in deterministic order to prevent concurrent deletion of the last super admin
        const superAdmins = await tx
          .select({ id: profilesTable.id })
          .from(profilesTable)
          .where(eq(profilesTable.role, "super_admin"))
          .orderBy(profilesTable.id)
          .for("update");

        const [lockedTarget] = await tx
          .select()
          .from(profilesTable)
          .where(eq(profilesTable.id, targetId))
          .for("update");
        if (!lockedTarget) {
          throw new AdminOperationError("User not found", 404);
        }
        if (lockedTarget.role === "super_admin" && caller.role !== "super_admin") {
          throw new AdminOperationError("Only a super admin can delete another super admin.", 403);
        }
        if (lockedTarget.role === "super_admin" && superAdmins.length <= 1) {
          throw new AdminOperationError("Cannot delete the last super admin account.", 400);
        }

        // 1a: Check agent financial integrity BEFORE touching any records
        const agent = await tx.query.agentsTable.findFirst({ where: eq(agentsTable.userId, targetId) });
        if (agent) {
          await assertAgentDeletableInTx(tx, agent.id);
        }

        // 1b: Nullify nullable FK references pointing to this user
        await tx.update(bookingsTable).set({ registeredByStaffId: null }).where(eq(bookingsTable.registeredByStaffId, targetId));
        await tx.update(bookingsTable).set({ reviewedById: null }).where(eq(bookingsTable.reviewedById, targetId));
        await tx.update(paymentsTable).set({ verifiedBy: null }).where(eq(paymentsTable.verifiedBy, targetId));
        await tx.update(supportTicketsTable).set({ assignedTo: null }).where(eq(supportTicketsTable.assignedTo, targetId));
        await tx.update(staffPermissionsTable).set({ grantedBy: null }).where(eq(staffPermissionsTable.grantedBy, targetId));
        await tx.update(staffMessagesTable).set({ receiverId: null }).where(eq(staffMessagesTable.receiverId, targetId));
        await tx.update(bookingAmendmentRequestsTable).set({ reviewedBy: null }).where(eq(bookingAmendmentRequestsTable.reviewedBy, targetId));
        await tx.update(visaApplicationsTable).set({ processedBy: null }).where(eq(visaApplicationsTable.processedBy, targetId));
        await tx.update(aiRegistrationSubmissionsTable).set({ reviewedById: null }).where(eq(aiRegistrationSubmissionsTable.reviewedById, targetId));
        await tx.update(chatChannelsTable).set({ createdBy: null }).where(eq(chatChannelsTable.createdBy, targetId));
        await tx.update(siteSettingsTable).set({ updatedBy: null }).where(eq(siteSettingsTable.updatedBy, targetId));

        // 1c: Delete owned rows (no cascade configured)
        await tx.delete(notificationsTable).where(eq(notificationsTable.userId, targetId));
        await tx.delete(userActivityTable).where(eq(userActivityTable.userId, targetId));
        await tx.delete(staffPermissionsTable).where(eq(staffPermissionsTable.userId, targetId));
        await tx.delete(staffSupportSpecialtiesTable).where(eq(staffSupportSpecialtiesTable.userId, targetId));
        await tx.delete(staffMessagesTable).where(eq(staffMessagesTable.senderId, targetId));
        await tx.delete(adminOtpRequestsTable).where(eq(adminOtpRequestsTable.adminId, targetId));
        await tx.delete(loginSessionsTable).where(eq(loginSessionsTable.clerkUserId, lockedTarget.clerkUserId));

        // 1d: Support tickets — delete messages first, then tickets
        const userTickets = await tx.select({ id: supportTicketsTable.id }).from(supportTicketsTable).where(eq(supportTicketsTable.userId, targetId));
        if (userTickets.length > 0) {
          const ticketIds = userTickets.map(t => t.id);
          await tx.delete(supportMessagesTable).where(inArray(supportMessagesTable.ticketId, ticketIds));
          await tx.delete(supportTicketsTable).where(eq(supportTicketsTable.userId, targetId));
        }

        // 1e: Remove clean agent rows (verified zero balance & zero financial history above)
        if (agent) {
          await revokeAgentWalletApprovalsInTx(tx, agent.id);
          await tx.delete(adminOtpRequestsTable).where(eq(adminOtpRequestsTable.agentId, agent.id));
          await tx.delete(agentWalletsTable).where(eq(agentWalletsTable.agentId, agent.id));
          await tx.delete(agentPackageDiscountsTable).where(eq(agentPackageDiscountsTable.agentId, agent.id));
          await tx.delete(agentsTable).where(eq(agentsTable.id, agent.id));
        }

        // 1f: Nullify financial record references (preserve bookings + payments)
        await tx.update(bookingsTable).set({ userId: null }).where(eq(bookingsTable.userId, targetId));
        await tx.update(paymentsTable).set({ userId: null }).where(eq(paymentsTable.userId, targetId));

        // 1g: Delete amendment requests
        await tx.delete(bookingAmendmentRequestsTable).where(eq(bookingAmendmentRequestsTable.userId, targetId));

        // 1h: Finally delete the profile
        await tx.delete(profilesTable).where(eq(profilesTable.id, targetId));
      });
    } catch (dbErr: any) {
      if (dbErr instanceof AdminOperationError) {
        return res.status(dbErr.status).json({ error: dbErr.message });
      }
      const code = dbErr?.cause?.code ?? dbErr?.code;
      if (code === "23503") {
        return res.status(409).json({
          error: "Cannot delete this account because immutable financial, document, or audit records reference it. Suspend the account instead.",
        });
      }
      throw dbErr;
    }

    // Step 2: Delete from Clerk ONLY AFTER DB commit succeeds
    if (!isWalkIn && clerkSecretKey) {
      try {
        const clerkRes = await fetch(`https://api.clerk.com/v1/users/${target.clerkUserId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${clerkSecretKey}` },
        });
        if (!clerkRes.ok && clerkRes.status !== 404) {
          const errBody = await clerkRes.text().catch(() => "Unknown error");
          console.error("[user-delete] Clerk deletion warning (DB already deleted):", clerkRes.status, errBody);
        }
      } catch (clerkErr: any) {
        console.error("[user-delete] Clerk deletion error (DB already deleted):", clerkErr?.message);
      }
    }

    // Activity log (logged under caller since target is deleted)
    try { await db.insert(userActivityTable).values({ id: randomUUID(), userId: caller.id, eventType: "user_deleted", metadata: { actorName: caller.fullName, actorRole: caller.role, targetName: target.fullName || target.email, targetRole: target.role } }); } catch (_) { /* non-blocking */ }

    console.log(`[user-delete] Successfully deleted user ${targetId} (${target.email}) from Clerk and Neon`);
    return res.json({ success: true, deletedFrom: ["clerk", "neon"] });
  } catch (err: any) {
    console.error("[user-delete] Unexpected error:", err);
    return res.status(500).json({ error: err.message || "Failed to delete user" });
  }
});

// ── Change User Role ──────────────────────────────────────────────────────────

router.put("/admin/users/:id/role", requireAccountAdmin as any, async (req, res) => {
  try {
    const { userId: callerClerkId } = getAuth(req);
    if (!callerClerkId) return res.status(401).json({ error: "Unauthorized" });
    const caller = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, callerClerkId) });
    if (!caller) return res.status(404).json({ error: "Caller profile not found" });

    const { role, businessName, contactPerson, agentEmail, agentPhone } = req.body as {
      role: string;
      businessName?: string;
      contactPerson?: string;
      agentEmail?: string;
      agentPhone?: string;
    };

    const validRoles = ["user", "agent", "staff", "admin", "super_admin", "moderator"];
    if (!role || !validRoles.includes(role)) {
      return res.status(400).json({ error: `Invalid role. Must be one of: ${validRoles.join(", ")}` });
    }

    const targetId = req.params.id;
    const target = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, targetId) });
    if (!target) return res.status(404).json({ error: "User not found" });

    // Only super_admin can assign or change a super_admin's role
    if ((role === "super_admin" || target.role === "super_admin") && caller.role !== "super_admin") {
      return res.status(403).json({ error: "Only a super admin can assign or modify a super_admin role." });
    }

    // Update role + agent record atomically (with FOR UPDATE lock on super_admin rows)
    let updated!: typeof profilesTable.$inferSelect;
    let agentRecord: typeof agentsTable.$inferSelect | null = null;
    try {
      await db.transaction(async (tx) => {
        const superAdmins = await tx
          .select({ id: profilesTable.id })
          .from(profilesTable)
          .where(eq(profilesTable.role, "super_admin"))
          .orderBy(profilesTable.id)
          .for("update");

        const [lockedTarget] = await tx
          .select()
          .from(profilesTable)
          .where(eq(profilesTable.id, targetId))
          .for("update");
        if (!lockedTarget) {
          throw new AdminOperationError("User not found", 404);
        }
        if ((role === "super_admin" || lockedTarget.role === "super_admin") && caller.role !== "super_admin") {
          throw new AdminOperationError("Only a super admin can assign or modify a super_admin role.", 403);
        }
        if (lockedTarget.role === "super_admin" && role !== "super_admin" && superAdmins.length <= 1) {
          throw new AdminOperationError("Cannot demote the last super admin. Promote another user first.", 400);
        }

        const [u] = await tx.update(profilesTable)
          .set({ role: role as any, updatedAt: new Date() })
          .where(eq(profilesTable.id, targetId))
          .returning();
        updated = u;

        // Suspend active agency record and revoke open wallet approvals when demoting an agent
        if (lockedTarget.role === "agent" && role !== "agent") {
          const [agentRow] = await tx
            .select()
            .from(agentsTable)
            .where(eq(agentsTable.userId, targetId))
            .for("update");
          if (agentRow) {
            if (agentRow.status === "active") {
              await tx.update(agentsTable)
                .set({ status: "suspended", updatedAt: new Date() })
                .where(eq(agentsTable.id, agentRow.id));
            }
            await revokeAgentWalletApprovalsInTx(tx, agentRow.id);
          }
        }

        if (role === "agent") {
          const existingAgent = await tx.query.agentsTable.findFirst({ where: eq(agentsTable.userId, targetId) });
          if (!existingAgent) {
            if (!businessName?.trim()) {
              throw new AdminOperationError("businessName is required when promoting to agent.", 400);
            }
            const agentCode = `AGT-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
            const [newAgent] = await tx.insert(agentsTable).values({
              id: randomUUID(),
              userId: targetId,
              businessName: businessName.trim(),
              contactPerson: contactPerson || updated.fullName || "",
              email: agentEmail || updated.email,
              phone: agentPhone || updated.phone || "",
              agentCode,
              status: "active",
            }).returning();
            agentRecord = newAgent;

            await tx.insert(agentWalletsTable).values({
              id: randomUUID(),
              agentId: newAgent.id,
              balance: "0",
            }).onConflictDoNothing();
          } else if (existingAgent.status === "suspended") {
            const [reactivated] = await tx.update(agentsTable)
              .set({ status: "active", updatedAt: new Date() })
              .where(eq(agentsTable.id, existingAgent.id))
              .returning();
            agentRecord = reactivated ?? existingAgent;
            await tx.insert(agentWalletsTable).values({
              id: randomUUID(),
              agentId: existingAgent.id,
              balance: "0",
            }).onConflictDoNothing();
          } else {
            agentRecord = existingAgent;
          }
        }
      });
    } catch (txErr: any) {
      if (txErr instanceof AdminOperationError) {
        return res.status(txErr.status).json({ error: txErr.message });
      }
      throw txErr;
    }

    // Sync role to Clerk public_metadata
    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (clerkSecretKey && !target.clerkUserId.startsWith("walkin-")) {
      try {
        await fetch(`https://api.clerk.com/v1/users/${target.clerkUserId}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${clerkSecretKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ public_metadata: { role } }),
        });
      } catch (clerkErr: any) {
        console.error("[role-update] Failed to sync role to Clerk:", clerkErr.message);
      }
    }

    // Activity log
    try { await db.insert(userActivityTable).values({ id: randomUUID(), userId: caller.id, eventType: "role_changed", metadata: { actorName: caller.fullName, actorRole: caller.role, targetName: target.fullName || target.email, oldRole: target.role, newRole: role } }); } catch (_) { /* non-blocking */ }

    console.log(`[role-update] User ${targetId} (${target.email}) role changed: ${target.role} -> ${role}`);
    return res.json({
      ...updated,
      ...(agentRecord ? { agent: agentRecord } : {}),
      message: `Role updated to "${role}" successfully.`,
    });
  } catch (err: any) {
    console.error("[role-update] Unexpected error:", err);
    return res.status(500).json({ error: err.message || "Failed to update role" });
  }
});

// ── Pilgrims ──────────────────────────────────────────────────────────────────

const normalizedCarrier = sql<string>`regexp_replace(lower(trim(${packageDatesTable.airline})), '[^a-z0-9]', '', 'g')`;
const carrierKey=sql<string>`case
  when ${normalizedCarrier} in ('ms','egyptair','egyptairlines') then 'egyptair'
  when ${normalizedCarrier} in ('et','ethiopia','ethopia','ethiopian','ethopian','ethiopianair','ethiopianairlines','ethopianairlines') then 'ethiopian'
  when ${normalizedCarrier} in ('f3','adeal','flyadel','flyadeal') then 'flyadeal'
  when ${normalizedCarrier} in ('sv','saudia','saudiairlines','saudiarabianairlines','saudiaairlines') then 'saudia'
  else ${normalizedCarrier} end`;
router.get("/admin/pilgrims/filter-options", async (_req,res)=>{
  const packages=await db.select({id:packagesTable.id,name:packagesTable.name}).from(packagesTable).orderBy(desc(packagesTable.departureDate));
  const airlines=await db.select({id:carrierKey,name:sql<string>`min(trim(${packageDatesTable.airline}))`})
    .from(packageDatesTable).where(isNotNull(packageDatesTable.airline)).groupBy(carrierKey).orderBy(carrierKey);
  const labels=new Map([["egyptair","EgyptAir"],["ethiopian","Ethiopian Airlines"],["flyadeal","flyadeal"],["saudia","Saudia"]]);
  res.json({packages,airlines:airlines.filter(a=>a.id).map(a=>({id:a.id,name:labels.get(a.id)??a.name}))});
});

router.get("/admin/pilgrims", async (req, res) => {
  const {
    search, status, gender, packageType, packageId, agentId, registeredByStaffId,
    departureCity, departureDateFrom, departureDateTo,
    page: pageStr, limit: limitStr, exportAll,
  } = req.query as Record<string, string>;

  const isExport = exportAll === "true";
  const page     = Math.max(1, parseInt(pageStr  ?? "1")  || 1);
  const limit    = Math.max(1, parseInt(limitStr ?? "50") || 50);

  const conditions: any[] = [];
  if (search) {
    conditions.push(or(
      ilike(bookingsTable.fullName,      `%${search}%`),
      ilike(bookingsTable.passportNumber, `%${search}%`),
      ilike(bookingsTable.reference,     `%${search}%`),
      ilike(bookingsTable.phone,         `%${search}%`),
    ));
  }
  if (status     && status !== "all")      conditions.push(eq(bookingsTable.status,  status as any));
  if (gender     && gender !== "all")      conditions.push(eq(bookingsTable.gender,  gender as any));
  if (agentId    && agentId !== "all")     conditions.push(eq(bookingsTable.agentId, agentId));
  if (registeredByStaffId && registeredByStaffId !== "all") conditions.push(eq(bookingsTable.registeredByStaffId, registeredByStaffId));
  if (typeof req.query.airline==="string" && req.query.airline && req.query.airline!=="all")
    conditions.push(sql`${carrierKey}=${req.query.airline}`);
  if (packageType && packageType !== "all") conditions.push(eq(packagesTable.type,   packageType as any));
  if (packageId  && packageId  !== "all")  conditions.push(eq(bookingsTable.packageId, packageId));
  if (departureCity && departureCity !== "all") conditions.push(ilike(bookingsTable.departureCity, `%${departureCity}%`));
  const actualDeparture=sql`coalesce(to_char(${packageDatesTable.outbound},'YYYY-MM-DD'),${packagesTable.departureDate})`;
  if (departureDateFrom) conditions.push(gte(actualDeparture, departureDateFrom));
  if (departureDateTo) conditions.push(lte(actualDeparture, departureDateTo));

  const isArchivedFilter = req.query.isArchived === "true";
  conditions.push(eq(bookingsTable.isArchived, isArchivedFilter));

  const whereClause = conditions.length ? and(...conditions) : undefined;

  // Use aliased tables for agent and staff joins to avoid collision with profiles
  const agentProfile = db.$with("agent_profile").as(
    db.select({ id: profilesTable.id, fullName: profilesTable.fullName }).from(profilesTable)
  );

  // Fetch all matching rows (we need JS-side filtering for payment/visa)
  const bookings = await db.select({
    booking: bookingsTable,
    package: {
      id: packagesTable.id,
      name: packagesTable.name,
      type: packagesTable.type,
      category: packagesTable.category,
      price: packagesTable.price,
    },
    packageDate: {
      id: packageDatesTable.id,
      outbound: packageDatesTable.outbound,
      outboundRoute: packageDatesTable.outboundRoute,
      returnDate: packageDatesTable.returnDate,
      returnRoute: packageDatesTable.returnRoute,
      airline: packageDatesTable.airline,
      islamicDate: packageDatesTable.islamicDate,
      islamicReturnDate: packageDatesTable.islamicReturnDate,
    },
    user: {
      id: profilesTable.id,
      fullName: profilesTable.fullName,
      email: profilesTable.email,
      phone: profilesTable.phone,
      avatarUrl: profilesTable.avatarUrl,
    },
    agentBusinessName: agentsTable.businessName,
    commissionAmount: commissionsTable.amount,
  })
    .from(bookingsTable)
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .leftJoin(packageDatesTable, eq(bookingsTable.packageDateId, packageDatesTable.id))
    .leftJoin(profilesTable, eq(bookingsTable.userId, profilesTable.id))
    .leftJoin(agentsTable, eq(bookingsTable.agentId, agentsTable.id))
    .leftJoin(commissionsTable, eq(commissionsTable.bookingId, bookingsTable.id))
    .where(whereClause)
    .orderBy(desc(bookingsTable.createdAt));

  // Batch-fetch staff names for registeredByStaffId
  const staffIds = [...new Set(bookings.map(r => r.booking.registeredByStaffId).filter(Boolean))] as string[];
  const staffMap = new Map<string, string>();
  if (staffIds.length > 0) {
    const staffRows = await db.select({ id: profilesTable.id, fullName: profilesTable.fullName })
      .from(profilesTable)
      .where(inArray(profilesTable.id, staffIds));
    staffRows.forEach(r => staffMap.set(r.id, r.fullName || "Staff"));
  }

  // Batch-fetch initial payment info (method + status) for each booking
  const bookingIds = bookings.map(r => r.booking.id);
  const paymentMethodMap = new Map<string, { method: string; status: string }>();
  if (bookingIds.length > 0) {
    const paymentRows = await db.select({
      bookingId: paymentsTable.bookingId,
      method: paymentsTable.method,
      status: paymentsTable.status,
    })
      .from(paymentsTable)
      .where(and(inArray(paymentsTable.bookingId, bookingIds), eq(paymentsTable.isArchived, false)))
      .orderBy(paymentsTable.createdAt);
    // Keep the first (initial) payment per booking
    paymentRows.forEach(r => {
      if (r.bookingId && !paymentMethodMap.has(r.bookingId)) {
        paymentMethodMap.set(r.bookingId, { method: r.method || "unknown", status: r.status || "pending" });
      }
    });
  }

  const {
    paymentStatus: paymentFilter, visaStatus: visaFilter,
  } = req.query as Record<string, string>;

  let allPilgrims = bookings.map(row => ({
    ...row.booking,
    totalPrice: Number(row.booking.totalPrice),
    amountPaid: Number(row.booking.amountPaid),
    roomSurcharge: Number(row.booking.roomSurcharge ?? 0),
    specialRequestAddons: parseBookingSpecialRequestSnapshots(row.booking.specialRequestAddons),
    specialRequestTotal: Number(row.booking.specialRequestTotal ?? 0),
    package: row.package,
    packageDate: row.packageDate || null,
    user: row.user,
    agentBusinessName: row.agentBusinessName || null,
    commissionAmount: row.commissionAmount ? Number(row.commissionAmount) : null,
    packagePrice: row.package?.price ? Number(row.package.price) : null,
    paymentMethod: paymentMethodMap.get(row.booking.id)?.method || null,
    paymentVerified: paymentMethodMap.get(row.booking.id)?.status === "verified",
    registeredByStaffName: row.booking.registeredByStaffId ? (staffMap.get(row.booking.registeredByStaffId) || null) : null,
  }));

  if (paymentFilter && paymentFilter !== "all") {
    allPilgrims = allPilgrims.filter(p => {
      const ps = p.totalPrice > 0
        ? (p.amountPaid >= p.totalPrice ? "paid" : p.amountPaid > 0 ? "partial" : "unpaid")
        : "unpaid";
      return ps === paymentFilter;
    });
  }
  if (visaFilter && visaFilter !== "all") {
    allPilgrims = allPilgrims.filter(p =>
      visaFilter === "issued" ? !!(p as any).visaDeliveryMessage : !(p as any).visaDeliveryMessage,
    );
  }

  const total      = allPilgrims.length;
  const totalPages = Math.ceil(total / limit) || 1;

  if (isExport) {
    return res.json({ pilgrims: allPilgrims, total, page: 1, limit: total, totalPages: 1 });
  }

  const paginated = allPilgrims.slice((page - 1) * limit, page * limit);
  return res.json({ pilgrims: paginated, total, page, limit, totalPages });
});

// ── Update Booking (Pilgrim Edit) ─────────────────────────────────────────────

router.put("/admin/bookings/:id", async (req, res) => {
  try {
    const { userId: callerClerkId } = getAuth(req);
    if (!callerClerkId) return res.status(401).json({ error: "Unauthorized" });
    const caller = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, callerClerkId) });
    if (!caller) return res.status(404).json({ error: "Caller profile not found" });

    const bookingId = req.params.id;
    const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, bookingId) });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // Whitelist of editable fields
    const EDITABLE_FIELDS = [
      "civility", "firstName", "lastName", "fullName",
      "dateOfBirth", "gender", "nationality", "placeOfBirth",
      "ethnicGroup", "maritalStatus", "levelOfStudy", "occupation",
      "email", "phone", "country", "city", "address", "observation",
      "partner", "underCover", "fathersName", "mothersName",
      "mahramName", "mahramRelationship", "mahramPassport",
      "emergencyContactName", "emergencyContactPhone", "emergencyContactRelationship",
      "departureCity", "specialRequests", "packageDateId",
      "passportNumber", "passportIssueDate", "passportExpiry", "passportIssuingAuthority",
      "passportCopyUrl", "profilePhotoUrl", "visaNumber",
    ] as const;

    const updates: Record<string, any> = {};
    for (const field of EDITABLE_FIELDS) {
      if (field in req.body) {
        updates[field] = req.body[field] === "" ? null : req.body[field];
      }
    }

    const hasSpecialRequestUpdate = "specialRequestAddonIds" in req.body;
    let parsedAddonIds: string[] | undefined;
    if (hasSpecialRequestUpdate) {
      const parsedIds = specialRequestAddonIdsSchema.safeParse(req.body.specialRequestAddonIds ?? []);
      if (!parsedIds.success) {
        return res.status(400).json({ error: "Invalid specialRequestAddonIds selection" });
      }
      parsedAddonIds = parsedIds.data ?? [];
    }

    if (!(await Promise.all([
      updates.passportCopyUrl === booking.passportCopyUrl || ownsPrivateDocument(updates.passportCopyUrl, "passports", caller.id),
      updates.profilePhotoUrl === booking.profilePhotoUrl || ownsPrivateDocument(updates.profilePhotoUrl, "photos", caller.id),
    ])).every(Boolean)) return res.status(400).json({ error: "Upload the changed traveller document in this account." });

    if (Object.keys(updates).length === 0 && !hasSpecialRequestUpdate) {
      return res.status(400).json({ error: "No valid fields to update" });
    }

    const hasPackageDateChange =
      "packageDateId" in updates && updates.packageDateId !== booking.packageDateId;
    if (!hasPackageDateChange) delete updates.packageDateId;

    let updated: typeof bookingsTable.$inferSelect;
    if (hasSpecialRequestUpdate || hasPackageDateChange) {
      updated = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(bookingsTable)
          .where(eq(bookingsTable.id, bookingId)).for("update");
        if (!current) throw new PackageUpgradeError("Booking not found", 404);
        if (hasPackageDateChange && (current.packageId !== booking.packageId || current.packageDateId !== booking.packageDateId))
          throw new PackageUpgradeError("The booking changed. Refresh before assigning a flight.");
        const dependants = await tx
          .select()
          .from(bookingsTable)
          .where(and(packageDependants(current), eq(bookingsTable.isArchived, false)))
          .orderBy(bookingsTable.id)
          .for("update");
        const activeDependants = dependants.filter((d) => d.status !== "cancelled");
        const memberIds = [current.id, ...dependants.map((d) => d.id)];

        const [pkg] = await tx.select({ name: packagesTable.name, type: packagesTable.type, flightRequired: packagesTable.flightRequired }).from(packagesTable)
          .where(eq(packagesTable.id, current.packageId));
        if (!pkg) throw new PackageUpgradeError("Package not found", 404);

        if (hasPackageDateChange && pkg.flightRequired && !updates.packageDateId)
          throw new PackageUpgradeError("This package requires an assigned flight.");
        if (hasPackageDateChange && updates.packageDateId !== null) {
          const groupMembers = [current, ...activeDependants].filter(
            (m) => !m.isArchived && m.status !== "cancelled" && m.packageDateId !== updates.packageDateId,
          );
          const groupSeats = groupMembers.reduce((sum, m) => sum + m.pilgrimCount, 0);
          const flight = typeof updates.packageDateId === "string" &&
            await availableFlight(tx, current.packageId, pkg.type, updates.packageDateId, groupSeats);
          if (!flight) throw new PackageUpgradeError(unavailableDeparture, 409);
          updates.departureCity = flight.city ?? null;
        }

        if (hasSpecialRequestUpdate) {
          if (current.isArchived || !["pending", "confirmed"].includes(current.status)) {
            throw new PackageUpgradeError("Cannot modify special request add-ons on archived, cancelled, or completed bookings.", 409);
          }
          if (current.parentBookingId && Number(current.totalPrice) === 0) {
            throw new PackageUpgradeError("Edit special request add-ons on the primary booking for bundled dependants.", 409);
          }
          const catalog = await getSpecialRequestAddons(tx);
          // Keeping an upgrade while editing another service must preserve its agreed price.
          const previousAddons = parseBookingSpecialRequestSnapshots(current.specialRequestAddons);
          const retained = new Set(previousAddons.map(item => item.id));
          const additions = resolveSelectedSpecialRequests(catalog, parsedAddonIds?.filter(id => !retained.has(id)), pkg.name);
          const addons = [...previousAddons.filter(item => parsedAddonIds?.includes(item.id)), ...additions.addons];
          if (additions.addons.some(item => item.id === "two_person_room") && !packageIncludesRoom(pkg.type))
            throw new PackageUpgradeError("This package does not include a room.", 400);
          if (addons.length !== new Set(parsedAddonIds).size)
            throw new PackageUpgradeError("Review the available room and transport options.", 400);
          if (retained.has("two_person_room") !== addons.some(item => item.id === "two_person_room")) {
            updates.roomPreference = selectedRoom(addons.map(item => item.id));
          }
          const resolved = { addons, perPilgrimTotalKobo: addons.reduce((sum, item) => sum + Math.round(item.price * 100), 0) };
          const oldSpecialTotalKobo = Math.round(Number(current.specialRequestTotal ?? 0) * 100);
          const newSpecialTotalKobo = resolved.perPilgrimTotalKobo * current.pilgrimCount;
          const oldTotalKobo = Math.round(Number(current.totalPrice) * 100);
          const newTotalKobo = Math.max(0, oldTotalKobo - oldSpecialTotalKobo + newSpecialTotalKobo);
          const amountPaidKobo = Math.round(Number(current.amountPaid ?? 0) * 100);
          if (newTotalKobo < amountPaidKobo) {
            throw new PackageUpgradeError("Cannot reduce booking total below the amount already paid.", 409);
          }
          if (newTotalKobo !== oldTotalKobo) {
            if (!(await retireExpiredPackageCheckouts(tx, memberIds))) {
              throw new PackageUpgradeError(
                "This booking has an open or unresolved Paystack payment. Resolve it before changing the booking total.",
                409,
              );
            }
            if (await hasTableInTx("wallet_approvals", tx)) {
              await tx
                .update(walletApprovalsTable)
                .set({ revokedAt: new Date() })
                .where(
                  and(
                    inArray(walletApprovalsTable.bookingId, memberIds),
                    isNull(walletApprovalsTable.spentAt),
                    isNull(walletApprovalsTable.revokedAt),
                  ),
                );
            }
          }
          updates.specialRequestAddons = resolved.addons;
          updates.specialRequestTotal = (newSpecialTotalKobo / 100).toFixed(2);
          updates.totalPrice = (newTotalKobo / 100).toFixed(2);
          if (current.status === "confirmed" && newTotalKobo > amountPaidKobo) {
            updates.status = "pending";
          }
        }
        updates.updatedAt = new Date();
        const [saved] = await tx.update(bookingsTable)
          .set(updates as any)
          .where(eq(bookingsTable.id, bookingId))
          .returning();
        if (hasPackageDateChange && activeDependants.length > 0) {
          await tx
            .update(bookingsTable)
            .set({ packageDateId: updates.packageDateId, departureCity: updates.departureCity, updatedAt: updates.updatedAt })
            .where(inArray(bookingsTable.id, activeDependants.map((d) => d.id)));
        }
        if (updates.roomPreference) {
          await tx.update(bookingsTable).set({ roomPreference: updates.roomPreference, updatedAt: new Date() })
            .where(and(packageDependants(current), eq(bookingsTable.totalPrice, "0")));
        }
        if (updates.status === "pending") {
          await tx.update(bookingsTable).set({ status: "pending", updatedAt: new Date() })
            .where(and(packageDependants(current), eq(bookingsTable.totalPrice, "0"), eq(bookingsTable.status, "confirmed")));
        }
        return saved;
      });
    } else {
      updates.updatedAt = new Date();
      const [saved] = await db.update(bookingsTable)
        .set(updates as any)
        .where(eq(bookingsTable.id, bookingId))
        .returning();
      updated = saved;
    }

    // Activity log
    try {
      await db.insert(userActivityTable).values({
        id: randomUUID(),
        userId: caller.id,
        eventType: "booking_updated",
        bookingId,
        metadata: {
          actorName: caller.fullName,
          actorRole: caller.role,
          targetName: updated.fullName || booking.fullName,
          updatedFields: Object.keys(updates),
        },
      });
    } catch (_) { /* non-blocking */ }

    return res.json({
      success: true,
      booking: {
        ...updated,
        totalPrice: Number(updated.totalPrice),
        amountPaid: Number(updated.amountPaid),
        specialRequestAddons: parseBookingSpecialRequestSnapshots(updated.specialRequestAddons),
        specialRequestTotal: Number(updated.specialRequestTotal ?? 0),
      },
    });
  } catch (err: any) {
    if (err instanceof PackageUpgradeError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error("[booking-update] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to update booking" });
  }
});

// ── Package Upgrade / Switch ──────────────────────────────────────────────────

class PackageUpgradeError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

// Both booking and package management grants are required for bulk movement.
router.route("/admin/bookings/flight-allocation/:packageId")
  .all(requireStaffGrant("packages"))
  .get(async (req,res) => {
    res.set("Cache-Control", "private, no-store");
    try { return res.json(await previewAllocation(req.params.packageId)); }
    catch (e) {
      if(e instanceof FlightPlanError) return res.status(409).json({error:e.message});
      throw e;
    }
  })
  .post(async (req,res)=>{
    const data=allocationInput.safeParse(req.body);
    if (!data.success) return res.status(400).json({error:"Review up to 500 complete groups per batch."});
    try { return res.json(await allocateFlight(req.params.packageId,(req as any).adminProfile.id,data.data)); }
    catch(e) {
      if(e instanceof FlightPlanError) return res.status(409).json({error:e.message});
      throw e;
    }
  });

// Reserved passengers already count against package capacity. Only the
// flight's remaining seats matter when assigning their first schedule.
router.get("/admin/bookings/:id/available-flights", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, req.params.id) });
  if (!booking) return res.status(404).json({ error: "Booking not found" });
  if (booking.parentBookingId || booking.packageDateId || booking.isArchived || !["pending", "confirmed"].includes(booking.status))
    return res.status(409).json({ error: "Refresh the main booking to check its current flight." });
  const pkg = await db.query.packagesTable.findFirst({ where: eq(packagesTable.id, booking.packageId) });
  if (!pkg) return res.status(404).json({ error: "Package not found" });
  const dates = packageDatesTable;
  const flights = await db.select().from(dates).where(and(
    packageFlightScope(pkg), eq(dates.status, "open"),
    sql`${dates.outbound} >= (now() AT TIME ZONE 'Africa/Lagos')::date`,
    sql`${dates.returnDate} >= ${dates.outbound}`,
  )).orderBy(dates.outbound);
  const places = await scheduleAvailability(db, flights, "existing-booking");
  const [children] = await db.select({
    seats: sql<number>`coalesce(sum(${bookingsTable.pilgrimCount}), 0)`.mapWith(Number),
  }).from(bookingsTable).where(and(packageDependants(booking),
    eq(bookingsTable.isArchived, false), ne(bookingsTable.status, "cancelled")));
  const requiredSeats = booking.pilgrimCount + children.seats;
  return res.json({
    id: pkg.id, type: pkg.type, departureDate: pkg.departureDate, returnDate: pkg.returnDate,
    packageDates: flights.map(flight => {
      const result = places(pkg, flight);
      return "placesLeft" in result && Number(result.placesLeft) < requiredSeats ? { ...result, placesLeft: 0 } : result;
    }),
  });
});

router.post("/admin/bookings/:id/upgrade-package", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const caller = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.clerkUserId, clerkUserId),
  });
  if (!caller) return res.status(404).json({ error: "Caller profile not found" });

  const bookingId = req.params.id;
  const { newPackageId, newPackageDateId } = req.body;
  if (typeof newPackageId !== "string" || !newPackageId ||
      (newPackageDateId != null && typeof newPackageDateId !== "string"))
    return res.status(400).json({ error: "Choose a valid package and departure" });

  try {
    const result = await db.transaction(async (tx) => {
      // All booking and payment operations lock the primary booking first.
      const [booking] = await tx.select().from(bookingsTable)
        .where(eq(bookingsTable.id, bookingId)).for("update");
      if (!booking) throw new PackageUpgradeError("Booking not found", 404);
      if (booking.parentBookingId)
        throw new PackageUpgradeError("Change the package from the main booking.");
      if (booking.isArchived || !["pending", "confirmed"].includes(booking.status))
        throw new PackageUpgradeError("This booking cannot be moved to another package.");

      const children = await tx.select().from(bookingsTable)
        .where(packageDependants(booking)).orderBy(bookingsTable.id).for("update");
      const group = [booking, ...children];
      const changingPackage = booking.packageId !== newPackageId;
      const moving = group.some((traveller) => traveller.packageId !== newPackageId);
      if (req.body.assignFlightOnly === true && (moving || !newPackageDateId || group.some(t => t.packageDateId)))
        throw new PackageUpgradeError("The booking or flight changed. Refresh before assigning a flight.");
      if (moving && !await retireExpiredPackageCheckouts(tx, group.map(({ id }) => id)))
        throw new PackageUpgradeError("Resolve the open Paystack payment before changing packages.");
      const selectedDate = newPackageDateId === undefined
        ? changingPackage ? null : booking.packageDateId
        : newPackageDateId || null;
      const packageIds = [...new Set([...group.map((traveller) => traveller.packageId), newPackageId])];
      const packages = await tx.select().from(packagesTable).where(inArray(packagesTable.id, packageIds))
        .orderBy(packagesTable.id).for("update");
      const nextPackage = packages.find((pkg) => pkg.id === newPackageId);
      if (!nextPackage) throw new PackageUpgradeError("New package not found", 404);
      const oldPackage = packages.find((pkg) => pkg.id === booking.packageId);
      if (moving && (!nextPackage.isActive || nextPackage.status !== "active" ||
          (nextPackage.countdownEnabled && nextPackage.countdownExpiry && Date.parse(nextPackage.countdownExpiry) <= Date.now())))
        throw new PackageUpgradeError("The selected package is closed.");

      if (nextPackage.flightRequired && !selectedDate)
        throw new PackageUpgradeError("Select a confirmed flight for this package.");
      let flightCity: string | null | undefined;
      if (selectedDate && (moving || group.some(t => t.packageDateId !== selectedDate))) {
        const seats = group.filter(t => !t.isArchived && t.status !== "cancelled" && t.packageDateId !== selectedDate)
          .reduce((sum, t) => sum + t.pilgrimCount, 0);
        const flight = await availableFlight(tx, newPackageId, nextPackage.type, selectedDate, seats);
        if (!flight) throw new PackageUpgradeError(unavailableDeparture);
        flightCity = flight.city ?? null;
      }

      const seatDelta = new Map<string, number>();
      for (const traveller of group) {
        if (traveller.status === "cancelled" || traveller.packageId === newPackageId) continue;
        seatDelta.set(traveller.packageId, (seatDelta.get(traveller.packageId) ?? 0) - traveller.pilgrimCount);
        seatDelta.set(newPackageId, (seatDelta.get(newPackageId) ?? 0) + traveller.pilgrimCount);
      }
      const incomingSeats = seatDelta.get(newPackageId) ?? 0;
      if (incomingSeats > 0 && nextPackage.capacity > 0 && nextPackage.currentBookings + incomingSeats > nextPackage.capacity)
        throw new PackageUpgradeError("There is insufficient capacity for this booking group.");

      const oldPrice = Math.round(Number(booking.totalPrice) * 100);
      const amountPaid = Math.round(Number(booking.amountPaid) * 100);
      let nextPrice = oldPrice;
      const upgrades = parseBookingSpecialRequestSnapshots(booking.specialRequestAddons);
      const room = upgrades.find(item => item.id === "two_person_room");
      let specialRequestTotalKobo = Math.round(Number(booking.specialRequestTotal ?? 0) * 100);
      let commission = 0;
      let bundledDependantsPrice = 0;
      if (changingPackage) {
        const settings = await tx.query.siteSettingsTable.findFirst({
          where: eq(siteSettingsTable.key, "child_infant_pricing"),
        });
        const catalogChildPrice = (type: "child" | "infant") =>
          Math.round(childFareNgn(nextPackage.pricingOverrides, settings?.value, type) * 100);
        let unitPrice = Math.round((Number(nextPackage.price) + Number(booking.roomSurcharge ?? 0)) * 100);
        if (booking.pilgrimType === "child" || booking.pilgrimType === "infant")
          unitPrice = catalogChildPrice(booking.pilgrimType);

        if (booking.agentId) {
          const agent = await tx.query.agentsTable.findFirst({ where: eq(agentsTable.id, booking.agentId) });
          const discount = await tx.query.agentPackageDiscountsTable.findFirst({
            where: and(eq(agentPackageDiscountsTable.agentId, booking.agentId),
              eq(agentPackageDiscountsTable.packageId, newPackageId)),
          });
          if (discount) {
            const value = Number(discount.discountValue);
            unitPrice = Math.max(0, unitPrice - Math.round(discount.discountType === "percentage" ? unitPrice * value / 100 : value * 100));
          } else if (agent && Number(agent.commissionRate) > 0) {
            const rate = Number(agent.commissionRate);
            const error = commissionRateError(agent.commissionType, rate);
            if (error) throw new PackageUpgradeError(error, 400);
            const perTraveller = Math.round(agentCommission(unitPrice / 100, agent.commissionType, rate) * 100);
            unitPrice -= perTraveller;
            commission = perTraveller * booking.pilgrimCount;
          }
          // Use the same lock order as payouts before replacing pending commission rows.
          const lockedRecords = await tx
            .select({
              id: commissionRecordsTable.id,
              status: commissionRecordsTable.status,
              amountPaid: commissionRecordsTable.amountPaid,
              pendingVerificationAmount: commissionRecordsTable.pendingVerificationAmount,
            })
            .from(commissionRecordsTable)
            .where(
              and(
                eq(commissionRecordsTable.bookingId, bookingId),
                eq(commissionRecordsTable.bookingType, "online"),
                ne(commissionRecordsTable.status, "cancelled"),
              ),
            )
            .orderBy(commissionRecordsTable.id)
            .for("update");
          const hasPendingVerification = lockedRecords.some(
            (r) =>
              r.status === "pending_verification" ||
              Math.round(Number(r.pendingVerificationAmount ?? 0) * 100) > 0,
          );
          if (hasPendingVerification) {
            throw new PackageUpgradeError(
              "Resolve or cancel pending commission payout verification before changing packages.",
              409,
            );
          }

          const existingPaidComms = await tx
            .select({ id: commissionsTable.id, amount: commissionsTable.amount })
            .from(commissionsTable)
            .where(and(eq(commissionsTable.bookingId, bookingId), eq(commissionsTable.status, "paid")));

          const fundedRecordKobo = lockedRecords.reduce(
            (sum, r) =>
              sum +
              Math.round((Number(r.amountPaid ?? 0) + Number(r.pendingVerificationAmount ?? 0)) * 100),
            0,
          );
          const hasFundedOrPaid =
            existingPaidComms.length > 0 ||
            fundedRecordKobo > 0 ||
            lockedRecords.some((r) => r.status !== "unpaid");

          await tx.delete(commissionsTable).where(and(eq(commissionsTable.bookingId, bookingId), eq(commissionsTable.status, "pending")));
          if (hasFundedOrPaid) {
            // Never create a duplicate full-amount commission row when prior commission is already paid/funded.
            const alreadyCommittedKobo = Math.max(
              fundedRecordKobo,
              existingPaidComms.reduce((sum, c) => sum + Math.round(Number(c.amount ?? 0) * 100), 0),
            );
            const deltaKobo = commission - alreadyCommittedKobo;
            if (deltaKobo > 0 && existingPaidComms.length === 0) {
              // Keep funded commission_records row attached to its payout history without double-counting.
            }
          } else if (commission > 0) {
            await tx.insert(commissionsTable).values({
              id: randomUUID(), bookingId, agentId: booking.agentId,
              amount: (commission / 100).toFixed(2), status: "pending",
            });
          } else {
            // New package has 0 commission (e.g. direct agency discount): cancel any unpaid online record
            // so no ghost 'unpaid' row remains after deleting the pending commissions source row.
            await tx
              .update(commissionRecordsTable)
              .set({
                status: "cancelled",
                cancelledReason: "Package upgraded with zero commission",
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(commissionRecordsTable.bookingId, bookingId),
                  eq(commissionRecordsTable.bookingType, "online"),
                  eq(commissionRecordsTable.status, "unpaid"),
                  sql`${commissionRecordsTable.amountPaid}::numeric = 0`,
                  sql`${commissionRecordsTable.pendingVerificationAmount}::numeric = 0`,
                ),
              );
          }
        }

        // Older staff-created dependants can have their own balances. Move
        // those bookings with the group while keeping their separate ledgers.
        for (const child of children) {
          if (child.status === "cancelled" || Number(child.totalPrice) !== 0) continue;
          const childUnitPrice = child.pilgrimType === "child" || child.pilgrimType === "infant"
            ? catalogChildPrice(child.pilgrimType) : unitPrice;
          bundledDependantsPrice += childUnitPrice * child.pilgrimCount;
        }
        if (room) {
          if (!packageIncludesRoom(nextPackage.type))
            throw new PackageUpgradeError("Remove the room upgrade before switching to a package without accommodation.", 400);
          room.price = roomUpgradePrice(nextPackage.name);
          specialRequestTotalKobo = upgrades.reduce((sum, item) => sum + Math.round(item.price * 100), 0) * booking.pilgrimCount;
        }
        nextPrice = unitPrice * booking.pilgrimCount + specialRequestTotalKobo + bundledDependantsPrice;
        if (nextPrice < amountPaid) {
          throw new PackageUpgradeError(
            "Cannot downgrade to a package priced below the amount already paid.",
            409,
          );
        }
      }

      for (const [packageId, delta] of seatDelta) {
        await tx.update(packagesTable)
          .set({ currentBookings: sql`greatest(0, ${packagesTable.currentBookings} + ${delta})` })
          .where(eq(packagesTable.id, packageId));
      }
      const travel = { packageId: newPackageId, packageDateId: selectedDate, departureCity: flightCity, updatedAt: new Date() };
      const balanceDue = changingPackage && amountPaid < nextPrice;
      if (children.length)
        await tx.update(bookingsTable).set(travel).where(inArray(bookingsTable.id, children.map(({ id }) => id)));
      if (balanceDue) {
        await tx.update(bookingsTable).set({ status: "pending" })
          .where(and(
            packageDependants({ ...booking, packageId: newPackageId }),
            eq(bookingsTable.totalPrice, "0"),
            eq(bookingsTable.status, "confirmed"),
          ));
      }
      const [saved] = await tx.update(bookingsTable).set({
        ...travel,
        totalPrice: (nextPrice / 100).toFixed(2),
        ...(changingPackage ? {
          ...(room ? { specialRequestAddons: upgrades, specialRequestTotal: (specialRequestTotalKobo / 100).toFixed(2) } : {}),
          customData: { ...(booking.customData as Record<string, unknown> ?? {}),
            childrenExtra: bundledDependantsPrice / 100 },
        } : {}),
        ...(balanceDue ? { status: "pending" as const }
          : changingPackage && nextPrice > 0 ? { status: "confirmed" as const } : {}),
      }).where(eq(bookingsTable.id, bookingId)).returning();

      const priceDifference = (nextPrice - oldPrice) / 100;
      let payment: typeof paymentsTable.$inferSelect | undefined;
      if (changingPackage) {
        await tx.update(paymentsTable).set({ status: "rejected" }).where(and(
          eq(paymentsTable.bookingId, bookingId), eq(paymentsTable.status, "pending"),
          eq(paymentsTable.method, "cash"), ilike(paymentsTable.reference, "UPGRADE-%"),
        ));
        const extraBalance = Math.min(nextPrice - oldPrice, nextPrice - amountPaid);
        if (extraBalance > 0) {
          [payment] = await tx.insert(paymentsTable).values({
            id: randomUUID(), bookingId, userId: booking.userId,
            amount: (extraBalance / 100).toFixed(2), method: "cash", status: "pending",
            reference: "UPGRADE-" + randomUUID(),
            notes: `Package upgrade: ${oldPackage?.name || "Previous package"} → ${nextPackage.name}`,
          }).returning();
        }
        await confirmPaidGroup(tx, saved);
      }

      return { saved, payment, priceDifference, commission, oldPackage, nextPackage,
        changed: moving || selectedDate !== booking.packageDateId };
    });

    const { saved, payment, priceDifference, commission, oldPackage, nextPackage, changed } = result;
    if (changed && req.body.assignFlightOnly === true) {
      await db.insert(userActivityTable).values({
        id: randomUUID(), userId: caller.id, eventType: "flight_assigned", bookingId,
        metadata: { actorName: caller.fullName, actorRole: caller.role, packageId: newPackageId, packageDateId: newPackageDateId },
      }).catch(() => {});
    } else if (changed) {
      await db.insert(userActivityTable).values({
        id: randomUUID(), userId: caller.id, eventType: "package_changed", bookingId,
        metadata: { actorName: caller.fullName, actorRole: caller.role, targetName: saved.fullName,
          oldPackage: oldPackage?.name, newPackage: nextPackage.name, newPrice: Number(saved.totalPrice),
          priceDifference, newCommissionAmount: commission / 100, isAgentBooking: !!saved.agentId },
      }).catch(() => {});
      if (saved.userId) {
        const balance = Math.max(0, Number(saved.totalPrice) - Number(saved.amountPaid));
        const message = balance
          ? `Your package is now "${nextPackage.name}". The outstanding balance is ₦${balance.toLocaleString()}.`
          : `Your package is now "${nextPackage.name}".`;
        setImmediate(() => createNotification(saved.userId!, "Package Changed", message, "booking"));
      }
    }

    return res.json({ success: true, booking: {
      ...saved,
      totalPrice: Number(saved.totalPrice),
      amountPaid: Number(saved.amountPaid),
      specialRequestAddons: parseBookingSpecialRequestSnapshots(saved.specialRequestAddons),
      specialRequestTotal: Number(saved.specialRequestTotal ?? 0),
    }, payment: payment ? { ...payment, amount: Number(payment.amount) } : null, priceDifference });
  } catch (error) {
    if (error instanceof PackageUpgradeError)
      return res.status(error.status).json({ error: error.message });
    console.error("[package-upgrade] Error:", error);
    return res.status(500).json({ error: "Failed to change the booking package" });
  }
});


// ── Passports ─────────────────────────────────────────────────────────────────

router.get("/admin/passports/stats", async (req, res) => {
  const today       = new Date().toISOString().split("T")[0];
  const threeMonths = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

  const [row] = await db.select({
    total:    sql<number>`count(*)`,
    hasDocs:  sql<number>`count(*) filter (where ${bookingsTable.passportCopyUrl} is not null)`,
    critical: sql<number>`count(*) filter (where ${bookingsTable.passportExpiry} is not null and ${bookingsTable.passportExpiry} >= ${today} and ${bookingsTable.passportExpiry} <= ${threeMonths})`,
    expired:  sql<number>`count(*) filter (where ${bookingsTable.passportExpiry} is not null and ${bookingsTable.passportExpiry} < ${today})`,
  }).from(bookingsTable);

  const total   = Number(row.total);
  const hasDocs = Number(row.hasDocs);
  return res.json({ total, hasDocs, missing: total - hasDocs, critical: Number(row.critical), expired: Number(row.expired) });
});

router.get("/admin/passports/filters", async (_req, res) => {
  const [staff, agents] = await Promise.all([
    db.select({ id: profilesTable.id, fullName: profilesTable.fullName })
      .from(profilesTable).where(inArray(profilesTable.role, ["staff", "admin", "super_admin"]))
      .orderBy(profilesTable.fullName),
    db.select({ id: agentsTable.id,
      businessName: sql<string>`coalesce(nullif(${agentsTable.businessName}, ''), ${profilesTable.fullName}, 'Unnamed')`,
    }).from(agentsTable).leftJoin(profilesTable, eq(profilesTable.id, agentsTable.userId))
      .orderBy(agentsTable.businessName),
  ]);
  return res.json({ staff, agents });
});

router.get("/admin/passports", async (req, res) => {
  const {
    search, filterType, filterExpiry, filterDocs, filterSource,
    registeredByStaffId, agentId,
    page: pageStr, limit: limitStr,
  } = req.query as Record<string, string>;

  const page  = Math.max(1, parseInt(pageStr  ?? "1")  || 1);
  const limit = Math.min(100, Math.max(1, parseInt(limitStr ?? "24") || 24));
  const offset = (page - 1) * limit;

  const today       = new Date().toISOString().split("T")[0];
  const threeMonths = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

  const conditions: any[] = [];

  if (search) {
    conditions.push(or(
      ilike(bookingsTable.fullName,      `%${search}%`),
      ilike(bookingsTable.passportNumber, `%${search}%`),
      ilike(bookingsTable.reference,     `%${search}%`),
    ));
  }
  if (filterType && filterType !== "all")   conditions.push(eq(packagesTable.type, filterType as any));
  if (filterDocs === "with_doc")            conditions.push(isNotNull(bookingsTable.passportCopyUrl));
  else if (filterDocs === "without_doc")    conditions.push(isNull(bookingsTable.passportCopyUrl));
  if (filterSource === "agent")             conditions.push(isNotNull(bookingsTable.agentId));
  else if (filterSource === "direct")       conditions.push(isNull(bookingsTable.agentId));
  if (filterExpiry === "expired")           conditions.push(and(isNotNull(bookingsTable.passportExpiry), lt(bookingsTable.passportExpiry, today)));
  else if (filterExpiry === "critical")     conditions.push(and(isNotNull(bookingsTable.passportExpiry), gte(bookingsTable.passportExpiry, today), lte(bookingsTable.passportExpiry, threeMonths)));
  else if (filterExpiry === "ok")           conditions.push(and(isNotNull(bookingsTable.passportExpiry), gt(bookingsTable.passportExpiry, threeMonths)));

  // Staff and agent filters
  if (registeredByStaffId && registeredByStaffId !== "all")
    conditions.push(eq(bookingsTable.registeredByStaffId, registeredByStaffId));
  if (agentId && agentId !== "all")
    conditions.push(eq(bookingsTable.agentId, agentId));

  const whereClause = conditions.length ? and(...conditions) : undefined;

  const baseQuery = () => db
    .select({ count: sql<number>`count(*)` })
    .from(bookingsTable)
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .where(whereClause);

  const [countRow] = await baseQuery();
  const total      = Number(countRow.count);
  const totalPages = Math.ceil(total / limit) || 1;

  const rows = await db.select({
    id:             bookingsTable.id,
    reference:      bookingsTable.reference,
    fullName:       bookingsTable.fullName,
    firstName:      bookingsTable.firstName,
    lastName:       bookingsTable.lastName,
    passportNumber: bookingsTable.passportNumber,
    passportExpiry: bookingsTable.passportExpiry,
    passportStatus: bookingsTable.passportStatus,
    passportStatusNotes: bookingsTable.passportStatusNotes,
    passportStatusUpdatedAt: bookingsTable.passportStatusUpdatedAt,
    agentId:        bookingsTable.agentId,
    registeredByStaffId: bookingsTable.registeredByStaffId,
    status:         bookingsTable.status,
    createdAt:      bookingsTable.createdAt,
    hasPassportDoc:  sql<boolean>`(${bookingsTable.passportCopyUrl} is not null)`,
    hasProfilePhoto: sql<boolean>`(${bookingsTable.profilePhotoUrl} is not null)`,
    packageName: packagesTable.name,
    packageType: packagesTable.type,
  })
    .from(bookingsTable)
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .where(whereClause)
    .orderBy(desc(bookingsTable.createdAt))
    .limit(limit)
    .offset(offset);

  const passports = rows.map(r => ({
    ...r,
    package: r.packageName ? { name: r.packageName, type: r.packageType } : null,
  }));

  return res.json({ passports, total, page, limit, totalPages });
});

router.get("/admin/passports/:bookingId/file", async (req, res) => {
  const booking = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, req.params.bookingId),
    columns: { passportCopyUrl: true, reference: true },
  });
  if (!booking?.passportCopyUrl)
    return res.status(404).json({ error: "No passport document uploaded" });

  const stored = booking.passportCopyUrl;
  const aiMatch = stored.match(/^\/api\/admin\/ai-registrations\/([A-Za-z0-9-]+)\/passport-image$/);
  if (aiMatch) {
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, aiMatch[1]),
      columns: { passportImageR2Key: true, bookingId: true },
    });
    if (
      !submission?.passportImageR2Key ||
      submission.bookingId !== req.params.bookingId ||
      !submission.passportImageR2Key.startsWith("passports/ai/")
    ) {
      return res.status(404).json({ error: "Passport document is unavailable" });
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    const filename = "passport-" + (booking.reference || "document").replace(/[^a-zA-Z0-9_-]/g, "");
    try {
      const object = await getFromR2(submission.passportImageR2Key);
      const type = safeDocumentContentType(object.contentType);
      if (!object.body || !type || (object.contentLength && object.contentLength > 15 * 1024 * 1024)) {
        (object.body as Readable | undefined)?.destroy?.();
        return res.status(404).json({ error: "Passport document is unavailable" });
      }
      const ext =
        type === "image/png"
          ? ".png"
          : type === "image/webp"
            ? ".webp"
            : type === "application/pdf"
              ? ".pdf"
              : ".jpg";
      res.attachment(filename + ext).type(type);
      if (object.contentLength) res.setHeader("Content-Length", object.contentLength);
      const body = object.body as any;
      if (typeof body?.pipe === "function") {
        await pipeline(body as Readable, res);
      } else {
        res.send(Buffer.from(await body.transformToByteArray()));
      }
      return;
    } catch {
      if (!res.headersSent && !res.destroyed)
        return res.status(503).json({ error: "Passport document is temporarily unavailable" });
      return;
    }
  }

  const key = privateDocumentKey(stored, "passports");
  const legacy = key ? undefined : storedDocumentData(stored);
  if (!key && !legacy)
    return res.status(409).json({ error: "Upload this passport again to private document storage." });

  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
  const filename = "passport-" + (booking.reference || "document").replace(/[^a-zA-Z0-9_-]/g, "");
  try {
    if (legacy) {
      res.attachment(filename + "." + legacy.extension).type(legacy.contentType);
      return res.send(legacy.bytes);
    }
    const object = await getFromR2(key!);
    const type = safeDocumentContentType(object.contentType);
    if (!object.body || !type || !object.contentLength || object.contentLength > 15 * 1024 * 1024) {
      (object.body as Readable | undefined)?.destroy();
      return res.status(404).json({ error: "Passport document is unavailable" });
    }
    res.attachment(filename + path.extname(key!)).type(type);
    res.setHeader("Content-Length", object.contentLength);
    await pipeline(object.body as Readable, res);
    return;
  } catch {
    if (!res.headersSent && !res.destroyed)
      return res.status(503).json({ error: "Passport document is temporarily unavailable" });
    return;
  }
});

router.get("/admin/pilgrims/:id", requireStaffGrant("pilgrims"), async (req, res) => {
  const pilgrimId = String(req.params.id);
  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.id, pilgrimId),
  });
  if (!profile) return res.status(404).json({ error: "Pilgrim not found" });

  const bookings = await db.select({
    booking: bookingsTable,
    package: {
      id: packagesTable.id,
      name: packagesTable.name,
      type: packagesTable.type,
    },
    packageDate: {
      id: packageDatesTable.id,
      outbound: packageDatesTable.outbound,
      outboundRoute: packageDatesTable.outboundRoute,
      returnDate: packageDatesTable.returnDate,
      returnRoute: packageDatesTable.returnRoute,
      airline: packageDatesTable.airline,
      islamicDate: packageDatesTable.islamicDate,
      islamicReturnDate: packageDatesTable.islamicReturnDate,
    },
  })
    .from(bookingsTable)
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .leftJoin(packageDatesTable, eq(bookingsTable.packageDateId, packageDatesTable.id))
    .where(eq(bookingsTable.userId, pilgrimId));

  const payments = await db.query.paymentsTable.findMany({
    where: eq(paymentsTable.userId, pilgrimId),
  });

  return res.json({
    ...profile,
    bookings: bookings.map(r => ({
      ...r.booking,
      totalPrice: Number(r.booking.totalPrice),
      amountPaid: Number(r.booking.amountPaid),
      specialRequestAddons: parseBookingSpecialRequestSnapshots(r.booking.specialRequestAddons),
      specialRequestTotal: Number(r.booking.specialRequestTotal ?? 0),
      package: r.package,
      packageDate: r.packageDate || null,
    })),
    documents: [],
    payments: payments.map(p => ({ ...p, amount: Number(p.amount) })),
  });
});

// ── Package Stats (admin) ──────────────────────────────────────────────────────

const draftCooldown=new Map<string,number>();
router.post("/admin/packages/description",requireStaffGrant("packages"),async(req,res)=>{
  const {name,notes,inclusions,durationDays,compareId}=req.body??{};
  if (![name,notes,inclusions,durationDays,compareId].every(v=>typeof v==="string" && v.length<=4000)
      || !name.trim() || !(notes.trim()||inclusions.trim())) return res.status(400).json({error:"Enter a name and some package details."});
  const actor=(req as any).adminProfile.id;
  for(const [id,until] of draftCooldown) if(until<=Date.now()) draftCooldown.delete(id);
  if(draftCooldown.has(actor))return res.status(429).json({error:"Wait a few seconds before generating another draft."});
  draftCooldown.set(actor,Date.now()+15000);
  const row=compareId?await db.query.packagesTable.findFirst({where:eq(packagesTable.id,compareId)}):null;
  if(compareId&&!row)return res.status(404).json({error:"Choose another comparison package."});
  const comparison=row?{name:row.name,inclusions:Array.isArray(row.inclusions)?row.inclusions.map(String):[],description:row.description.slice(0,3000)}:null;
  const facts={name,notes,durationDays,inclusions:inclusions.split("\n").map((x:string)=>x.trim()).filter(Boolean)};
  const {packageDraft,draftInstructions}=await import("../services/registration/packageDraft");
  const {generateRaudahText}=await import("../services/registration/CompanyAssistantService");
  const raw=await generateRaudahText(JSON.stringify({facts,comparison}),draftInstructions).catch(()=>null);
  return res.json(packageDraft(facts,comparison,raw));
});

router.get("/admin/packages/:id/stats", requireStaffGrant("packages"), async (req, res) => {
  const packageId = String(req.params.id);
  const rows = await db.select({
    gender: bookingsTable.gender,
    passportNumber: bookingsTable.passportNumber,
    totalPrice: bookingsTable.totalPrice,
    amountPaid: bookingsTable.amountPaid,
  }).from(bookingsTable).where(eq(bookingsTable.packageId, packageId));

  const total = rows.length;
  const male      = rows.filter(b => b.gender?.toLowerCase() === "male").length;
  const female    = rows.filter(b => b.gender?.toLowerCase() === "female").length;
  const hasPassport = rows.filter(b => b.passportNumber && b.passportNumber.trim()).length;
  const noPassport  = total - hasPassport;
  const paid    = rows.filter(b => Number(b.amountPaid) >= Number(b.totalPrice) && Number(b.totalPrice) > 0).length;
  const partial = rows.filter(b => Number(b.amountPaid) > 0 && Number(b.amountPaid) < Number(b.totalPrice)).length;
  const unpaid  = rows.filter(b => Number(b.amountPaid) === 0).length;

  return res.json({ total, male, female, hasPassport, noPassport, paid, partial, unpaid });
});

router.get("/admin/packages/:id/pilgrims", requireStaffGrant("packages"), async (req, res) => {
  const packageId = req.params.id;
  if (typeof packageId !== "string") return res.status(400).json({ error: "Invalid package ID" });
  const { filter, page: pageStr, limit: limitStr, exportAll } = req.query as Record<string, string>;

  const isExport = exportAll === "true";
  const page     = Math.max(1, parseInt(pageStr  ?? "1")  || 1);
  const limit    = Math.max(1, parseInt(limitStr ?? "50") || 50);

  const conditions: ReturnType<typeof eq>[] = [eq(bookingsTable.packageId, packageId)];
  if (filter === "male")        conditions.push(eq(bookingsTable.gender, "male"));
  else if (filter === "female") conditions.push(eq(bookingsTable.gender, "female"));

  const actor=(req as any).adminProfile;
  const personal=await hasStaffGrant(actor,"pilgrims");
  const passports=personal && await hasStaffGrant(actor,"passports");
  const bookings = await db.select({
    id:bookingsTable.id, reference:bookingsTable.reference, status:bookingsTable.status,
      totalPrice:bookingsTable.totalPrice, amountPaid:bookingsTable.amountPaid,
      departureCity:bookingsTable.departureCity,
      hasPassport:sql<boolean>`coalesce(trim(${bookingsTable.passportNumber}),'') <> ''`,
      ...(personal ? {fullName:bookingsTable.fullName,gender:bookingsTable.gender,phone:bookingsTable.phone,
        email:bookingsTable.email,nationality:bookingsTable.nationality,roomPreference:bookingsTable.roomPreference,
        specialRequests:bookingsTable.specialRequests} : {}),
      ...(passports ? {passportNumber:bookingsTable.passportNumber,passportExpiry:bookingsTable.passportExpiry} : {}),
    flight: {airline:packageDatesTable.airline, outbound:packageDatesTable.outbound, route:packageDatesTable.outboundRoute},
    ...(personal ? {user:{fullName:profilesTable.fullName,email:profilesTable.email,phone:profilesTable.phone}} : {}),
  })
    .from(bookingsTable)
    .leftJoin(packageDatesTable,eq(bookingsTable.packageDateId,packageDatesTable.id))
    .leftJoin(profilesTable, eq(bookingsTable.userId, profilesTable.id))
    .where(and(...conditions))
    .orderBy(desc(bookingsTable.createdAt));

  const pilgrims = bookings.map(row => ({
    ...row,
    totalPrice: Number(row.totalPrice),
    amountPaid: Number(row.amountPaid),
  }));

  // JS-side filtering for passport / payment (avoids raw SQL casting)
  const filtered = (() => {
    if (filter === "passport")   return pilgrims.filter(p => p.hasPassport);
    if (filter === "nopassport") return pilgrims.filter(p => !p.hasPassport);
    if (filter === "paid")       return pilgrims.filter(p => p.totalPrice > 0 && p.amountPaid >= p.totalPrice);
    if (filter === "partial")    return pilgrims.filter(p => p.amountPaid > 0 && p.amountPaid < p.totalPrice);
    if (filter === "unpaid")     return pilgrims.filter(p => p.amountPaid === 0);
    return pilgrims;
  })();

  const total      = filtered.length;
  const totalPages = Math.ceil(total / limit) || 1;

  // exportAll=true → return every record (used by Excel/PDF export)
  if (isExport) {
    return res.json({ pilgrims: filtered, total, page: 1, limit: total, totalPages: 1 });
  }

  const paginated = filtered.slice((page - 1) * limit, page * limit);
  return res.json({ pilgrims: paginated, total, page, limit, totalPages });
});

// ── Staff ─────────────────────────────────────────────────────────────────────

router.get("/admin/staff", requireStaffGrant("staff_management"), async (req, res) => {
  const staff = await db.query.profilesTable.findMany({
    where: or(
      eq(profilesTable.role, "staff"),
      eq(profilesTable.role, "admin"),
      eq(profilesTable.role, "super_admin"),
    ),
  });

  const staffWithData = await Promise.all(
    staff.map(async (s) => {
      const [perms, specs] = await Promise.all([
        db.query.staffPermissionsTable.findMany({ where: eq(staffPermissionsTable.userId, s.id) }),
        db.query.staffSupportSpecialtiesTable.findMany({ where: eq(staffSupportSpecialtiesTable.userId, s.id) }),
      ]);
      return {
        ...s,
        permissions: perms.map((p) => p.permission),
        specialties: specs.map((sp) => sp.category),
      };
    })
  );

  return res.json({ staff: staffWithData, total: staffWithData.length });
});

router.get("/admin/staff/my-permissions", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const [perms, specs] = await Promise.all([
    db.query.staffPermissionsTable.findMany({ where: eq(staffPermissionsTable.userId, profile.id) }),
    db.query.staffSupportSpecialtiesTable.findMany({ where: eq(staffSupportSpecialtiesTable.userId, profile.id) }),
  ]);

  return res.json({
    role: profile.role,
    permissions: perms.map((p) => p.permission),
    specialties: specs.map((sp) => sp.category),
  });
});

router.post("/admin/staff", requireAccountAdmin as any, async (req, res) => {
  try {
    const { fullName, email, role = "staff", password, permissions = [], specialties = [] } = req.body as {
      fullName: unknown; email: unknown; role: unknown; password: unknown;
      permissions?: unknown; specialties?: unknown;
    };

    const ALLOWED_STAFF_ROLES = ["staff", "admin", "super_admin", "moderator"];
    if (typeof fullName !== "string" || !fullName.trim() || typeof email !== "string" || !email.trim() || typeof password !== "string" || !password) {
      return res.status(400).json({ error: "fullName, email and password are required" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ error: "A valid email address is required" });
    }
    if (typeof role !== "string" || !ALLOWED_STAFF_ROLES.includes(role)) {
      return res.status(400).json({ error: `Invalid staff role. Allowed: ${ALLOWED_STAFF_ROLES.join(", ")}` });
    }
    if (!Array.isArray(permissions) || permissions.some((p) => typeof p !== "string" || !p.trim())) {
      return res.status(400).json({ error: "permissions must be an array of non-empty strings" });
    }
    if (!Array.isArray(specialties) || specialties.some((s) => typeof s !== "string" || !s.trim())) {
      return res.status(400).json({ error: "specialties must be an array of non-empty strings" });
    }
    const cleanFullName = fullName.trim();
    const cleanEmail = email.trim();
    const cleanPermissions = [...new Set(permissions.map((p: string) => p.trim()))];
    const cleanSpecialties = [...new Set(specialties.map((s: string) => s.trim()))];

    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (!clerkSecretKey) return res.status(500).json({ error: "Clerk not configured" });

    let clerkRes: globalThis.Response;
    try {
      clerkRes = await fetch("https://api.clerk.com/v1/users", {
        method: "POST",
        headers: { Authorization: `Bearer ${clerkSecretKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          first_name: cleanFullName.split(" ")[0],
          last_name: cleanFullName.split(" ").slice(1).join(" ") || "",
          email_address: [cleanEmail],
          password,
          skip_password_checks: true,
        }),
      });
    } catch (fetchErr: any) {
      console.error("[staff-create] Clerk API network error:", fetchErr.message);
      return res.status(502).json({ error: `Could not reach Clerk API: ${fetchErr.message}` });
    }

    if (!clerkRes.ok) {
      const err = await clerkRes.json() as any;
      const msg = err?.errors?.[0]?.long_message || err?.errors?.[0]?.message || "Failed to create Clerk user";
      console.error("[staff-create] Clerk API error:", msg, JSON.stringify(err));
      return res.status(400).json({ error: msg });
    }

    const clerkUser = await clerkRes.json() as any;
    const clerkUserId: string = clerkUser.id;

    // Check if a profile already exists for this Clerk user (idempotent retry)
    const existingProfile = await db.query.profilesTable.findFirst({
      where: eq(profilesTable.clerkUserId, clerkUserId),
    });
    if (existingProfile) {
      return res.status(200).json({ ...existingProfile, permissions: [], specialties: [], message: "Account already exists" });
    }

    const profileId = randomUUID();
    const [profile] = await db.insert(profilesTable).values({
      id: profileId,
      clerkUserId,
      email: cleanEmail,
      fullName: cleanFullName,
      role: role as any,
    }).returning();

    if (cleanPermissions.length > 0) {
      await db.insert(staffPermissionsTable).values(
        cleanPermissions.map(p => ({ id: randomUUID(), userId: profileId, permission: p }))
      );
    }
    if (cleanSpecialties.length > 0) {
      await db.insert(staffSupportSpecialtiesTable).values(
        cleanSpecialties.map(cat => ({ id: randomUUID(), userId: profileId, category: cat }))
      );
    }

    // Send welcome email (non-blocking — account creation succeeds even if email fails)
    let emailWarning: string | undefined;
    try {
      await sendStaffWelcomeEmail({
        name: cleanFullName,
        email: cleanEmail,
        role,
        tempPassword: password,
      });
    } catch (emailErr: any) {
      console.error("[staff-create] Welcome email failed (account was created):", emailErr.message);
      emailWarning = "Account created but welcome email could not be sent.";
    }

    // Activity log
    try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "staff_created", metadata: { actorName: _c.fullName, actorRole: _c.role, targetName: cleanFullName, targetEmail: cleanEmail, assignedRole: role } }); } } catch (_) { /* non-blocking */ }

    return res.status(201).json({
      ...profile,
      permissions: cleanPermissions,
      specialties: cleanSpecialties,
      ...(emailWarning ? { warning: emailWarning } : {}),
    });
  } catch (err: any) {
    console.error("[staff-create] Unexpected error:", err);
    return res.status(500).json({ error: err.message || "Failed to create staff account" });
  }
});

router.delete("/admin/staff/:id", requireAccountAdmin as any, async (req, res) => {
  try {
    const { userId: callerClerkId } = getAuth(req);
    if (!callerClerkId) return res.status(401).json({ error: "Unauthorized" });
    const caller = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, callerClerkId) });
    if (!caller) return res.status(404).json({ error: "Caller profile not found" });

    const targetId = req.params.id;
    const target = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, targetId) });
    if (!target) return res.status(404).json({ error: "Staff not found" });

    // Guards
    if (target.id === caller.id) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }
    if (target.role === "super_admin") {
      return res.status(403).json({ error: "Cannot delete a super admin from the staff page." });
    }

    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    const isWalkIn = target.clerkUserId.startsWith("walkin-");
    if (!isWalkIn && !clerkSecretKey) {
      return res.status(500).json({ error: "Clerk secret key not configured" });
    }

    // Step 1: Database cleanup FIRST so FK violations never orphan or destroy a Clerk account
    try {
      await db.transaction(async (tx) => {
        const [lockedTarget] = await tx
          .select()
          .from(profilesTable)
          .where(eq(profilesTable.id, targetId))
          .for("update");
        if (!lockedTarget) {
          throw new AdminOperationError("Staff not found", 404);
        }
        if (lockedTarget.role === "super_admin") {
          throw new AdminOperationError("Cannot delete a super admin from the staff page.", 403);
        }

        const agent = await tx.query.agentsTable.findFirst({ where: eq(agentsTable.userId, targetId) });
        if (agent) {
          await assertAgentDeletableInTx(tx, agent.id);
        }

        await tx.update(bookingsTable).set({ registeredByStaffId: null }).where(eq(bookingsTable.registeredByStaffId, targetId));
        await tx.update(bookingsTable).set({ reviewedById: null }).where(eq(bookingsTable.reviewedById, targetId));
        await tx.update(paymentsTable).set({ verifiedBy: null }).where(eq(paymentsTable.verifiedBy, targetId));
        await tx.update(supportTicketsTable).set({ assignedTo: null }).where(eq(supportTicketsTable.assignedTo, targetId));
        await tx.update(staffPermissionsTable).set({ grantedBy: null }).where(eq(staffPermissionsTable.grantedBy, targetId));
        await tx.update(staffMessagesTable).set({ receiverId: null }).where(eq(staffMessagesTable.receiverId, targetId));
        await tx.update(bookingAmendmentRequestsTable).set({ reviewedBy: null }).where(eq(bookingAmendmentRequestsTable.reviewedBy, targetId));
        await tx.update(visaApplicationsTable).set({ processedBy: null }).where(eq(visaApplicationsTable.processedBy, targetId));
        await tx.update(aiRegistrationSubmissionsTable).set({ reviewedById: null }).where(eq(aiRegistrationSubmissionsTable.reviewedById, targetId));
        await tx.update(chatChannelsTable).set({ createdBy: null }).where(eq(chatChannelsTable.createdBy, targetId));
        await tx.update(siteSettingsTable).set({ updatedBy: null }).where(eq(siteSettingsTable.updatedBy, targetId));

        await tx.delete(notificationsTable).where(eq(notificationsTable.userId, targetId));
        await tx.delete(userActivityTable).where(eq(userActivityTable.userId, targetId));
        await tx.delete(staffPermissionsTable).where(eq(staffPermissionsTable.userId, targetId));
        await tx.delete(staffSupportSpecialtiesTable).where(eq(staffSupportSpecialtiesTable.userId, targetId));
        await tx.delete(staffMessagesTable).where(eq(staffMessagesTable.senderId, targetId));
        await tx.delete(adminOtpRequestsTable).where(eq(adminOtpRequestsTable.adminId, targetId));
        await tx.delete(loginSessionsTable).where(eq(loginSessionsTable.clerkUserId, lockedTarget.clerkUserId));

        const userTickets = await tx.select({ id: supportTicketsTable.id }).from(supportTicketsTable).where(eq(supportTicketsTable.userId, targetId));
        if (userTickets.length > 0) {
          const ticketIds = userTickets.map(t => t.id);
          await tx.delete(supportMessagesTable).where(inArray(supportMessagesTable.ticketId, ticketIds));
          await tx.delete(supportTicketsTable).where(eq(supportTicketsTable.userId, targetId));
        }

        if (agent) {
          await revokeAgentWalletApprovalsInTx(tx, agent.id);
          await tx.delete(adminOtpRequestsTable).where(eq(adminOtpRequestsTable.agentId, agent.id));
          await tx.delete(agentWalletsTable).where(eq(agentWalletsTable.agentId, agent.id));
          await tx.delete(agentPackageDiscountsTable).where(eq(agentPackageDiscountsTable.agentId, agent.id));
          await tx.delete(agentsTable).where(eq(agentsTable.id, agent.id));
        }

        await tx.update(bookingsTable).set({ userId: null }).where(eq(bookingsTable.userId, targetId));
        await tx.update(paymentsTable).set({ userId: null }).where(eq(paymentsTable.userId, targetId));
        await tx.delete(bookingAmendmentRequestsTable).where(eq(bookingAmendmentRequestsTable.userId, targetId));

        await tx.delete(profilesTable).where(eq(profilesTable.id, targetId));
      });
    } catch (dbErr: any) {
      if (dbErr instanceof AdminOperationError) {
        return res.status(dbErr.status).json({ error: dbErr.message });
      }
      const code = dbErr?.cause?.code ?? dbErr?.code;
      if (code === "23503") {
        return res.status(409).json({
          error: "Cannot delete this staff account because immutable financial, document, or audit records reference it. Suspend the account instead.",
        });
      }
      throw dbErr;
    }

    // Step 2: Delete from Clerk ONLY AFTER DB commit succeeds
    if (!isWalkIn && clerkSecretKey) {
      try {
        const clerkRes = await fetch(`https://api.clerk.com/v1/users/${target.clerkUserId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${clerkSecretKey}` },
        });
        if (!clerkRes.ok && clerkRes.status !== 404) {
          const errBody = await clerkRes.text().catch(() => "Unknown error");
          console.error("[staff-delete] Clerk deletion warning (DB already deleted):", clerkRes.status, errBody);
        }
      } catch (clerkErr: any) {
        console.error("[staff-delete] Clerk deletion error (DB already deleted):", clerkErr?.message);
      }
    }

    // Activity log
    try { await db.insert(userActivityTable).values({ id: randomUUID(), userId: caller.id, eventType: "staff_deleted", metadata: { actorName: caller.fullName, actorRole: caller.role, targetName: target.fullName || target.email, targetRole: target.role } }); } catch (_) { /* non-blocking */ }

    console.log(`[staff-delete] Successfully deleted staff ${targetId} (${target.email}) from Clerk and Neon`);
    return res.json({ success: true });
  } catch (err: any) {
    console.error("[staff-delete] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to delete staff member" });
  }
});

router.put("/admin/staff/:id/permissions", requireAccountAdmin as any, async (req, res) => {
  try {
    const { permissions } = req.body as { permissions: string[] };
    const userId = req.params.id;

    if (!Array.isArray(permissions) || permissions.some(p => typeof p !== "string" || !p.trim())) {
      return res.status(400).json({ error: "Invalid page permissions" });
    }
    // Serialize replacements per profile, including the first assignment with no existing grants.
    const found = await db.transaction(async tx => {
      const [target] = await tx.select({ id: profilesTable.id }).from(profilesTable)
        .where(eq(profilesTable.id, userId)).for("update");
      if (!target) return false;
      await tx.delete(staffPermissionsTable).where(eq(staffPermissionsTable.userId, userId));
      if (permissions.length) {
        await tx.insert(staffPermissionsTable).values(
          [...new Set(permissions)].map(permission => ({ id: randomUUID(), userId, permission }))
        );
      }
      return true;
    });
    if (!found) return res.status(404).json({ error: "Staff member not found" });

    // Activity log
    try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); const _t = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, userId) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "staff_permissions_updated", metadata: { actorName: _c.fullName, actorRole: _c.role, targetName: _t?.fullName || userId, permissions } }); } } catch (_) { /* non-blocking */ }

    return res.json({ success: true });
  } catch (err: any) {
    console.error("[staff-permissions] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to update permissions" });
  }
});

router.put("/admin/staff/:id/specialties", requireAccountAdmin as any, async (req, res) => {
  try {
    const { specialties } = req.body as { specialties?: unknown };
    const userId = req.params.id;
    if (specialties !== undefined && (!Array.isArray(specialties) || specialties.some((c) => typeof c !== "string" || !c.trim()))) {
      return res.status(400).json({ error: "specialties must be an array of non-empty strings" });
    }
    const cleanSpecialties = Array.isArray(specialties) ? [...new Set(specialties.map((c) => c.trim()))] : [];

    await db.transaction(async (tx) => {
      await tx.delete(staffSupportSpecialtiesTable).where(eq(staffSupportSpecialtiesTable.userId, userId));
      if (cleanSpecialties.length > 0) {
        await tx.insert(staffSupportSpecialtiesTable).values(
          cleanSpecialties.map(cat => ({ id: randomUUID(), userId, category: cat }))
        );
      }
    });

    return res.json({ success: true });
  } catch (err: any) {
    console.error("[staff-specialties] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to update specialties" });
  }
});

// SECURITY FIX #6: Validate role against allowed enum values.
// Only super_admin can assign or modify a super_admin role; protect last super_admin & suspend demoted agents.
router.put("/admin/staff/:id/role", requireAccountAdmin as any, async (req, res) => {
  try {
    const { role, businessName, contactPerson, agentEmail, agentPhone } = req.body as {
      role?: string;
      businessName?: string;
      contactPerson?: string;
      agentEmail?: string;
      agentPhone?: string;
    };
    const ALLOWED_ROLES = ["user", "staff", "moderator", "admin", "super_admin", "agent"];
    if (!role || !ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({ error: `Invalid role. Allowed: ${ALLOWED_ROLES.join(", ")}` });
    }

    const caller = (req as any).adminProfile as typeof profilesTable.$inferSelect;
    const targetId = String(req.params.id);

    let updated!: typeof profilesTable.$inferSelect;
    let agentRecord: typeof agentsTable.$inferSelect | null = null;
    try {
      await db.transaction(async (tx) => {
        const superAdmins = await tx
          .select({ id: profilesTable.id })
          .from(profilesTable)
          .where(eq(profilesTable.role, "super_admin"))
          .orderBy(profilesTable.id)
          .for("update");

        const [lockedTarget] = await tx
          .select()
          .from(profilesTable)
          .where(eq(profilesTable.id, targetId))
          .for("update");
        if (!lockedTarget) {
          throw new AdminOperationError("Staff not found", 404);
        }
        if ((role === "super_admin" || lockedTarget.role === "super_admin") && caller.role !== "super_admin") {
          throw new AdminOperationError("Only super admins can assign or modify a super_admin role", 403);
        }
        if (lockedTarget.role === "super_admin" && role !== "super_admin" && superAdmins.length <= 1) {
          throw new AdminOperationError("Cannot demote the last super admin. Promote another user first.", 400);
        }

        const [u] = await tx.update(profilesTable)
          .set({ role: role as any, updatedAt: new Date() })
          .where(eq(profilesTable.id, lockedTarget.id))
          .returning();
        updated = u;

        if (lockedTarget.role === "agent" && role !== "agent") {
          const [agentRow] = await tx
            .select()
            .from(agentsTable)
            .where(eq(agentsTable.userId, lockedTarget.id))
            .for("update");
          if (agentRow) {
            if (agentRow.status === "active") {
              await tx.update(agentsTable)
                .set({ status: "suspended", updatedAt: new Date() })
                .where(eq(agentsTable.id, agentRow.id));
            }
            await revokeAgentWalletApprovalsInTx(tx, agentRow.id);
          }
        }

        if (role === "agent") {
          const existingAgent = await tx.query.agentsTable.findFirst({
            where: eq(agentsTable.userId, lockedTarget.id),
          });
          if (!existingAgent) {
            const agentCode = `AGT-${randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
            const [newAgent] = await tx.insert(agentsTable).values({
              id: randomUUID(),
              userId: lockedTarget.id,
              businessName: businessName?.trim() || updated.fullName?.trim() || updated.email || "Agency",
              contactPerson: contactPerson || updated.fullName || "",
              email: agentEmail || updated.email,
              phone: agentPhone || updated.phone || "",
              agentCode,
              status: "active",
            }).returning();
            agentRecord = newAgent;

            await tx.insert(agentWalletsTable).values({
              id: randomUUID(),
              agentId: newAgent.id,
              balance: "0",
            }).onConflictDoNothing();
          } else if (existingAgent.status === "suspended") {
            const [reactivated] = await tx.update(agentsTable)
              .set({ status: "active", updatedAt: new Date() })
              .where(eq(agentsTable.id, existingAgent.id))
              .returning();
            agentRecord = reactivated ?? existingAgent;
            await tx.insert(agentWalletsTable).values({
              id: randomUUID(),
              agentId: existingAgent.id,
              balance: "0",
            }).onConflictDoNothing();
          } else {
            agentRecord = existingAgent;
          }
        }
      });
    } catch (txErr: any) {
      if (txErr instanceof AdminOperationError) {
        return res.status(txErr.status).json({ error: txErr.message });
      }
      throw txErr;
    }

    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (clerkSecretKey && !updated.clerkUserId.startsWith("walkin-")) {
      try {
        await fetch(`https://api.clerk.com/v1/users/${updated.clerkUserId}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${clerkSecretKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ public_metadata: { role } }),
        });
      } catch (clerkErr: any) {
        console.error("[staff-role] Failed to sync role to Clerk:", clerkErr?.message);
      }
    }
    return res.json({ ...updated, ...(agentRecord ? { agent: agentRecord } : {}) });
  } catch (err: any) {
    console.error("[staff-role] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to update role" });
  }
});

// ── Staff profile update (fullName / email) ──────────────────────────────────

router.put("/admin/staff/:id/profile", async (req, res) => {
  try {
    const { userId: callerClerkId } = getAuth(req);
    if (!callerClerkId) return res.status(401).json({ error: "Unauthorized" });
    const caller = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, callerClerkId) });
    if (!caller || !["admin", "super_admin"].includes(caller.role)) {
      return res.status(403).json({ error: "Admin access required" });
    }

    const target = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, req.params.id) });
    if (!target) return res.status(404).json({ error: "Staff member not found" });
    if (target.role === "super_admin" && caller.role !== "super_admin") {
      return res.status(403).json({ error: "Only super admins can modify a super admin profile" });
    }

    const { fullName, email } = req.body as { fullName?: string; email?: string };
    const updates: Record<string, any> = { updatedAt: new Date() };
    if (fullName?.trim()) updates.fullName = fullName.trim();
    if (email?.trim()) updates.email = email.trim();

    if (!updates.fullName && !updates.email) {
      return res.status(400).json({ error: "At least fullName or email is required" });
    }

    const [updated] = await db.update(profilesTable)
      .set(updates)
      .where(eq(profilesTable.id, req.params.id))
      .returning();
    if (!updated) return res.status(404).json({ error: "Staff member not found" });

    // Sync name to Clerk if possible
    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (clerkSecretKey && !updated.clerkUserId.startsWith("walkin-")) {
      try {
        const body: Record<string, any> = {};
        if (updates.fullName) {
          const parts = updates.fullName.split(" ");
          body.first_name = parts[0];
          body.last_name = parts.slice(1).join(" ") || "";
        }
        if (Object.keys(body).length > 0) {
          await fetch(`https://api.clerk.com/v1/users/${updated.clerkUserId}`, {
            method: "PATCH",
            headers: { Authorization: `Bearer ${clerkSecretKey}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        }
      } catch (clerkErr: any) {
        console.error("[staff-profile] Clerk sync failed:", clerkErr.message);
      }
    }

    return res.json(updated);
  } catch (err: any) {
    console.error("[staff-profile] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to update profile" });
  }
});

// ── Analytics ─────────────────────────────────────────────────────────────────

router.get("/admin/analytics", requireStaffGrant("analytics"), async (req, res) => {
  const { period = "month", month, year } = req.query as Record<string, string>;
  const range = analyticsPeriod(period, month, year);
  if (!range) return res.status(400).json({ error: "Invalid reporting period" });
  const { start, end } = range;
  const { travellers, allPayments, allPackages } = await db.transaction(async tx => {
    const b = bookingsTable, p = paymentsTable;
    const travellers = await tx.select({
      packageId: b.packageId, parentBookingId: b.parentBookingId, status: b.status,
      totalPrice: b.totalPrice, pilgrimCount: b.pilgrimCount, createdAt: b.createdAt,
    }).from(b).where(and(eq(b.isArchived, false), gte(b.createdAt, start), lt(b.createdAt, end)));
    // Legacy and immediate wallet credits can lack a separate verification timestamp.
    const paidAt = sql`coalesce(${p.verifiedAt}, ${p.createdAt})`;
    const allPayments = await tx.select({
      status: p.status, amount: p.amount, method: p.method, verifiedAt: p.verifiedAt, createdAt: p.createdAt,
    }).from(p).innerJoin(b, eq(b.id, p.bookingId)).where(and(
      eq(b.isArchived, false), eq(p.isArchived, false),
      or(and(eq(p.status, "verified"), gte(paidAt, start.toISOString()), lt(paidAt, end.toISOString())),
        and(eq(p.status, "pending"), isNull(p.checkoutRetiredAt), or(isNull(p.checkoutExpiresAt), sql`${p.checkoutExpiresAt} > now()`), gte(p.createdAt, start), lt(p.createdAt, end))),
    ));
    const allPackages = await tx.select({ id: packagesTable.id, name: packagesTable.name,
      type: packagesTable.type, capacity: packagesTable.capacity }).from(packagesTable);
    return { travellers, allPayments, allPackages };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  // Included children occupy seats but share their parent's priced booking.
  const allBookings = travellers.filter(b => !b.parentBookingId || Number(b.totalPrice) > 0);
  const verified = allPayments.filter(p => p.status === "verified");
  const collected = (rows: typeof verified) => rows.reduce((n,p) => n + Math.round(Number(p.amount)*100), 0)/100;
  const expected = (rows: typeof allBookings) => rows.reduce((n,b) =>
    n + (["confirmed","completed"].includes(b.status) ? Math.round(Number(b.totalPrice)*100) : 0), 0)/100;
  const seats = (rows: typeof travellers) => rows.reduce((n,b) => n + (b.status === "cancelled" ? 0 : b.pilgrimCount), 0);
  const collectedRevenue = collected(verified);
  const expectedRevenue = expected(allBookings);
  const pendingRevenue = collected(allPayments.filter(p => p.status === "pending"));
  const revenueByPeriod = range.buckets.map(({ start, end, label }) => {
    const inside = (date: Date) => date >= start && date < end;
    const bookings = allBookings.filter(b => inside(b.createdAt));
    return { label, bookings: bookings.length, revenue: expected(bookings),
      collected: collected(verified.filter(p => inside(p.verifiedAt ?? p.createdAt))) };
  });

  const packageBreakdown = allPackages.map(pkg => {
    const rows = allBookings.filter(b => b.packageId === pkg.id);
    const count = seats(travellers.filter(b => b.packageId === pkg.id));
    return { name: pkg.name, type: pkg.type, bookings: rows.length, revenue: expected(rows),
      capacity: pkg.capacity, fillRate: pkg.capacity > 0 ? Math.round(count * 100 / pkg.capacity) : 0 };
  }).sort((a,b) => b.bookings - a.bookings);

  // Hajj vs Umrah
  const pkgTypeMap = Object.fromEntries(allPackages.map(p => [p.id, p.type]));
  const hajjBookings = allBookings.filter(b => pkgTypeMap[b.packageId] === "hajj").length;
  const umrahBookings = allBookings.filter(b => pkgTypeMap[b.packageId] === "umrah").length;
  const total = allBookings.length;

  // Payment method breakdown
  const methods = { paystack: "Online", bank_transfer: "Bank Transfer", cash: "Cash", ussd: "USSD", wallet: "Wallet" };
  const paymentMethodBreakdown = Object.entries(methods).map(([key, method]) => {
    const rows = verified.filter(p => p.method === key);
    return { method, count: rows.length, collected: collected(rows) };
  });

  const pendingCount = allBookings.filter(b => b.status === "pending").length;
  const confirmedCount = allBookings.filter(b => b.status === "confirmed").length;
  const cancelledCount = allBookings.filter(b => b.status === "cancelled").length;
  const completedCount = allBookings.filter(b => b.status === "completed").length;

  return res.json({
    period,
    totalRevenue: collectedRevenue,
    collectedRevenue,
    expectedRevenue,
    pendingRevenue,
    totalBookings: total,
    newPilgrims: seats(travellers),
    conversionRate: total > 0 ? Math.round(((confirmedCount + completedCount) / total) * 100) : 0,
    cancellationRate: total > 0 ? Math.round((cancelledCount / total) * 100) : 0,
    revenueByPeriod,
    packageBreakdown,
    bookingsByStatus: { pending: pendingCount, confirmed: confirmedCount, cancelled: cancelledCount, completed: completedCount },
    hajjVsUmrah: {
      hajj: hajjBookings,
      umrah: umrahBookings,
      hajjPercent: total > 0 ? Math.round((hajjBookings / total) * 100) : 0,
      umrahPercent: total > 0 ? Math.round((umrahBookings / total) * 100) : 0,
    },
    paymentMethodBreakdown,
  });
});

// ── Bank Accounts ─────────────────────────────────────────────────────────────

router.get("/admin/bank-accounts", async (_req, res) => {
  const accounts = await db.query.bankAccountsTable.findMany({
    orderBy: bankAccountsTable.createdAt,
  });
  return res.json({ accounts });
});

router.post("/admin/bank-accounts", async (req, res) => {
  const { bankName, accountName, accountNumber, sortCode, isActive = true } = req.body;
  const [account] = await db.insert(bankAccountsTable).values({
    id: randomUUID(),
    bankName,
    accountName,
    accountNumber,
    sortCode,
    isActive,
  }).returning();
  return res.status(201).json(account);
});

router.put("/admin/bank-accounts/:id", async (req, res) => {
  const { bankName, accountName, accountNumber, sortCode, isActive } = req.body;
  const updates: any = {};
  if (bankName !== undefined) updates.bankName = bankName;
  if (accountName !== undefined) updates.accountName = accountName;
  if (accountNumber !== undefined) updates.accountNumber = accountNumber;
  if (sortCode !== undefined) updates.sortCode = sortCode;
  if (isActive !== undefined) updates.isActive = isActive;

  const [account] = await db.update(bankAccountsTable)
    .set(updates)
    .where(eq(bankAccountsTable.id, req.params.id))
    .returning();
  if (!account) return res.status(404).json({ error: "Account not found" });
  return res.json(account);
});

router.delete("/admin/bank-accounts/:id", async (req, res) => {
  await db.delete(bankAccountsTable).where(eq(bankAccountsTable.id, req.params.id));
  return res.json({ success: true });
});

// ── Contact / Enquiries ────────────────────────────────────────────────────────

router.get("/admin/enquiries", async (req, res) => {
  const { status } = req.query as Record<string, string>;
  const conditions = status ? [eq(contactMessagesTable.status, status)] : [];
  const messages = await db.query.contactMessagesTable.findMany({
    where: conditions.length ? and(...conditions) : undefined,
    orderBy: [desc(contactMessagesTable.createdAt)],
  });
  return res.json({ messages });
});

router.put("/admin/enquiries/:id/status", async (req, res) => {
  const { status, notes } = req.body;
  const updates: any = { status };
  if (status === "read") updates.readAt = new Date();
  if (notes !== undefined) updates.notes = notes;
  const [updated] = await db.update(contactMessagesTable)
    .set(updates)
    .where(eq(contactMessagesTable.id, req.params.id))
    .returning();
  return res.json(updated);
});

router.delete("/admin/enquiries/:id", async (req, res) => {
  await db.delete(contactMessagesTable).where(eq(contactMessagesTable.id, req.params.id));
  return res.json({ success: true });
});

// ── Site Settings ─────────────────────────────────────────────────────────────

router.get("/admin/registration-settings", requireAccountAdmin, async (_req, res) => {
  return res.json(redactConfig(await getRegistrationConfig()));
});
router.put("/admin/registration-settings", requireAccountAdmin, async (req, res) => {
  const parsed = registrationConfigSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid registration settings", fields: parsed.error.issues.map(i => i.path.join(".")) });
  try {
    await registrationTransaction(async () => {
      const tx = registrationDb;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(746281011)`);
      const current = await getRegistrationConfig();
      const patch = Object.fromEntries(Object.entries(parsed.data).filter(([key]) => Object.hasOwn(req.body, key))) as typeof parsed.data;
      // Empty password inputs preserve the saved value. Replacement is explicit.
      for (const field of secretFields) if (!patch[field]) delete patch[field];
      const next = registrationConfigSchema.parse({ ...current, ...patch });
      if (current.r2AccountId && current.r2AccessKeyId && current.r2SecretAccessKey &&
          (next.r2AccountId !== current.r2AccountId || next.r2BucketName !== current.r2BucketName)) {
        throw new Error("Storage location is already configured. Moving existing passport files requires a deployment migration; only rotate access credentials here.");
      }
      await assertRegistrationReady(next);
      const stored = { ...next };
      for (const field of secretFields) if (stored[field]) stored[field] = encryptSetting(stored[field], field);
      await tx.insert(siteSettingsTable).values({ id: randomUUID(), key: CONFIG_KEY, value: stored })
        .onConflictDoUpdate({ target: siteSettingsTable.key, set: { value: stored, updatedAt: new Date() } });
      await tx.insert(userActivityTable).values({ id: randomUUID(), userId: (req as any).adminProfile.id,
        eventType: "settings_updated", metadata: { settingKey: CONFIG_KEY, changedFields: Object.keys(patch) } });
    });
    return res.json(redactConfig(await getRegistrationConfig()));
  } catch (err) {
    const message = err instanceof Error && /^(Storage location is already configured|Set SETTINGS_ENCRYPTION_KEY|AI registration requires|WhatsApp requires|Invalid AI registration)/.test(err.message)
      ? err.message : "Could not save settings. Check encryption key, storage and database migrations.";
    return res.status(400).json({ error: message });
  }
});
router.post("/admin/registration-settings/check", requireAccountAdmin, async (_req, res) => {
  try {
    await assertRegistrationReady({ ...await getRegistrationConfig(), enabled: true });
    return res.json({ ready: true, message: "Configuration and database checks passed. Next, test a real private chat and staff review." });
  } catch (err) {
    const message = err instanceof Error && /^(AI registration requires|WhatsApp requires|Invalid AI registration|Set SETTINGS_ENCRYPTION_KEY)/.test(err.message)
      ? err.message : "Check storage configuration, encryption key and registration migrations.";
    return res.status(400).json({ ready: false, error: message });
  }
});
router.post("/admin/registration-settings/test-connections", requireAccountAdmin, async (req, res) => {
  if (!allowChannelMessage("registration-connection-check", (req as any).adminProfile.id, 3)) return res.status(429).json({ error: "Wait a minute before testing again." });
  try { return res.json({ checks: await checkRegistrationConnections() }); }
  catch { return res.status(400).json({ error: "Could not read saved configuration. Check the encryption key and database." }); }
});

router.get("/admin/settings", requireStaffGrant("settings"), async (_req, res) => {
  res.set("Cache-Control", "no-store");
  const settings = await db.query.siteSettingsTable.findMany();
  const map: Record<string, any> = {};
  settings.forEach(s => { if (s.key !== "ota_config" && s.key !== OTA_WALLET_FUNDING_KEY) map[s.key] = s.value; });
  delete map[CONFIG_KEY];
  for (const key of ["whatsapp_verify_token", "telegram_webhook_secret"]) {
    if (map[key]) { map[`${key}_set`] = true; delete map[key]; }
  }
  if (map.paystack_secret_key) {
    const raw = String(map.paystack_secret_key);
    map.paystack_secret_key = raw.slice(0, 7) + "••••••••" + raw.slice(-4);
    map.paystack_secret_key_set = true;
  } else if (process.env.PAYSTACK_SECRET_KEY) {
    const raw = process.env.PAYSTACK_SECRET_KEY;
    map.paystack_secret_key = raw.slice(0, 7) + "••••••••" + raw.slice(-4);
    map.paystack_secret_key_set = true;
    map.paystack_secret_key_source = "env";
  }
  if (!map.paystack_public_key && process.env.PAYSTACK_PUBLIC_KEY) {
    map.paystack_public_key = process.env.PAYSTACK_PUBLIC_KEY;
    map.paystack_public_key_source = "env";
  }
  if (typeof map.paystack_public_key !== "string" || !/^pk_(test|live)_[A-Za-z0-9]+$/.test(map.paystack_public_key))
    delete map.paystack_public_key;
  if (map.gemini_api_key) {
    const raw = String(map.gemini_api_key);
    map.gemini_api_key = raw.slice(0, 6) + "••••••••" + raw.slice(-4);
    map.gemini_api_key_set = true;
  }
  if (map.resend_api_key) {
    const raw = String(map.resend_api_key);
    map.resend_api_key = raw.slice(0, 5) + "••••••••" + raw.slice(-4);
    map.resend_api_key_set = true;
  }
  if (map.smtp_pass) {
    map.smtp_pass = "••••••••••••";
    map.smtp_pass_set = true;
  }
  if (map.mistral_api_key) {
    const raw = String(map.mistral_api_key);
    map.mistral_api_key = raw.slice(0, 5) + "••••••••" + raw.slice(-4);
    map.mistral_api_key_set = true;
  }
  // AI registration channel keys are never returned in full. Env-sourced values
  // are reported as set/not-set only, since they may be actual tokens.
  if (map.whatsapp_access_token || map.whatsapp_app_secret || map.whatsapp_phone_number_id) {
    delete map.whatsapp_access_token;
    delete map.whatsapp_app_secret;
    map.whatsapp_configured = Boolean(map.whatsapp_phone_number_id);
  }
  if (map.telegram_bot_token) {
    delete map.telegram_bot_token;
    map.telegram_bot_token_set = true;
  }
  if (process.env.WHATSAPP_ACCESS_TOKEN) {
    map.whatsapp_configured = true;
    map.whatsapp_source = "env";
  }
  if (process.env.TELEGRAM_BOT_TOKEN) {
    map.telegram_bot_token_set = true;
    map.telegram_bot_token_source = "env";
  }
  map[SPECIAL_REQUEST_ADDONS_SETTING_KEY] = normalizeSpecialRequestAddons(
    map[SPECIAL_REQUEST_ADDONS_SETTING_KEY],
  );
  return res.json({ settings: map });
});

router.post("/admin/email/test", requireAccountAdmin as any, async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
  if (!profile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = ["admin", "super_admin", "staff"].includes(profile.role);
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { to } = req.body as { to?: string };
  if (!to) return res.status(400).json({ error: "to (email address) is required" });

  try {
    await sendEmail({
      to,
      subject: "Test Email - Raudah Travels",
      html: `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:32px;background:#F0F2FF;">
        <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;border:1px solid #E2E8F0;">
          <div style="background:linear-gradient(135deg,#1C1F66,#2D3199);border-radius:12px;padding:20px;text-align:center;margin-bottom:24px;">
            <p style="margin:0;color:#fff;font-size:18px;font-weight:800;">Raudah Travels &amp; Tours</p>
          </div>
          <h2 style="color:#0F172A;margin:0 0 12px;">Email Configuration Test</h2>
          <p style="color:#64748B;font-size:14px;line-height:1.6;margin:0 0 16px;">
            This is a test email sent from your Admin Settings to verify your email configuration is working correctly.
          </p>
          <div style="background:#DCFCE7;border-radius:8px;padding:12px 16px;margin-bottom:16px;">
            <p style="margin:0;color:#16A34A;font-size:13px;font-weight:600;">&#10003; Your email settings are working!</p>
          </div>
          <p style="color:#94A3B8;font-size:12px;margin:0;">Sent from: Admin &gt; Settings &gt; Email &gt; Send Test Email</p>
        </div>
      </body></html>`,
      text: "This is a test email from Raudah Travels. Your email configuration is working correctly.",
      throwOnError: true,
    });
    return res.json({ success: true, message: `Test email sent to ${to}` });
  } catch (err: any) {
    const msg = err?.message || "Unknown error";
    return res.status(500).json({ success: false, error: `Email failed: ${msg}` });
  }
});

router.put("/admin/settings/:key", requireAccountAdmin, async (req, res) => {
  const key = String(req.params.key);
  if (key === "room_surcharges") return res.status(400).json({ error: "Room upgrade prices are fixed by package." });
  if (key === "ota_config") return res.status(403).json({ error: "Use the super-admin OTA console to manage travel settings" });
  if (key === OTA_WALLET_FUNDING_KEY) return res.status(403).json({ error: "Wallet funding destinations are managed separately" });
  if (key === CONFIG_KEY || /^(whatsapp_|telegram_)/.test(key)) return res.status(400).json({ error: "Use WhatsApp & Telegram Desk settings to manage channel credentials securely" });
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) || !Object.hasOwn(req.body, "value")) return res.status(400).json({ error: "A setting value is required" });
  const { value } = req.body;
  const paymentSetting = ["paystack_public_key", "paystack_secret_key", "paystack_enabled"].includes(key);
  if (paymentSetting && (req as any).adminProfile.role !== "super_admin")
    return res.status(403).json({ error: "Only super admins can change payment settings" });
  if (key === "paystack_public_key" && (typeof value !== "string" || (value !== "" && !/^pk_(test|live)_[A-Za-z0-9]+$/.test(value))))
    return res.status(400).json({ error: "Enter a Paystack publishable key" });
  if (key === "paystack_secret_key" && (typeof value !== "string" ||
      (value !== "" && (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(value) || !packageSalesModeAllowed(packagePaystackMode(value)))))) {
    return res.status(400).json({ error: "Enter a Paystack secret key for the configured package payment mode" });
  }
  if (key === "paystack_enabled" && typeof value !== "boolean")
    return res.status(400).json({ error: "Choose true or false for package online payments" });
  if (key === "landing_hero" && !landingHeroSchema.safeParse(value).success) {
    return res.status(400).json({ error: "Choose true or false for both slideshowEnabled and aircraftEnabled" });
  }
  let storedValue = value;
  if (key === SPECIAL_REQUEST_ADDONS_SETTING_KEY) {
    const validated = validateSpecialRequestAddonsInput(value);
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }
    storedValue = validated.addons;
  }
  if (key === "child_infant_pricing") {
    const validated = validateChildInfantPricingSetting(value);
    if (!validated.ok) {
      return res.status(400).json({ error: validated.error });
    }
    storedValue = validated.value;
  }
  // Upsert atomically: two administrators saving a new setting must not race
  // through a read-then-insert and fail with a unique-key violation.
  const [result] = await db.insert(siteSettingsTable).values({ id: randomUUID(), key, value: storedValue })
    .onConflictDoUpdate({ target: siteSettingsTable.key, set: { value: storedValue, updatedAt: new Date() } }).returning();

  // Activity log
  try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "settings_updated", metadata: { actorName: _c.fullName, actorRole: _c.role, settingKey: key } }); } } catch (_) { /* non-blocking */ }

  return res.status(200).json(key === "paystack_secret_key" ? { ...result, value: undefined, configured: !!value } : result);
});

// ── Booking Form Fields ───────────────────────────────────────────────────────

router.get("/admin/booking-form-fields", async (req, res) => {
  const { appliesTo } = req.query as Record<string, string>;
  const conditions: any[] = [];
  if (appliesTo) conditions.push(eq(bookingFormFieldsTable.appliesTo, appliesTo));

  const fields = await db.query.bookingFormFieldsTable.findMany({
    where: conditions.length ? and(...conditions) : undefined,
    orderBy: bookingFormFieldsTable.sortOrder,
  });
  return res.json({ fields });
});

router.post("/admin/booking-form-fields", async (req, res) => {
  const { label, fieldName, fieldType, placeholder, required, appliesTo, section, options, sortOrder } = req.body;
  const [field] = await db.insert(bookingFormFieldsTable).values({
    id: randomUUID(),
    label,
    fieldName: fieldName || label.toLowerCase().replace(/\s+/g, "_"),
    fieldType,
    placeholder,
    required: required || false,
    appliesTo: appliesTo || "all",
    section: section || "pilgrim_info",
    options,
    sortOrder: sortOrder || 0,
    isSystem: false,
    enabled: true,
  }).returning();
  // Activity log
  try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "booking_form_updated", metadata: { actorName: _c.fullName, actorRole: _c.role, action: "created", fieldLabel: label } }); } } catch (_) { /* non-blocking */ }

  return res.status(201).json(field);
});

router.put("/admin/booking-form-fields/:id", async (req, res) => {
  const { label, placeholder, required, enabled, sortOrder, options } = req.body;
  const updates: any = { updatedAt: new Date() };
  if (label !== undefined) updates.label = label;
  if (placeholder !== undefined) updates.placeholder = placeholder;
  if (required !== undefined) updates.required = required;
  if (enabled !== undefined) updates.enabled = enabled;
  if (sortOrder !== undefined) updates.sortOrder = sortOrder;
  if (options !== undefined) updates.options = options;

  const [field] = await db.update(bookingFormFieldsTable)
    .set(updates)
    .where(eq(bookingFormFieldsTable.id, req.params.id))
    .returning();
  if (!field) return res.status(404).json({ error: "Field not found" });
  // Activity log
  try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "booking_form_updated", metadata: { actorName: _c.fullName, actorRole: _c.role, action: "updated", fieldId: req.params.id } }); } } catch (_) { /* non-blocking */ }

  return res.json(field);
});

router.delete("/admin/booking-form-fields/:id", async (req, res) => {
  const field = await db.query.bookingFormFieldsTable.findFirst({
    where: eq(bookingFormFieldsTable.id, req.params.id),
  });
  if (field?.isSystem) return res.status(400).json({ error: "Cannot delete system fields" });
  await db.delete(bookingFormFieldsTable).where(eq(bookingFormFieldsTable.id, req.params.id));
  return res.json({ success: true });
});

// ── Activity Log ──────────────────────────────────────────────────────────────

router.get("/admin/activity", async (req, res) => {
  const { eventType, search, limit = "50", offset = "0", dateFrom, dateTo, category } = req.query as Record<string, string>;
  const conditions: any[] = [];

  if (eventType && eventType !== "all") {
    conditions.push(eq(userActivityTable.eventType, eventType));
  }

  // Category shortcut: map to multiple event types
  const STAFF_EVENTS = ["pilgrim_registered","payment_verified","payment_rejected","booking_confirmed","booking_cancelled","amendment_approved","amendment_rejected","booking_status_changed","visa_status_changed","booking_completed","booking_pending"];
  const PAYMENT_EVENTS = ["payment_attempt","payment_success","payment_failed","payment_received","payment_verified","payment_rejected"];
  const PILGRIM_EVENTS = ["package_view","booking_start","booking_created","payment_attempt"];
  const ADMIN_EVENTS = ["role_changed","user_status_changed","user_deleted","staff_created","staff_deleted","staff_permissions_updated","package_created","package_updated","package_deleted","agent_approved","agent_rejected","agent_discount_applied","booking_form_updated","settings_updated"];
  const AGENT_EVENTS = ["agent_application_submitted","agent_client_registered","wallet_topup","wallet_transaction"];

  if (category === "staff") {
    conditions.push(sql`${userActivityTable.eventType} = ANY(ARRAY[${sql.raw(STAFF_EVENTS.map(e => `'${e}'`).join(","))}])`);
  } else if (category === "payments") {
    conditions.push(sql`${userActivityTable.eventType} = ANY(ARRAY[${sql.raw(PAYMENT_EVENTS.map(e => `'${e}'`).join(","))}])`);
  } else if (category === "pilgrim") {
    conditions.push(sql`${userActivityTable.eventType} = ANY(ARRAY[${sql.raw(PILGRIM_EVENTS.map(e => `'${e}'`).join(","))}])`);
  } else if (category === "admin") {
    conditions.push(sql`${userActivityTable.eventType} = ANY(ARRAY[${sql.raw(ADMIN_EVENTS.map(e => `'${e}'`).join(","))}])`);
  } else if (category === "agent") {
    conditions.push(sql`${userActivityTable.eventType} = ANY(ARRAY[${sql.raw(AGENT_EVENTS.map(e => `'${e}'`).join(","))}])`);
  }

  if (dateFrom) {
    const start = new Date(dateFrom);
    if (Number.isNaN(start.getTime())) return res.status(400).json({ error: "Invalid dateFrom" });
    conditions.push(gte(userActivityTable.createdAt, start));
  }
  if (dateTo) {
    const end = new Date(dateTo);
    if (Number.isNaN(end.getTime())) return res.status(400).json({ error: "Invalid dateTo" });
    end.setHours(23, 59, 59, 999);
    conditions.push(lte(userActivityTable.createdAt, end));
  }
  const safeLimit = Math.min(Math.max(1, parseInt(limit, 10) || 50), 200);
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);

  if (search && search.trim()) {
    const escaped = search.trim().replace(/[%_\\]/g, "\\$&");
    const pattern = `%${escaped}%`;
    conditions.push(or(
      ilike(profilesTable.fullName, pattern),
      ilike(profilesTable.email, pattern),
      ilike(userActivityTable.eventType, pattern),
      sql`COALESCE(${userActivityTable.metadata}::text, '') ILIKE ${pattern}`,
    ));
  }

  const whereClause = conditions.length ? and(...conditions) : undefined;

  const [activities, [{ count }]] = await Promise.all([
    db.select({
      activity: userActivityTable,
      actor: {
        id: profilesTable.id,
        fullName: profilesTable.fullName,
        email: profilesTable.email,
        avatarUrl: profilesTable.avatarUrl,
        role: profilesTable.role,
        phone: profilesTable.phone,
      },
    })
      .from(userActivityTable)
      .leftJoin(profilesTable, eq(userActivityTable.userId, profilesTable.id))
      .where(whereClause)
      .orderBy(desc(userActivityTable.createdAt))
      .limit(safeLimit)
      .offset(safeOffset),
    db.select({ count: sql<number>`count(*)` })
      .from(userActivityTable)
      .leftJoin(profilesTable, eq(userActivityTable.userId, profilesTable.id))
      .where(whereClause),
  ]);

  const results = activities.map(r => ({ ...r.activity, user: r.actor }));

  return res.json({
    activities: results,
    total: Number(count),
  });
});

// ── Agent Activity (Unified Logs & Wallet) ────────────────────────────────────

router.get("/admin/agents-activity", async (req, res) => {
  const { agentId, limit = "50", offset = "0" } = req.query as Record<string, string>;
  const pLimit = Math.min(Math.max(1, parseInt(limit) || 50), 200);
  const pOffset = Math.max(0, parseInt(offset) || 0);

  // 1. Get agent mapping
  const agents = await db.select({
    id: agentsTable.id,
    userId: agentsTable.userId,
    businessName: agentsTable.businessName,
  }).from(agentsTable);

  const targetAgentIds = agentId && agentId !== "all" ? [agentId] : agents.map(a => a.id);
  const targetUserIds = agents.filter(a => targetAgentIds.includes(a.id)).map(a => a.userId);

  // 2. Fetch ONLY the page of User Activities (with SQL limit/offset)
  let userActivities: any[] = [];
  let userTotal = 0;
  if (targetUserIds.length > 0) {
    const [userRows, userCountRow] = await Promise.all([
      db.select({
        id: userActivityTable.id,
        userId: userActivityTable.userId,
        eventType: userActivityTable.eventType,
        metadata: userActivityTable.metadata,
        createdAt: userActivityTable.createdAt,
      })
      .from(userActivityTable)
      .where(inArray(userActivityTable.userId, targetUserIds))
      .orderBy(desc(userActivityTable.createdAt)),
      db.select({ count: sql<number>`count(*)` })
        .from(userActivityTable)
        .where(inArray(userActivityTable.userId, targetUserIds)),
    ]);
    userActivities = userRows;
    userTotal = Number(userCountRow[0]?.count || 0);
  }

  // 3. Fetch ALL Wallet Transactions (needed to interleave with activities)
  let walletActivities: any[] = [];
  let walletTotal = 0;
  if (targetAgentIds.length > 0) {
    const [walletRows, walletCountRow] = await Promise.all([
      db.select({
        id: walletTransactionsTable.id,
        agentId: walletTransactionsTable.agentId,
        amount: walletTransactionsTable.amount,
        type: walletTransactionsTable.type,
        reference: walletTransactionsTable.reference,
        description: walletTransactionsTable.description,
        createdAt: walletTransactionsTable.createdAt,
      })
      .from(walletTransactionsTable)
      .where(inArray(walletTransactionsTable.agentId, targetAgentIds))
      .orderBy(desc(walletTransactionsTable.createdAt)),
      db.select({ count: sql<number>`count(*)` })
        .from(walletTransactionsTable)
        .where(inArray(walletTransactionsTable.agentId, targetAgentIds)),
    ]);
    walletActivities = walletRows;
    walletTotal = Number(walletCountRow[0]?.count || 0);
  }

  // 4. Combine & Format
  const combined = [
    ...userActivities.map(a => {
      const agent = agents.find(ag => ag.userId === a.userId);
      return {
        _id: a.id,
        _type: "system",
        agentId: agent?.id,
        businessName: agent?.businessName,
        eventType: a.eventType,
        metadata: a.metadata,
        createdAt: a.createdAt,
      };
    }),
    ...walletActivities.map(w => {
      const agent = agents.find(ag => ag.id === w.agentId);
      return {
        _id: w.id,
        _type: "wallet",
        agentId: w.agentId,
        businessName: agent?.businessName,
        eventType: "wallet_transaction",
        amount: Number(w.amount),
        txType: w.type,
        reference: w.reference,
        description: w.description,
        createdAt: w.createdAt,
      };
    })
  ];

  // 5. Sort & Paginate
  combined.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  
  const total = combined.length;
  const paginated = combined.slice(pOffset, pOffset + pLimit);

  return res.json({
    activities: paginated,
    total,
    totalPages: Math.ceil(total / pLimit),
  });
});


// ── Amendment Requests ────────────────────────────────────────────────────────

router.get("/admin/amendments", async (req, res) => {
  const { status, limit = "500", offset = "0" } = req.query as Record<string, string>;
  const safeLimit = Math.min(Math.max(1, parseInt(limit, 10) || 500), 500);
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  const conditions: any[] = [];
  if (status) conditions.push(eq(bookingAmendmentRequestsTable.status, status));

  const amendments = await db.select({
    amendment: bookingAmendmentRequestsTable,
    booking: {
      id: bookingsTable.id,
      reference: bookingsTable.reference,
      fullName: bookingsTable.fullName,
    },
    user: {
      id: profilesTable.id,
      fullName: profilesTable.fullName,
      email: profilesTable.email,
    },
  })
    .from(bookingAmendmentRequestsTable)
    .leftJoin(bookingsTable, eq(bookingAmendmentRequestsTable.bookingId, bookingsTable.id))
    .leftJoin(profilesTable, eq(bookingAmendmentRequestsTable.userId, profilesTable.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(bookingAmendmentRequestsTable.createdAt))
    .limit(safeLimit)
    .offset(safeOffset);

  const total = await db.select({ count: sql<number>`count(*)` }).from(bookingAmendmentRequestsTable);

  return res.json({
    amendments: amendments.map(r => ({ ...r.amendment, booking: r.booking, user: r.user })),
    total: Number(total[0].count),
  });
});

router.put("/admin/amendments/:id", async (req, res) => {
  const { status, adminNotes } = req.body ?? {};
  if (!["approved", "rejected"].includes(status)) {
    return res.status(400).json({ error: "Invalid amendment status. Must be approved or rejected." });
  }

  const reviewedBy = (req as any).adminProfile?.id ?? null;

  let amendment!: typeof bookingAmendmentRequestsTable.$inferSelect;
  let updated!: typeof bookingAmendmentRequestsTable.$inferSelect;

  try {
    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(bookingAmendmentRequestsTable)
        .where(eq(bookingAmendmentRequestsTable.id, req.params.id))
        .for("update");
      if (!locked) {
        throw new AdminOperationError("Amendment not found", 404);
      }
      if (locked.status !== "pending") {
        throw new AdminOperationError("Amendment request has already been resolved.", 409);
      }
      amendment = locked;

      const [saved] = await tx
        .update(bookingAmendmentRequestsTable)
        .set({ status, adminNotes, reviewedBy, reviewedAt: new Date() })
        .where(
          and(
            eq(bookingAmendmentRequestsTable.id, req.params.id),
            eq(bookingAmendmentRequestsTable.status, "pending"),
          ),
        )
        .returning();
      if (!saved) {
        throw new AdminOperationError("Amendment request has already been resolved.", 409);
      }
      updated = saved;

      if (status === "approved" && locked.requestedChanges) {
        const changes = locked.requestedChanges as Record<string, any>;
        const allowed = ["phone", "address", "emergencyContactName", "emergencyContactPhone",
          "emergencyContactRelationship", "specialRequests", "departureCity"];
        const safeChanges: Record<string, string> = {};
        for (const [k, v] of Object.entries(changes)) {
          if (!allowed.includes(k)) continue;
          const nextVal = v && typeof v === "object" && "new" in v ? (v as any).new : v;
          if (typeof nextVal === "string") safeChanges[k] = nextVal;
        }
        if (Object.keys(safeChanges).length > 0) {
          await tx.update(bookingsTable)
            .set({ ...safeChanges, updatedAt: new Date() })
            .where(eq(bookingsTable.id, locked.bookingId));
        }
      }
    });
  } catch (err: any) {
    if (err instanceof AdminOperationError) {
      return res.status(err.status).json({ error: err.message });
    }
    throw err;
  }

  // Log staff action
  try {
    const { userId: clerkUserId } = getAuth(req);
    if (clerkUserId) {
      const actor = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
      if (actor) {
        const pilgrimBooking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, amendment.bookingId) });
        await db.insert(userActivityTable).values({
          id: randomUUID(),
          userId: actor.id,
          eventType: status === "approved" ? "amendment_approved" : "amendment_rejected",
          bookingId: amendment.bookingId,
          metadata: {
            actorName: actor.fullName,
            actorRole: actor.role,
            targetName: pilgrimBooking?.fullName,
            targetPhone: pilgrimBooking?.phone,
            changedFields: Object.keys((amendment.requestedChanges as object) || {}),
          },
        });
      }
    }
  } catch (_) { /* non-blocking */ }

  return res.json(updated);
});

// ── Visa Management ───────────────────────────────────────────────────────────

// ── File upload ───────────────────────────────────────────────────────────────

router.post("/admin/upload", _upload.fields([{ name: "visa", maxCount: 1 }, { name: "ticket", maxCount: 1 }]), async (req, res) => {
  const files = req.files as Record<string, Express.Multer.File[]>;
  const uploads = (["visa", "ticket"] as const).flatMap((field) => {
    const file = files?.[field]?.[0];
    return file ? [{ field, file, type: documentType(file.buffer) }] : [];
  });
  if (!uploads.length || uploads.some(({ type }) => !type))
    return res.status(400).json({ error: "Upload a valid PDF or image." });
  const urls: Record<string, string> = {};
  try {
    if (!await isR2Configured()) return res.status(503).json({ error: "Document storage is unavailable. Retry before saving." });
    for (const { field, file, type } of uploads) {
      const key = `documents/${field}-${randomUUID()}.${type!.extension}`;
      await uploadToR2(key, file.buffer, type!.contentType, { owner: (req as any).adminProfile.id });
      urls[field + "Url"] = "/api/files/" + key;
    }
  } catch {
    return res.status(503).json({ error: "Could not store travel documents. Please retry." });
  }
  return res.json(urls);
});

// ── Visa Applications ─────────────────────────────────────────────────────────

router.post("/admin/visa/:id/send-document",async(req,res)=>{
  const {kind,channel,version}=req.body??{};
  if((kind!=="visa"&&kind!=="ticket")||(channel!=="whatsapp"&&channel!=="telegram")||typeof version!=="string")
    return res.status(400).json({error:"Select a document and channel."});
  const travelDocument={id:req.params.id,kind,version,staffId:(req as any).adminProfile.id};
  const {resolveTravelFile,travelJobKey}=await import("../services/channels/travelDocuments");
  const file=await resolveTravelFile(db,channel,travelDocument);
  if(!file)return res.status(409).json({error:"Check the confirmed booking, full payment, saved PDF/JPG/PNG and linked customer chat. Visas require approval. For WhatsApp, ask the customer to message us first."});
  const {enqueueOutboundJob}=await import("../services/payments/channelNotifications");
  const queued=await enqueueOutboundJob(channel,file.to.channelUserId,{travelDocument,text:"FlyRaudah "+kind+" attachment"},
    travelJobKey(travelDocument,channel,file.to.channelUserId),file.to.sessionId,db);
  if(!queued){
    const [queue]=(await db.execute(sql`SELECT to_regclass('ai_registration_jobs') AS available`)).rows;
    if(!queue?.available)return res.status(503).json({error:"Delivery queue unavailable."});
    const [existing]=(await db.execute(sql`SELECT status,last_error FROM ai_registration_jobs WHERE dedupe_key=${travelJobKey(travelDocument,channel,file.to.channelUserId)}`)).rows;
    if(!existing)return res.status(503).json({error:"Delivery queue unavailable."});
    const reason=existing.status==="pending"?"This document is already queued.":existing.status==="failed"||existing.last_error
      ?"Previous delivery failed or was skipped. Check the delivery queue before retrying.":"This document was already submitted to the provider.";
    return res.status(409).json({error:reason});
  }
  return res.status(202).json({message:"Document queued for delivery."});
});

router.get("/admin/visa-stats", async (_req, res) => {
  const rows = await db.select({ status: visaApplicationsTable.status, count: sql<number>`count(*)::int` })
    .from(visaApplicationsTable).innerJoin(bookingsTable, eq(visaApplicationsTable.bookingId, bookingsTable.id))
    .where(and(eq(bookingsTable.isArchived, false), ne(bookingsTable.status, "cancelled")))
    .groupBy(visaApplicationsTable.status);
  const out: Record<string, number> = { awaiting_payment: 0, pending: 0, submitted: 0, approved: 0, rejected: 0 };
  rows.forEach(r => { out[r.status] = r.count; });
  return res.json(out);
});

router.get("/admin/visa", async (req, res) => {
  const { status, search, packageId: pkgId, bookingId, page: pageStr, limit: limitStr, exportAll } = req.query as Record<string, string>;
  const isExport = exportAll === "true";
  const page  = Math.max(1, parseInt(pageStr  ?? "1")  || 1);
  const limit = isExport ? 9999 : Math.max(1, parseInt(limitStr ?? "50") || 50);
  const offset = isExport ? 0 : (page - 1) * limit;

  const conds: any[] = [];
  if (status && status !== "all") conds.push(eq(visaApplicationsTable.status, status));
  if (pkgId  && pkgId  !== "all") conds.push(eq(bookingsTable.packageId, pkgId));
  if (bookingId) conds.push(eq(visaApplicationsTable.bookingId, bookingId));
  if (search) conds.push(or(
    ilike(bookingsTable.fullName,       `%${search}%`),
    ilike(bookingsTable.passportNumber, `%${search}%`),
    ilike(bookingsTable.reference,      `%${search}%`),
  ));
  
  const isArchivedFilter = req.query.isArchived === "true";
  conds.push(eq(bookingsTable.isArchived, isArchivedFilter));
  if (!bookingId) {
    conds.push(ne(bookingsTable.status, "cancelled"));
  }

  const where = conds.length ? and(...conds) : undefined;

  const [visas, [{ count }]] = await Promise.all([
    db.select({
      visa: visaApplicationsTable,
      booking: {
        id: bookingsTable.id, reference: bookingsTable.reference, fullName: bookingsTable.fullName,
        passportNumber: bookingsTable.passportNumber, packageId: bookingsTable.packageId,
        departureCity: bookingsTable.departureCity, gender: bookingsTable.gender, idNumber: bookingsTable.idNumber,
      },
      packageName: packagesTable.name,
    })
    .from(visaApplicationsTable)
    .leftJoin(bookingsTable, eq(visaApplicationsTable.bookingId, bookingsTable.id))
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .where(where).orderBy(desc(visaApplicationsTable.createdAt)).limit(limit).offset(offset),

    db.select({ count: sql<number>`count(*)::int` })
    .from(visaApplicationsTable)
    .leftJoin(bookingsTable, eq(visaApplicationsTable.bookingId, bookingsTable.id))
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .where(where),
  ]);

  return res.json({
    visas: visas.map(r => ({ ...r.visa, booking: r.booking, packageName: r.packageName })),
    total: count, totalPages: isExport ? 1 : Math.ceil(count / limit), page,
  });
});

import { canChangeVisa, paidForVisa, visaApprovalSources } from "../services/visaPolicy";

router.post("/admin/visa", async (req, res) => {
  const { bookingId, pilgrimName, passportNumber, providerId, notes } = req.body;
  if (typeof bookingId !== "string") return res.status(400).json({ error: "Booking required." });
  if (providerId && typeof providerId !== "string") return res.status(400).json({ error: "Invalid provider." });
  const visa = await db.transaction(async tx => {
    const [booking] = await tx.select().from(bookingsTable).where(eq(bookingsTable.id, bookingId)).for("update");
    if (!booking || booking.isArchived || !["pending", "confirmed"].includes(booking.status)) return;
    if (await tx.query.visaApplicationsTable.findFirst({ where: eq(visaApplicationsTable.bookingId, bookingId) })) return;
    if (providerId && !(await tx.select({ id: visaProvidersTable.id }).from(visaProvidersTable)
      .where(and(eq(visaProvidersTable.id, providerId), eq(visaProvidersTable.status, "active"))).for("share")).length) return;
    const [created] = await tx.insert(visaApplicationsTable).values({
      id: randomUUID(), bookingId, pilgrimName: booking.fullName || pilgrimName, passportNumber: booking.passportNumber || passportNumber, providerId: providerId || null, notes,
      status: paidForVisa(booking) ? "pending" : "awaiting_payment",
    }).returning();
    return created;
  });
  if (!visa) return res.status(409).json({ error: "Booking unavailable or visa application already exists." });
  return res.status(201).json(visa);
});

router.post("/admin/visa/bulk-approve", async (req, res) => {
  const ids: unknown = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 9999 ||
      ids.some(id => typeof id !== "string" || !id.trim()))
    return res.status(400).json({ error: "Select valid visa applications." });
  const uniqueIds = [...new Set<string>(ids)];
  const actor = (req as any).adminProfile;
  const approved = await db.transaction(async tx => {
    const candidates = await tx.select({
      id: bookingsTable.id, aiSessionId: bookingsTable.aiSessionId, status: bookingsTable.status, isArchived: bookingsTable.isArchived,
      totalPrice: bookingsTable.totalPrice, amountPaid: bookingsTable.amountPaid,
    }).from(bookingsTable).where(inArray(bookingsTable.id,
      tx.select({ id: visaApplicationsTable.bookingId }).from(visaApplicationsTable)
        .where(inArray(visaApplicationsTable.id, uniqueIds))))
      .orderBy(bookingsTable.id).for("update");
    const eligible = candidates.filter(paidForVisa).map(row => row.id);
    if (!eligible.length) return [];
    const rows = await tx.update(visaApplicationsTable)
      .set({ status: "approved", processedAt: new Date(), updatedAt: new Date(), processedBy: actor.id })
      .where(and(inArray(visaApplicationsTable.id, uniqueIds),
        inArray(visaApplicationsTable.status, visaApprovalSources),
        inArray(visaApplicationsTable.bookingId, eligible)))
      .returning({ id: visaApplicationsTable.id, bookingId: visaApplicationsTable.bookingId });
    if (rows.length) await tx.insert(userActivityTable).values(rows.map(row => ({
      id: randomUUID(), userId: actor.id, bookingId: row.bookingId, eventType: "visa_status_changed",
      metadata: { newStatus: "approved", visaId: row.id, bulk: true },
    })));
    for (const row of rows) {
      if (candidates.find(b => b.id === row.bookingId)?.aiSessionId) await notifyJourney(tx, row.bookingId);
    }
    return rows;
  });
  return res.json({ success: true, count: approved.length, skipped: uniqueIds.length - approved.length });
});

router.put("/admin/visa/:id", async (req, res) => {
  const { status, visaNumber, visaExpiry, rejectionReason, notes, visaDocumentUrl, ticketDocumentUrl } = req.body;
  const version = req.body.updatedAt;
  if (typeof version !== "string" || !Number.isFinite(Date.parse(version)))
    return res.status(400).json({ error: "Refresh the application before saving." });
  const previous = await db.query.visaApplicationsTable.findFirst({
    where: eq(visaApplicationsTable.id, req.params.id),
    columns: { bookingId: true, providerId: true, visaDocumentUrl: true, ticketDocumentUrl: true, status: true },
  });
  if (!previous) return res.status(404).json({ error: "Not found" });
  const actor = (req as any).adminProfile;
  if (!(await Promise.all([
    visaDocumentUrl === previous.visaDocumentUrl || canAttachTravelDocument(visaDocumentUrl, "visa", actor.id),
    ticketDocumentUrl === previous.ticketDocumentUrl || canAttachTravelDocument(ticketDocumentUrl, "tickets", actor.id),
  ])).every(Boolean)) return res.status(400).json({ error: "Upload visa and ticket files using the document uploader." });
  // Helper: turn empty strings into null for nullable DB columns
  const nullable = (v: string | undefined) => (v === "" || v == null) ? null : v;
  const u: any = { updatedAt: new Date() };
  const { providerId } = req.body;
  if (providerId !== undefined && providerId !== null && typeof providerId !== "string")
    return res.status(400).json({ error: "Invalid visa provider." });
  if (providerId !== undefined) u.providerId = nullable(providerId);
  if (status            !== undefined) u.status = status;
  if (visaNumber        !== undefined) u.visaNumber        = nullable(visaNumber);
  if (visaExpiry        !== undefined) u.visaExpiry        = nullable(visaExpiry);
  if (rejectionReason   !== undefined) u.rejectionReason   = nullable(rejectionReason);
  if (notes             !== undefined) u.notes             = nullable(notes);
  if (visaDocumentUrl   !== undefined) u.visaDocumentUrl   = nullable(visaDocumentUrl);
  if (ticketDocumentUrl !== undefined) u.ticketDocumentUrl = nullable(ticketDocumentUrl);
  if (status !== undefined && typeof status !== "string") return res.status(400).json({ error: "Invalid visa status." });
  if (status && status !== previous.status) {
    u.processedBy = actor.id;
    u.processedAt = new Date();
    if (status === "submitted") u.submittedAt = new Date();
  }
  const visa = await db.transaction(async tx => {
    const [booking] = await tx.select().from(bookingsTable).where(eq(bookingsTable.id, previous.bookingId)).for("update");
    if (!booking || !canChangeVisa(booking, previous.status, status ?? previous.status)) return null;
    if (u.providerId && u.providerId !== previous.providerId &&
      !(await tx.select({id: visaProvidersTable.id}).from(visaProvidersTable)
        .where(and(eq(visaProvidersTable.id, u.providerId), eq(visaProvidersTable.status, "active"))).for("share")).length)
      return "provider-unavailable" as const;
    u.updatedAt = sql`greatest(clock_timestamp() at time zone 'UTC', ${visaApplicationsTable.updatedAt} + interval '1 millisecond')`;
    const [saved] = await tx.update(visaApplicationsTable).set(u)
      .where(and(eq(visaApplicationsTable.id, req.params.id), eq(visaApplicationsTable.status, previous.status),
        sql`date_trunc('milliseconds', ${visaApplicationsTable.updatedAt}) = ${new Date(version).toISOString().slice(0, -1)}::timestamp`
      )).returning();
    // A removed visa-desk ticket must not reappear via the booking fallback.
    if (saved && (saved.ticketDocumentUrl || null) !== (previous.ticketDocumentUrl || null)) {
      await tx.update(bookingsTable).set({ ticketDocumentUrl: saved.ticketDocumentUrl, updatedAt: new Date() })
        .where(eq(bookingsTable.id, booking.id));
    }
    if (saved) await tx.insert(userActivityTable).values({
      id: randomUUID(), userId: actor.id, bookingId: booking.id,
      eventType: saved.status === previous.status ? "visa_updated" : "visa_status_changed",
      metadata: { actorName: actor.fullName, actorRole: actor.role, newStatus: saved.status, visaId: saved.id, previousProviderId: previous.providerId, providerId: saved.providerId },
    });
    if (saved && booking.aiSessionId && (saved.status !== previous.status ||
      (saved.visaDocumentUrl || null) !== (previous.visaDocumentUrl || null) ||
      (saved.ticketDocumentUrl || null) !== (previous.ticketDocumentUrl || null))) {
      await notifyJourney(tx, booking.id, saved.ticketDocumentUrl !== previous.ticketDocumentUrl ? "ticket" : "visa");
    }
    return saved;
  });
  if (visa === "provider-unavailable") return res.status(409).json({ error: "Choose an active visa provider and retry." });
  if (visa === null) return res.status(409).json({ error: "Check payment, booking eligibility and the current visa status before changing this application." });
  if (!visa) return res.status(409).json({ error: "Another staff member changed this application. Reopen it to review their changes before saving." });

  // Notify the pilgrim when visa status changes to a terminal/notable state
  if (u.status && u.status !== previous.status && visa.bookingId) {
    try {
      const booking = await db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, visa.bookingId) });
      if (booking?.userId) {
        const visaNotifications: Record<string, { title: string; msg: string }> = {
          approved:   { title: "Visa Approved ✓",  msg: `Your visa application has been approved. Visa No: ${visa.visaNumber ?? "Pending issue"}.` },
          rejected:   { title: "Visa Rejected",    msg: `Your visa application was not approved. ${visa.rejectionReason ? `Reason: ${visa.rejectionReason}` : "Please contact support for details."}` },
          submitted:  { title: "Visa Submitted",   msg: "Your visa application has been submitted to the embassy for processing." },
          processing: { title: "Visa In Progress", msg: "Your visa application is currently being processed." },
        };
        const n = visaNotifications[u.status];
        if (n) setImmediate(() => createNotification(booking.userId!, n.title, n.msg, "document"));
      }
    } catch (_) { /* non-blocking */ }
  }

  return res.json(visa);
});

// ── Visa Providers ────────────────────────────────────────────────────────────

router.get("/admin/visa-providers", async (_req, res) => {
  const providers = await db.select().from(visaProvidersTable).orderBy(visaProvidersTable.name);
  return res.json({ providers });
});

router.post("/admin/visa-providers", async (req, res) => {
  const { name, contactPerson, email, phone, specialization, description } = req.body;
  const [p] = await db.insert(visaProvidersTable).values({
    id: randomUUID(), name, contactPerson, email, phone,
    specialization: description || specialization, status: "active",
  }).returning();
  return res.status(201).json(p);
});

router.put("/admin/visa-providers/:id", async (req, res) => {
  const { name, contactPerson, email, phone, specialization, description, status } = req.body;
  const [p] = await db.update(visaProvidersTable)
    .set({ name, contactPerson, email, phone, specialization: description || specialization, status })
    .where(eq(visaProvidersTable.id, req.params.id)).returning();
  if (!p) return res.status(404).json({ error: "Not found" });
  return res.json(p);
});

router.delete("/admin/visa-providers/:id", async (req, res) => {
  const deleted = await db.transaction(async tx => {
    await tx.select({id: visaProvidersTable.id}).from(visaProvidersTable).where(eq(visaProvidersTable.id, req.params.id)).for("update");
    const [assigned] = await tx.select({id: visaApplicationsTable.id}).from(visaApplicationsTable)
      .where(eq(visaApplicationsTable.providerId, req.params.id)).limit(1);
    if (assigned) return false;
    await tx.delete(visaProvidersTable).where(eq(visaProvidersTable.id, req.params.id));
    return true;
  });
  if (!deleted) return res.status(409).json({ error: "Reassign existing applications before deleting this provider." });
  return res.json({ success: true });
});

// ── Team Chat ─────────────────────────────────────────────────────────────────

router.get("/admin/channels", async (req, res) => {
  const channels = await db.query.chatChannelsTable.findMany({
    orderBy: chatChannelsTable.createdAt,
  });
  return res.json({ channels });
});

router.post("/admin/channels", async (req, res) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const existing = await db.query.chatChannelsTable.findFirst({ where: eq(chatChannelsTable.slug, slug) });
  if (existing) return res.status(409).json({ error: "A channel with this name already exists" });
  const [channel] = await db.insert(chatChannelsTable).values({
    id: randomUUID(), name, slug, description: description || null, isDefault: false,
  }).returning();
  return res.status(201).json(channel);
});

router.delete("/admin/channels/:id", async (req, res) => {
  const channel = await db.query.chatChannelsTable.findFirst({ where: eq(chatChannelsTable.id, req.params.id) });
  if (!channel) return res.status(404).json({ error: "Channel not found" });
  if (channel.isDefault) return res.status(400).json({ error: "Cannot delete default channels" });
  await db.delete(chatChannelsTable).where(eq(chatChannelsTable.id, req.params.id));
  return res.json({ success: true });
});

router.get("/admin/chat/messages", async (req, res) => {
  const { channelId, receiverId, senderId, limit = "50" } = req.query as Record<string, string>;
  const callerProfile = (req as any).adminProfile as typeof profilesTable.$inferSelect;
  const safeLimit = Math.min(Math.max(1, parseInt(limit, 10) || 50), 200);
  const conditions: any[] = [];
  if (channelId) {
    conditions.push(eq(staffMessagesTable.channelId, channelId));
  } else if (senderId && receiverId) {
    // Prevent DM IDOR: caller must be one of the two direct-message participants
    if (senderId !== callerProfile.id && receiverId !== callerProfile.id) {
      return res.status(403).json({ error: "You can only view your own direct messages." });
    }
    const peerId = senderId === callerProfile.id ? receiverId : senderId;
    conditions.push(or(
      and(eq(staffMessagesTable.senderId, callerProfile.id), eq(staffMessagesTable.receiverId, peerId)),
      and(eq(staffMessagesTable.senderId, peerId), eq(staffMessagesTable.receiverId, callerProfile.id)),
    ));
  } else {
    return res.json({ messages: [] });
  }

  const messages = await db.select({
    message: staffMessagesTable,
    sender: {
      id: profilesTable.id,
      fullName: profilesTable.fullName,
      avatarUrl: profilesTable.avatarUrl,
      role: profilesTable.role,
    },
  })
    .from(staffMessagesTable)
    .leftJoin(profilesTable, eq(staffMessagesTable.senderId, profilesTable.id))
    .where(and(...conditions))
    .orderBy(desc(staffMessagesTable.createdAt))
    .limit(safeLimit);

  return res.json({ messages: messages.map(r => ({ ...r.message, sender: r.sender })).reverse() });
});

router.post("/admin/chat/messages", async (req, res) => {
  const { receiverId, channelId, content } = req.body;
  const adminProfile = (req as any).adminProfile as typeof profilesTable.$inferSelect;
  const [message] = await db.insert(staffMessagesTable).values({
    id: randomUUID(),
    senderId: adminProfile.id,
    receiverId: receiverId || null,
    channelId: channelId || null,
    content,
  }).returning();
  return res.status(201).json(message);
});

// ── Admin Direct Booking ──────────────────────────────────────────────────────

router.post("/admin/book-pilgrim", async (req, res) => {
  const {
    packageId, packageDateId, agentId, paymentMethod, markVerified,
    amountPaid, paymentReference, paymentProofUrl,
    // name / civility
    civility, firstName, lastName, fullName,
    // passport
    passportNumber, passportIssueDate, passportExpiry, passportIssuingAuthority,
    passportCopyUrl, profilePhotoUrl,
    // personal
    dateOfBirth, placeOfBirth, gender, nationality, ethnicGroup,
    maritalStatus, levelOfStudy, visaNumber, observation,
    // partner / cover
    partner, underCover,
    // contact & address
    phone, email, country, city, address,
    // travel
    departureCity, roomPreference, specialRequests, specialRequestAddonIds,
    // emergency
    emergencyContactName, emergencyContactPhone, emergencyContactRelationship,
    // health / family
    meningitisVaccineDate, fathersName, mothersName,
    mahramName, mahramRelationship, mahramPassport,
    pilgrimType, parentBookingId, batchId,
    // Enhancement 2: optional custom commission override when registering under agent
    customCommission,
  } = req.body;

  const actor = (req as any).adminProfile as typeof profilesTable.$inferSelect;
  const proofValidation = await validatePaymentProofUrl(paymentProofUrl, actor.id);
  if (!proofValidation.ok) {
    return res.status(400).json({ error: proofValidation.error });
  }
  const validatedPaymentProofUrl = proofValidation.value;

  let validatedUserId: string | undefined;
  if (req.body.userId !== undefined && req.body.userId !== null && req.body.userId !== "") {
    if (typeof req.body.userId !== "string" || !req.body.userId.trim()) {
      return res.status(400).json({ error: "Invalid userId." });
    }
    const linkedProfile = await db.query.profilesTable.findFirst({
      where: eq(profilesTable.id, req.body.userId.trim()),
      columns: { id: true },
    });
    if (!linkedProfile) {
      return res.status(400).json({ error: "Selected user profile not found." });
    }
    validatedUserId = linkedProfile.id;
  }

  const { registrationId, requestWalletApproval } = req.body;
  if (registrationId !== undefined && (typeof registrationId !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(registrationId)))
    return res.status(400).json({ error: "Invalid registration reference." });
  if (customCommission != null && !await hasStaffGrant(actor, "commission_approve"))
    return res.status(403).json({ error: "Commission approval permission required." });
  if (requestWalletApproval === true && (!agentId || markVerified || Number(amountPaid ?? 0) !== 0 ||
      !await hasStaffGrant(actor, "payments")))
    return res.status(403).json({ error: "Choose an agent and request approval for an unpaid registration with payment access." });
  if (markVerified === true && !await hasStaffGrant(actor, "payments"))
    return res.status(403).json({ error: "Payment verification permission required" });
  if (!(await Promise.all([
    ownsPrivateDocument(passportCopyUrl, "passports", actor.id),
    ownsPrivateDocument(profilePhotoUrl, "photos", actor.id),
  ])).every(Boolean)) return res.status(400).json({ error: "Upload traveller documents using your own private file upload." });

  const parsedSpecialRequestIds = specialRequestAddonIdsSchema.safeParse(specialRequestAddonIds);
  if (!parsedSpecialRequestIds.success) {
    return res.status(400).json({ error: "Invalid specialRequestAddonIds selection" });
  }

  let booking: any;
  let reference: string;

  try {
    const result = await createBooking({
      packageId, packageDateId, agentId, paymentMethod, markVerified,
      amountPaid, paymentReference, paymentProofUrl: validatedPaymentProofUrl, userId: validatedUserId,
      civility, firstName, lastName, fullName,
      passportNumber, passportIssueDate, passportExpiry, passportIssuingAuthority,
      passportCopyUrl, profilePhotoUrl,
      dateOfBirth, placeOfBirth, gender, nationality, ethnicGroup,
      maritalStatus, levelOfStudy, visaNumber, observation,
      partner, underCover,
      phone, email, country, city, address,
      departureCity, roomPreference, specialRequests,
      specialRequestAddonIds: parsedSpecialRequestIds.data,
      emergencyContactName, emergencyContactPhone, emergencyContactRelationship,
      meningitisVaccineDate, fathersName, mothersName,
      mahramName, mahramRelationship, mahramPassport,
      pilgrimType, parentBookingId, batchId,
      customCommission, commissionReason: req.body.commissionReason, registrationId, requestWalletApproval: requestWalletApproval === true,
      reusedPreviousProfile: req.body.reusedPreviousProfile === true,
      registeredByStaffId: actor.id,
    });
    booking = result.booking;
    reference = result.reference;
    if (result.replayed) return res.status(201).json({ booking, reference });
  } catch (err: any) {
    if (err instanceof RegistrationError) {
      return res.status(err.status).json({ error: err.message });
    }
    return res.status(400).json({ error: err.message || "Registration failed" });
  }

  // Log staff action (outside transaction — non-blocking, should not cause rollback)
  try {
    const { userId: clerkUserId } = getAuth(req);
    if (clerkUserId) {
      const actor = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
      if (actor) {
        await db.insert(userActivityTable).values({
          id: randomUUID(),
          userId: actor.id,
          eventType: "pilgrim_registered",
          bookingId: booking.id,
          metadata: {
            actorName: actor.fullName,
            actorRole: actor.role,
            targetName: booking.fullName,
            targetPhone: booking.phone,
            reference: booking.reference,
            packageId: booking.packageId,
            totalPrice: Number(booking.totalPrice),
            amountPaid: Number(booking.amountPaid),
            specialRequestTotal: Number(booking.specialRequestTotal ?? 0),
            specialRequestAddons: parseBookingSpecialRequestSnapshots(booking.specialRequestAddons),
            paymentMethod: req.body.paymentMethod || "N/A",
            markVerified: !!req.body.markVerified,
          },
        });
      }
    }
  } catch (_) { /* non-blocking */ }

  return res.status(201).json({
    booking: {
      ...booking,
      specialRequestAddons: parseBookingSpecialRequestSnapshots(booking.specialRequestAddons),
      specialRequestTotal: Number(booking.specialRequestTotal ?? 0),
    },
    reference,
  });
});

// ── Staff & Agents list for filter dropdowns ──────────────────────────────────

router.get("/admin/staff-list", async (_req, res) => {
  const staff = await db.select({ id: profilesTable.id, fullName: profilesTable.fullName, role: profilesTable.role, avatarUrl: profilesTable.avatarUrl })
    .from(profilesTable)
    .where(inArray(profilesTable.role, ["admin", "super_admin", "staff"]))
    .orderBy(profilesTable.fullName);
  return res.json({ staff });
});

router.get("/admin/agents-list", async (_req, res) => {
  const agents = await db.select({
    id: agentsTable.id,
    businessName: agentsTable.businessName,
    agentCode: agentsTable.agentCode,
    status: agentsTable.status,
    email: agentsTable.email,
    phone: agentsTable.phone,
    commissionRate: agentsTable.commissionRate,
    commissionType: agentsTable.commissionType,
  })
    .from(agentsTable)
    .innerJoin(profilesTable, eq(profilesTable.id, agentsTable.userId))
    .where(and(
      eq(agentsTable.status, "active"),
      eq(profilesTable.accountStatus, "active"),
      eq(profilesTable.role, "agent"),
    ))
    .orderBy(agentsTable.businessName);
  return res.json({ agents });
});

// ── Public bank accounts ──────────────────────────────────────────────────────

router.get("/bank-accounts", async (_req, res) => {
  const accounts = await db.query.bankAccountsTable.findMany({
    where: eq(bankAccountsTable.isActive, true),
    orderBy: bankAccountsTable.createdAt,
  });
  return res.json({ accounts });
});

// ── Agent Applications (from public form) ─────────────────────────────────────

router.get("/admin/agent-applications", async (_req, res) => {
  const apps = await db.query.agentApplicationsTable.findMany({
    orderBy: [desc(agentApplicationsTable.createdAt)],
  });
  return res.json({ applications: apps, total: apps.length });
});

router.put("/admin/agent-applications/:id/approve", async (req, res) => {
  try {
    const id = String(req.params.id);
    const { commissionRate = 0, commissionType = "fixed" } = req.body;
    const rateError = commissionRateError(commissionType, commissionRate);
    if (rateError) return res.status(400).json({ error: rateError });

    const app = await db.query.agentApplicationsTable.findFirst({
      where: eq(agentApplicationsTable.id, id),
    });
    if (!app) return res.status(404).json({ error: "Application not found" });
    if (app.status !== "pending") return res.status(400).json({ error: "Application already processed" });

    // The creator must never know a credential that could authorize wallet payments.
    const password = randomUUID() + randomUUID();
    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (!clerkSecretKey) return res.status(500).json({ error: "Clerk not configured" });

  const clerkHeaders = { Authorization: `Bearer ${clerkSecretKey}`, "Content-Type": "application/json" };
  const nameParts = app.contactPerson.trim().split(" ");

  let clerkUser: any = null;
  let usedExistingClerkUser = false;

  // Step 1: Try to create a new Clerk user
  const clerkRes = await fetch("https://api.clerk.com/v1/users", {
    method: "POST",
    headers: clerkHeaders,
    body: JSON.stringify({
      first_name: nameParts[0],
      last_name: nameParts.slice(1).join(" ") || "",
      email_address: [app.email],
      password,
      skip_password_checks: true,
      skip_legal_checks: true,
    }),
  });

  if (clerkRes.ok) {
    clerkUser = await clerkRes.json();
  } else {
    const errBody = await clerkRes.json() as any;
    const errCode: string = errBody?.errors?.[0]?.code ?? "";
    const errMsg: string = errBody?.errors?.[0]?.long_message || errBody?.errors?.[0]?.message || "";
    const isExistingUser = errCode.includes("form_identifier_exists")
      || errCode.includes("duplicate")
      || errMsg.toLowerCase().includes("taken")
      || errMsg.toLowerCase().includes("already exists")
      || errMsg.toLowerCase().includes("unique");

    if (isExistingUser) {
      // The applicant already has a Clerk account (e.g. signed up as a regular user).
      // Look them up by email and use the existing account.
      const searchRes = await fetch(
        `https://api.clerk.com/v1/users?email_address=${encodeURIComponent(app.email)}&limit=1`,
        { method: "GET", headers: clerkHeaders },
      );
      if (searchRes.ok) {
        const users = await searchRes.json() as any[];
        if (users?.length > 0) {
          clerkUser = users[0];
          usedExistingClerkUser = true;
        }
      }

      if (!clerkUser) {
        return res.status(400).json({
          error: "A Clerk account exists for this email but could not be found. Please try the direct agent creation instead.",
        });
      }
    } else {
      // Retry without password if the issue is password-related
      const isPasswordIssue = errCode.includes("password") || errCode.includes("form_password");
      if (isPasswordIssue) {
        const retryRes = await fetch("https://api.clerk.com/v1/users", {
          method: "POST",
          headers: clerkHeaders,
          body: JSON.stringify({
            first_name: nameParts[0],
            last_name: nameParts.slice(1).join(" ") || "",
            email_address: [app.email],
            skip_legal_checks: true,
          }),
        });
        if (retryRes.ok) {
          clerkUser = await retryRes.json();
        } else {
          const err2 = await retryRes.json() as any;
          const msg = err2?.errors?.[0]?.long_message || errMsg || "Failed to create Clerk user";
          return res.status(400).json({ error: msg });
        }
      } else {
        return res.status(400).json({ error: errMsg || "Failed to create Clerk user" });
      }
    }
  }

  const { agent, existing } = await db.transaction(async tx => {
    const [application] = await tx.update(agentApplicationsTable)
      .set({ status: "approved", updatedAt: new Date() })
      .where(and(eq(agentApplicationsTable.id, id), eq(agentApplicationsTable.status, "pending"))).returning();
    if (!application) throw new RegistrationError("Application already processed", 409);
    await tx.insert(profilesTable).values({
      id: randomUUID(), clerkUserId: clerkUser.id, email: app.email, fullName: app.contactPerson, role: "agent",
    }).onConflictDoNothing({ target: profilesTable.clerkUserId });
    const [profile] = await tx.select().from(profilesTable)
      .where(eq(profilesTable.clerkUserId, clerkUser.id)).for("update");
    if (!profile || profile.accountStatus !== "active" || !["user", "agent"].includes(profile.role))
      throw new RegistrationError("Use an active customer account. Staff and administrator roles cannot be replaced.", 409);
    if (profile.role === "user") await tx.update(profilesTable)
      .set({ role: "agent", updatedAt: new Date() }).where(eq(profilesTable.id, profile.id));
    const existing = await tx.query.agentsTable.findFirst({ where: eq(agentsTable.userId, profile.id) });
    if (existing && existing.status !== "active") throw new RegistrationError("Review the existing agency status before approving.", 409);
    const agent = existing ?? (await tx.insert(agentsTable).values({
      id: randomUUID(), userId: profile.id, companyName: app.businessName, businessName: app.businessName,
      contactPerson: app.contactPerson, email: app.email, phone: app.phone,
      agentCode: "AG" + randomUUID().slice(0, 8).toUpperCase(),
      commissionRate: String(commissionRate), commissionType, status: "active",
    }).returning())[0];
    await tx.insert(agentWalletsTable).values({ id: randomUUID(), agentId: agent.id, balance: "0" }).onConflictDoNothing();
    return { agent, existing };
  });
  if (existing) return res.json({ agent, alreadyExisted: true, message: "Agent account already exists. Use the current sign-in method." });

  // Send approval notification email (fire-and-forget)
  setImmediate(() => {
    sendAgentApprovalEmail({
      agentName: app.contactPerson,
      businessName: app.businessName,
      email: app.email,
      loginEmail: app.email,
      agentCode: agent.agentCode || "",
      isExistingUser: usedExistingClerkUser,
    }).catch(() => {});
  });

    // Activity log
    try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "agent_approved", metadata: { actorName: _c.fullName, actorRole: _c.role, agentBusinessName: agent.businessName } }); } } catch (_) { /* non-blocking */ }

    return res.json({
      agent: { ...agent, walletBalance: 0 },
      message: usedExistingClerkUser
        ? "Agent account created using existing login. The agent can sign in with their current credentials."
        : "Account created. The agent can set up sign-in privately using their email.",
    });
  } catch (err: any) {
    if (err instanceof RegistrationError) return res.status(err.status).json({ error: err.message });
    console.error("[agent-approve] Account setup failed");
    return res.status(500).json({ error: "Failed to approve agent application" });
  }
});

router.put("/admin/agent-applications/:id/reject", async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body as { reason?: string };

    const [updated] = await db.update(agentApplicationsTable)
      .set({ status: "rejected", rejectionReason: reason || null, updatedAt: new Date() })
      .where(eq(agentApplicationsTable.id, id))
      .returning();
    if (!updated) return res.status(404).json({ error: "Application not found" });

    // Activity log
    try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "agent_rejected", metadata: { actorName: _c.fullName, actorRole: _c.role, applicationId: id, reason: reason || null } }); } } catch (_) { /* non-blocking */ }

    return res.json({ success: true });
  } catch (err: any) {
    console.error("[agent-reject] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to reject agent application" });
  }
});

// ── Direct Agent Creation ──────────────────────────────────────────────────────

router.post("/admin/agents/create", async (req, res) => {
  try {
    const { fullName, businessName, email, phone, commissionRate = 0, commissionType = "fixed" } = req.body;
    const rateError = commissionRateError(commissionType, commissionRate);
    if (rateError) return res.status(400).json({ error: rateError });
    if (![fullName, businessName, email, phone].every(v => typeof v === "string" && v.trim())) {
      return res.status(400).json({ error: "fullName, businessName, email, phone are required" });
    }

    // Check if email already exists in our DB — if agent was already fully created
    // (e.g. previous request succeeded server-side but client timed out), return
    // the existing agent data as a success response (idempotent retry).
    const existingProfile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.email, email) });
    if (existingProfile) {
      const existingAgent = await db.query.agentsTable.findFirst({ where: eq(agentsTable.userId, existingProfile.id) });
      if (existingAgent) {
        return res.status(200).json({
          agent: { ...existingAgent, commissionRate: Number(existingAgent.commissionRate), walletBalance: 0 },
          profile: existingProfile,
          message: "Agent account already exists (previous request completed successfully).",
          alreadyExisted: true,
        });
      }
      // Profile exists but no agent record — genuine duplicate email from a non-agent user
      return res.status(400).json({ error: "An account with this email address already exists (non-agent user)." });
    }

    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (!clerkSecretKey) return res.status(500).json({ error: "Clerk not configured" });

    const nameParts = fullName.trim().split(" ");
    const clerkHeaders = { Authorization: `Bearer ${clerkSecretKey}`, "Content-Type": "application/json" };

    // Attempt 1: create with password
    let clerkRes = await fetch("https://api.clerk.com/v1/users", {
      method: "POST",
      headers: clerkHeaders,
      body: JSON.stringify({
        first_name: nameParts[0],
        last_name: nameParts.slice(1).join(" ") || "",
        email_address: [email],
        password: randomUUID() + randomUUID(),
        skip_password_checks: true,
        skip_legal_checks: true,
      }),
    });

    // Attempt 2: if Clerk rejects the password field (e.g. password auth disabled),
    // retry without the password so the account is still created.
    if (!clerkRes.ok) {
      const errBody = await clerkRes.json() as any;
      const errCode: string = errBody?.errors?.[0]?.code ?? "";
      const isPasswordIssue = errCode.includes("password") || errCode.includes("form_password");
      if (isPasswordIssue) {
        clerkRes = await fetch("https://api.clerk.com/v1/users", {
          method: "POST",
          headers: clerkHeaders,
          body: JSON.stringify({
            first_name: nameParts[0],
            last_name: nameParts.slice(1).join(" ") || "",
            email_address: [email],
            skip_legal_checks: true,
          }),
        });
      }
      if (!clerkRes.ok) {
        const err2 = clerkRes.bodyUsed ? errBody : await clerkRes.json() as any;
        const msg = err2?.errors?.[0]?.long_message || err2?.errors?.[0]?.message || errBody?.errors?.[0]?.long_message || "Failed to create Clerk user";
        return res.status(400).json({ error: msg });
      }
    }

    const clerkUser = await clerkRes.json() as any;

    const agentCode = "AG" + randomUUID().slice(0, 8).toUpperCase();
    const { profile, agent } = await db.transaction(async tx => {
      // First sign-in may already have synced the Clerk identity.
      const [profile] = await tx.insert(profilesTable).values({
        id: randomUUID(), clerkUserId: clerkUser.id, email, fullName, role: "agent",
      }).onConflictDoUpdate({
        target: profilesTable.clerkUserId,
        set: { role: "agent", updatedAt: new Date() },
        setWhere: and(eq(profilesTable.role, "user"), eq(profilesTable.accountStatus, "active")),
      }).returning();
      if (!profile) throw new RegistrationError("Account changed. Refresh and check the agent list.", 409);
      const [agent] = await tx.insert(agentsTable).values({
        id: randomUUID(), userId: profile.id, companyName: businessName, businessName, contactPerson: fullName,
        email, phone, agentCode, commissionRate: String(commissionRate), commissionType, status: "active",
      }).returning();
      await tx.insert(agentWalletsTable).values({ id: randomUUID(), agentId: agent.id, balance: "0" });
      return { profile, agent };
    });

    // Send welcome email to directly created agent (fire-and-forget)
    setImmediate(() => {
      sendAgentApprovalEmail({
        agentName: fullName,
        businessName,
        email,
        loginEmail: email,
        agentCode,
        isExistingUser: false,
      }).catch(() => {});
    });

    return res.status(201).json({
      agent: { ...agent, commissionRate: Number(agent.commissionRate), walletBalance: 0 },
      profile,
      message: "Agent account created successfully.",
    });
  } catch (err: any) {
    if (err instanceof RegistrationError) return res.status(err.status).json({ error: err.message });
    console.error("[agents-create] Account creation failed");
    return res.status(500).json({ error: "Could not create the agent. Check the agent list before retrying." });
  }
});

// ── Agent Commission Update ───────────────────────────────────────────────────

router.put("/admin/agents/:id/commission", async (req, res) => {
  try {
    const { commissionRate, commissionType } = req.body as { commissionRate: number; commissionType: string };

    const rateError = commissionRateError(commissionType, commissionRate);
    if (rateError) return res.status(400).json({ error: rateError });

    const [agent] = await db.update(agentsTable)
      .set({ commissionRate: String(commissionRate), commissionType, updatedAt: new Date() })
      .where(eq(agentsTable.id, req.params.id))
      .returning();
    if (!agent) return res.status(404).json({ error: "Agent not found" });
    return res.json({ ...agent, commissionRate: Number(agent.commissionRate) });
  } catch (err: any) {
    console.error("[agent-commission-update] Error:", err);
    return res.status(500).json({ error: err.message || "Failed to update commission" });
  }
});

// ── Agent Status Update (suspend / unsuspend / block / unblock) ───────────────

router.put("/admin/agents/:id/status", async (req, res) => {
  const { status } = req.body as { status: string };
  const validStatuses = ["active", "suspended", "blocked"];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` });
  }

  const result = await changeAgentStatus(req.params.id, status as typeof agentsTable.$inferSelect.status);
  if ("error" in result) return res.status(result.code!).json({ error: result.error });
  const { agent: updated, previous: agent } = result;

  // Activity log
  try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "user_status_changed", metadata: { actorName: _c.fullName, actorRole: _c.role, targetName: agent.businessName, oldStatus: agent.status, newStatus: status } }); } } catch (_) { /* non-blocking */ }

  return res.json({
    ...updated,
    commissionRate: Number(updated.commissionRate),
    message: `Agent status updated to "${status}".`,
  });
});

// ── Delete Agent Account ──────────────────────────────────────────────────────

router.delete("/admin/agents/:id", async (req, res) => {
  let deletedAgent: typeof agentsTable.$inferSelect;
  try {
    deletedAgent = await db.transaction(async (tx) => {
      const lockedAgent = await assertAgentDeletableInTx(tx, req.params.id);
      if (!lockedAgent) {
        throw new AdminOperationError("Agent not found", 404);
      }

      await revokeAgentWalletApprovalsInTx(tx, lockedAgent.id);
      await tx.delete(adminOtpRequestsTable).where(eq(adminOtpRequestsTable.agentId, lockedAgent.id));
      await tx.delete(agentWalletsTable).where(eq(agentWalletsTable.agentId, lockedAgent.id));
      await tx.delete(agentPackageDiscountsTable).where(eq(agentPackageDiscountsTable.agentId, lockedAgent.id));
      await tx.delete(agentsTable).where(eq(agentsTable.id, lockedAgent.id));

      // Downgrade profile role back to user (keep the user's profile & Clerk login intact!)
      await tx.update(profilesTable)
        .set({ role: "user", updatedAt: new Date() })
        .where(eq(profilesTable.id, lockedAgent.userId));

      return lockedAgent;
    });
  } catch (err: any) {
    if (err instanceof AdminOperationError) {
      return res.status(err.status).json({ error: err.message });
    }
    const code = err?.cause?.code ?? err?.code;
    if (code === "23503") {
      return res.status(409).json({
        error: "Cannot delete this agent because financial or audit records reference it. Suspend the agent instead.",
      });
    }
    return res.status(500).json({ error: "Failed to delete agent: " + (err.message || "Unknown error") });
  }

  // Sync downgraded role to Clerk public_metadata (NEVER delete the Clerk login while keeping profiles row)
  const profile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, deletedAgent.userId) });
  if (profile?.clerkUserId && !profile.clerkUserId.startsWith("walkin-")) {
    const CLERK_SECRET = process.env.CLERK_SECRET_KEY;
    if (CLERK_SECRET) {
      setImmediate(async () => {
        try {
          await fetch(`https://api.clerk.com/v1/users/${profile.clerkUserId}`, {
            method: "PATCH",
            headers: { Authorization: `Bearer ${CLERK_SECRET}`, "Content-Type": "application/json" },
            body: JSON.stringify({ public_metadata: { role: "user" } }),
          });
        } catch (e) { /* best-effort */ }
      });
    }
  }

  return res.json({ message: "Agent account deleted successfully." });
});

// ── Delete Agent Application ──────────────────────────────────────────────────

router.delete("/admin/agent-applications/:id", async (req, res) => {
  const application = await db.query.agentApplicationsTable.findFirst({
    where: eq(agentApplicationsTable.id, req.params.id),
  });
  if (!application) return res.status(404).json({ error: "Application not found" });

  await db.delete(agentApplicationsTable).where(eq(agentApplicationsTable.id, req.params.id));
  return res.json({ message: "Application deleted successfully." });
});

// ── Secure Wallet Top-Up ──────────────────────────────────────────────────────

router.post("/admin/agents/:id/wallet/topup", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const adminProfile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
  if (!adminProfile) return res.status(404).json({ error: "Admin profile not found" });

  // SECURITY: Only super_admin can perform wallet top-ups directly
  if (adminProfile.role !== "super_admin") {
    return res.status(403).json({ error: "Only Super Admin can perform wallet top-ups" });
  }

  const { amount, idempotencyKey } = req.body as { amount: number; idempotencyKey: string };
  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 999_999_999_999.99 ||
    !/^\d+(\.\d{1,2})?$/.test(String(amount))
  ) {
    return res.status(400).json({ error: "Valid positive amount (up to 2 decimal places) is required" });
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    return res.status(400).json({ error: "idempotencyKey is required" });
  }

  const agentId = req.params.id;
  const agent = await db.query.agentsTable.findFirst({ where: eq(agentsTable.id, agentId) });
  if (!agent) return res.status(404).json({ error: "Agent not found" });

  let finalBalance = 0;

  try {
    // SECURITY: Wrap all mutations in a single DB transaction.
    await db.transaction(async (tx) => {
      // Serialize first-time wallet creation + updates on the agent row
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_wallet:${agentId}`}, 0))`);
      // 1. Lock the wallet row to prevent concurrent modifications
      const lockResult = await tx.execute(
        sql`SELECT * FROM agent_wallets WHERE agent_id = ${agentId} FOR UPDATE`
      );
      const existingWallet = (lockResult as any).rows?.[0] ?? (Array.isArray(lockResult) ? lockResult[0] : null);

      let wallet;
      if (!existingWallet) {
        const [w] = await tx.insert(agentWalletsTable).values({
          id: randomUUID(),
          agentId,
          balance: amount.toFixed(2),
        }).returning();
        wallet = w;
      } else {
        const [w] = await tx.update(agentWalletsTable)
          .set({ balance: sql`balance + ${amount.toFixed(2)}::numeric`, updatedAt: new Date() })
          .where(eq(agentWalletsTable.agentId, agentId))
          .returning();
        wallet = w;
      }

      // 2. Record transaction using idempotencyKey as reference.
      // If the idempotencyKey was already used, this insert will throw a unique constraint error,
      // rolling back the transaction and preventing double top-up.
      await tx.insert(walletTransactionsTable).values({
        id: randomUUID(),
        agentId,
        amount: amount.toFixed(2),
        type: "topup",
        reference: `TOPUP-${idempotencyKey.trim()}`,
        description: `Top-up by Super Admin (${adminProfile.fullName})`,
      });

      // 3. Log audit activity
      await tx.insert(userActivityTable).values({
        id: randomUUID(),
        userId: adminProfile.id,
        eventType: "wallet_topup",
        metadata: {
          agentId,
          agentName: agent.businessName || agentId,
          amount,
          idempotencyKey: idempotencyKey.trim(),
        },
      });

      finalBalance = Number(wallet?.balance || 0);
    });
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23505" || String(err?.message || "").includes("unique constraint")) {
      return res.status(409).json({ error: "This top-up has already been processed (duplicate request)" });
    }
    console.error("Wallet topup error:", err);
    return res.status(500).json({ error: "Failed to process wallet top-up" });
  }

  return res.json({
    success: true,
    newBalance: finalBalance,
    message: `₦${amount.toLocaleString()} added to agent wallet successfully.`,
  });
});

// ── Agent Wallet Deduction (admin) ────────────────────────────────────────────

router.post("/admin/agents/:id/wallet/deduct", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const adminProfile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
  if (!adminProfile) return res.status(404).json({ error: "Admin profile not found" });

  // Only super_admin can perform wallet deductions
  if (adminProfile.role !== "super_admin") {
    return res.status(403).json({ error: "Only Super Admin can perform wallet deductions" });
  }

  const { amount, reason, idempotencyKey } = req.body as { amount: number; reason: string; idempotencyKey: string };
  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 999_999_999_999.99 ||
    !/^\d+(\.\d{1,2})?$/.test(String(amount))
  ) {
    return res.status(400).json({ error: "Valid positive amount (up to 2 decimal places) is required" });
  }
  if (!reason || typeof reason !== "string" || !reason.trim()) return res.status(400).json({ error: "A reason for the deduction is required" });
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) return res.status(400).json({ error: "idempotencyKey is required" });

  const agentId = req.params.id;
  const agent = await db.query.agentsTable.findFirst({ where: eq(agentsTable.id, agentId) });
  if (!agent) return res.status(404).json({ error: "Agent not found" });

  let finalBalance = 0;

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_wallet:${agentId}`}, 0))`);
      // Lock the wallet row to prevent concurrent modifications
      const lockResult = await tx.execute(
        sql`SELECT * FROM agent_wallets WHERE agent_id = ${agentId} FOR UPDATE`
      );
      const walletRow = (lockResult as any).rows?.[0] ?? (Array.isArray(lockResult) ? lockResult[0] : null);
      if (!walletRow) throw new Error("Wallet not found for this agent");

      const currentBalanceKobo = Math.round(Number((walletRow as any).balance) * 100);
      const deductKobo = Math.round(amount * 100);
      if (currentBalanceKobo < deductKobo) {
        throw new Error(`Insufficient balance. Available: ₦${(currentBalanceKobo / 100).toLocaleString()}, Requested deduction: ₦${amount.toLocaleString()}`);
      }

      // Deduct from wallet
      const [wallet] = await tx.update(agentWalletsTable)
        .set({ balance: sql`balance - ${amount.toFixed(2)}::numeric`, updatedAt: new Date() })
        .where(eq(agentWalletsTable.agentId, agentId))
        .returning();

      // Record transaction (idempotency via unique reference)
      await tx.insert(walletTransactionsTable).values({
        id: randomUUID(),
        agentId,
        amount: (-amount).toFixed(2),
        type: "deduction",
        reference: `DEDUCT-${idempotencyKey.trim()}`,
        description: `Deducted by Admin (${adminProfile.fullName}): ${reason.trim()}`,
      });

      // Log audit activity
      await tx.insert(userActivityTable).values({
        id: randomUUID(),
        userId: adminProfile.id,
        eventType: "wallet_deduction",
        metadata: {
          agentId,
          agentName: agent.businessName || agentId,
          amount,
          reason: reason.trim(),
          idempotencyKey: idempotencyKey.trim(),
        },
      });

      finalBalance = Number(wallet?.balance || 0);
    });
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23505" || String(err?.message || "").includes("unique constraint")) {
      return res.status(409).json({ error: "This deduction has already been processed (duplicate request)" });
    }
    console.error("Wallet deduction error:", err);
    return res.status(400).json({ error: err.message || "Failed to process wallet deduction" });
  }

  return res.json({
    success: true,
    newBalance: finalBalance,
    message: `₦${amount.toLocaleString()} deducted from agent wallet successfully.`,
  });
});

// ── Agent Transactions (admin view) ───────────────────────────────────────────

router.get("/admin/agents/:id/transactions", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const callerProfile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
  if (!callerProfile) return res.status(404).json({ error: "Profile not found" });
  if (!["admin", "super_admin", "staff"].includes(callerProfile.role)) {
    return res.status(403).json({ error: "Admin access required" });
  }

  const agentId = req.params.id;
  const { limit = "50", offset = "0" } = req.query as Record<string, string>;
  const pLimit = Math.min(Math.max(1, parseInt(limit) || 50), 200);
  const pOffset = Math.max(0, parseInt(offset) || 0);

  const wallet = await db.query.agentWalletsTable.findFirst({ where: eq(agentWalletsTable.agentId, agentId) });

  const [transactions, [{ count }]] = await Promise.all([
    db.select().from(walletTransactionsTable)
      .where(eq(walletTransactionsTable.agentId, agentId))
      .orderBy(desc(walletTransactionsTable.createdAt))
      .limit(pLimit)
      .offset(pOffset),
    db.select({ count: sql<number>`count(*)::int` })
      .from(walletTransactionsTable)
      .where(eq(walletTransactionsTable.agentId, agentId)),
  ]);

  // Also get commission totals (excluding cancelled commissions)
  const commissions = await db.select({
    totalAmount: sql<number>`COALESCE(SUM(CASE WHEN status <> 'cancelled' THEN amount::numeric ELSE 0 END), 0)`,
    paidAmount: sql<number>`COALESCE(SUM(CASE WHEN status = 'paid' THEN amount::numeric ELSE 0 END), 0)`,
    pendingAmount: sql<number>`COALESCE(SUM(CASE WHEN status = 'pending' THEN amount::numeric ELSE 0 END), 0)`,
  }).from(commissionsTable).where(eq(commissionsTable.agentId, agentId));

  return res.json({
    balance: Number(wallet?.balance || 0),
    transactions: transactions.map(t => ({ ...t, amount: Number(t.amount) })),
    total: count,
    totalPages: Math.ceil(count / pLimit),
    commissionSummary: {
      total: Number(commissions[0]?.totalAmount || 0),
      paid: Number(commissions[0]?.paidAmount || 0),
      pending: Number(commissions[0]?.pendingAmount || 0),
    },
  });
});



router.get("/admin/agents/:id/package-discounts", async (req, res) => {
  const discounts = await db.query.agentPackageDiscountsTable.findMany({
    where: eq(agentPackageDiscountsTable.agentId, req.params.id),
  });
  const packages = await db.query.packagesTable.findMany();
  const pkgMap = Object.fromEntries(packages.map(p => [p.id, p]));

  return res.json({
    discounts: discounts.map(d => ({
      ...d,
      discountValue: Number(d.discountValue),
      package: pkgMap[d.packageId] ? { id: pkgMap[d.packageId].id, name: pkgMap[d.packageId].name, price: Number(pkgMap[d.packageId].price) } : null,
    })),
  });
});

router.put("/admin/agents/:id/package-discounts/:packageId", async (req, res) => {
  const { discountType, discountValue } = req.body as { discountType: string; discountValue: number };
  if (!discountType || discountValue == null) return res.status(400).json({ error: "discountType and discountValue are required" });

  // BUG FIX #5: Comprehensive discount validation
  if (!['percentage', 'fixed'].includes(discountType)) {
    return res.status(400).json({ error: "discountType must be 'percentage' or 'fixed'" });
  }
  if (typeof discountValue !== 'number' || isNaN(discountValue) || discountValue <= 0) {
    return res.status(400).json({ error: "discountValue must be a positive number" });
  }
  if (discountType === 'percentage' && discountValue > 100) {
    return res.status(400).json({ error: "Percentage discount cannot exceed 100%" });
  }

  // Verify agent and package exist
  const agent = await db.query.agentsTable.findFirst({ where: eq(agentsTable.id, req.params.id) });
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  const pkg = await db.query.packagesTable.findFirst({ where: eq(packagesTable.id, req.params.packageId) });
  if (!pkg) return res.status(404).json({ error: "Package not found" });

  if (discountType === 'fixed' && discountValue > Number(pkg.price)) {
    return res.status(400).json({ error: `Fixed discount ₦${discountValue.toLocaleString()} exceeds package price ₦${Number(pkg.price).toLocaleString()}` });
  }

  // BUG FIX #6: Wrap upsert in a transaction with row-level locking to
  // prevent race conditions where two concurrent requests both see "not exists"
  // and both insert, creating duplicate discount rows.
  let discount: any;
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_pkg_discount:${req.params.id}:${req.params.packageId}`}, 0))`
    );
    const existing = await tx.query.agentPackageDiscountsTable.findFirst({
      where: and(
        eq(agentPackageDiscountsTable.agentId, req.params.id),
        eq(agentPackageDiscountsTable.packageId, req.params.packageId),
      ),
    });

    if (existing) {
      const [d] = await tx.update(agentPackageDiscountsTable)
        .set({ discountType, discountValue: String(discountValue), updatedAt: new Date() })
        .where(eq(agentPackageDiscountsTable.id, existing.id))
        .returning();
      discount = d;
    } else {
      const [d] = await tx.insert(agentPackageDiscountsTable).values({
        id: randomUUID(),
        agentId: req.params.id,
        packageId: req.params.packageId,
        discountType,
        discountValue: String(discountValue),
      }).returning();
      discount = d;
    }
  });

  // Activity log
  try { const { userId: _clk } = getAuth(req); if (_clk) { const _c = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, _clk) }); if (_c) await db.insert(userActivityTable).values({ id: randomUUID(), userId: _c.id, eventType: "agent_discount_applied", metadata: { actorName: _c.fullName, actorRole: _c.role, agentName: agent.businessName, packageName: pkg.name, discountType, discountValue } }); } } catch (_) { /* non-blocking */ }

  return res.json({ ...discount, discountValue: Number(discount.discountValue) });
});

router.delete("/admin/agents/:id/package-discounts/:packageId", async (req, res) => {
  await db.delete(agentPackageDiscountsTable)
    .where(and(
      eq(agentPackageDiscountsTable.agentId, req.params.id),
      eq(agentPackageDiscountsTable.packageId, req.params.packageId),
    ));
  return res.json({ success: true });
});

export default router;
