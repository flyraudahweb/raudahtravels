import { canRetryNotice, packageNoticesReady } from "../services/payments/packageNotices";
import { trackDelivery } from "../services/channels/deliveryStatus";
import { TwilioWhatsAppAdapter } from "../services/channels/TwilioWhatsAppAdapter";
import { workers } from "../services/workerActivity";
import { passportValidity } from "../services/registration/passportValidity";
import { holdNotice, inventoryLine } from "../services/payments/holdTiming";
import { getRegistrationConfig, resolveWhatsAppProvider } from "../services/registration/config";
import { Router, type Request, type Response, type NextFunction } from "express";
import { getAuth } from "@clerk/express";
import { registrationDb as db, registrationTransaction } from "../services/registration/database";
import { approveSchema, reviewFieldsSchema, rejectSchema, extractionFields } from "../services/registration/validation";
import { enqueueReply, rowsOf, sanitizeQueueError } from "../services/channels/ChannelQueue";
import { getActiveWhatsAppAdapter } from "../services/channels/WhatsAppAdapter";
import { TelegramAdapter } from "../services/channels/TelegramAdapter";
import { purgeRetainedMedia } from "../services/registration/RetentionService";
import { randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import {
  profilesTable, staffPermissionsTable, userActivityTable, bookingsTable, packagesTable, packageDatesTable,
  agentsTable, walletApprovalsTable, visaApplicationsTable,
  aiRegistrationSessionsTable, aiRegistrationMessagesTable, aiRegistrationSubmissionsTable,
  aiRegistrationAuditTable, aiChannelLinksTable,
} from "@workspace/db";
import { eq, and, desc, ilike, sql, or, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { createBooking, RegistrationError } from "../services/registration/RegistrationService";
import { detectPilgrimTypeFromDob } from "../services/registration/pricing";
import { parseBookingSpecialRequestSnapshots } from "../services/specialRequests";
import { hasStaffGrant } from "../lib/bookingAccess";
import { ownsPrivateDocument } from "../lib/privateDocuments";
import { detectDuplicate, lookupPassportRegistrationHistory } from "../services/registration/DuplicateDetectionService";
import { extractPassport } from "../services/passport/PassportExtractionService";
import { getFromR2 } from "../lib/r2";
import {
  ChannelPaystackError,
  createChannelPaystackPaymentLink,
  getLatestBookingPaymentLinks,
  type ChannelPaystackCheckout,
} from "../services/payments/channelPaystack";
import { packageBalanceKobo } from "../services/payments/packagePaystack";
import {
  enqueueChannelPaymentLink,
  notifyAgentWalletRequest,
} from "../services/payments/channelNotifications";
import {
  WalletApprovalError,
  approvalSnapshot,
  requestedWallet,
  requestBookingWalletApproval,
  getBookingWalletApprovalSummaries,
} from "../services/payments/walletApprovals";
import {
  BroadcastError,
  listBroadcastPackages,
  previewPackageBroadcast,
  sendPackageBroadcast,
  listPackageBroadcastHistory,
} from "../services/channels/PackageBroadcastService";


const router = Router();

/* ── Admin + permission guard — applied to every route in this file ─────── */

// One flat permission key, matching every other admin page's single-key
// convention (see artifacts/raudah-travels/src/pages/admin/AdminStaff.tsx
// PAGE_PERMISSIONS) — this system has no precedent for splitting a page into
// separate "review" vs "approve" grants, so review and approve share a key.
const AI_REGISTRATIONS_PERMISSION = "ai_registrations";

function requireAiRegistrationAccess() {
  return async (req: Request, res: Response, next: NextFunction) => {
    const { userId: clerkUserId } = getAuth(req);
    if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

    const profile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
    if (!profile) return res.status(404).json({ error: "Profile not found" });
    if (profile.accountStatus !== "active") return res.status(403).json({ error: "Account is not active" });
    if (!["admin", "super_admin", "staff"].includes(profile.role)) {
      return res.status(403).json({ error: "Admin access required" });
    }
    if (profile.role === "super_admin" || profile.role === "admin") {
      (req as any).staffProfile = profile;
      return next();
    }

    const grant = await db.query.staffPermissionsTable.findFirst({
      where: and(eq(staffPermissionsTable.userId, profile.id), eq(staffPermissionsTable.permission, AI_REGISTRATIONS_PERMISSION)),
    });
    if (!grant) return res.status(403).json({ error: `Missing permission: ${AI_REGISTRATIONS_PERMISSION}` });

    (req as any).staffProfile = profile;
    return next();
  };
}

/* ── GET /admin/ai-registrations — list with filters ────────────────────── */

router.get(
  "/admin/ai-registrations",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const { status, channel, duplicateStatus, spotCheck, q, page: pageStr = "1", limit: limitStr = "20" } = req.query as Record<string, string>;
    if ((status && !["pending_review", "approved", "rejected"].includes(status)) || (channel && !["whatsapp", "telegram"].includes(channel)) ||
      (duplicateStatus && !["duplicate_confirmed", "possible_duplicate", "no_duplicate_detected"].includes(duplicateStatus)) ||
      (spotCheck && !["pending"].includes(spotCheck)) ||
      (q && (typeof q !== "string" || q.length > 200))) {
      return res.status(400).json({ error: "Invalid list filters" });
    }
    const page = Math.max(1, Math.min(100000, parseInt(pageStr) || 1));
    const limit = Math.min(100, Math.max(1, parseInt(limitStr) || 20));

    const conditions: any[] = [];
    if (status) conditions.push(eq(aiRegistrationSubmissionsTable.status, status as any));
    if (duplicateStatus) conditions.push(eq(aiRegistrationSubmissionsTable.duplicateStatus, duplicateStatus as any));
    if (spotCheck === "pending") {
      conditions.push(
        sql`(${aiRegistrationSubmissionsTable.snapshot}->>'needsPassportSpotCheck') = 'true' AND (${aiRegistrationSubmissionsTable.snapshot}->>'passportSpotCheckedAt') IS NULL`,
      );
    }

    const rows = await db
      .select({
        submission: aiRegistrationSubmissionsTable,
        session: aiRegistrationSessionsTable,
      })
      .from(aiRegistrationSubmissionsTable)
      .innerJoin(aiRegistrationSessionsTable, eq(aiRegistrationSubmissionsTable.sessionId, aiRegistrationSessionsTable.id))
      .where(
        and(
          ...conditions,
          channel ? eq(aiRegistrationSessionsTable.channel, channel as any) : undefined,
          q ? or(ilike(aiRegistrationSessionsTable.displayName, `%${q}%`),
            sql`COALESCE(${aiRegistrationSubmissionsTable.reviewData}->>'fullName', ${aiRegistrationSubmissionsTable.snapshot}->>'fullName') ILIKE ${`%${q}%`}`,
            sql`${aiRegistrationSubmissionsTable.snapshot}->>'phone' ILIKE ${`%${q}%`}`) : undefined,
        ),
      )
      .orderBy(desc(aiRegistrationSubmissionsTable.createdAt))
      .limit(limit)
      .offset((page - 1) * limit);

    const [{ count }] = await db
      .select({ count: sql<number>`count(*)` })
      .from(aiRegistrationSubmissionsTable)
      .innerJoin(aiRegistrationSessionsTable, eq(aiRegistrationSubmissionsTable.sessionId, aiRegistrationSessionsTable.id))
      .where(
        and(
          ...conditions,
          channel ? eq(aiRegistrationSessionsTable.channel, channel as any) : undefined,
          q ? or(ilike(aiRegistrationSessionsTable.displayName, `%${q}%`),
            sql`COALESCE(${aiRegistrationSubmissionsTable.reviewData}->>'fullName', ${aiRegistrationSubmissionsTable.snapshot}->>'fullName') ILIKE ${`%${q}%`}`,
            sql`${aiRegistrationSubmissionsTable.snapshot}->>'phone' ILIKE ${`%${q}%`}`) : undefined,
        ),
      );

    const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
    const canChargeWallet = await canStaffChargeWallet(staffProfile);
    const bookingIds = rows
      .map((r) => r.submission.bookingId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const [bookingRows, paymentLinks, walletApprovalsMap, visaMap] = await Promise.all([
      bookingIds.length
        ? db
            .select({
              id: bookingsTable.id,
              reference: bookingsTable.reference,
              status: bookingsTable.status,
              totalPrice: bookingsTable.totalPrice,
              amountPaid: bookingsTable.amountPaid,
              packageId: bookingsTable.packageId,
              agentId: bookingsTable.agentId,
              registeredByStaffId: bookingsTable.registeredByStaffId,
              passportStatus: bookingsTable.passportStatus,
              passportStatusNotes: bookingsTable.passportStatusNotes,
              passportStatusUpdatedAt: bookingsTable.passportStatusUpdatedAt,
              visaNumber: bookingsTable.visaNumber,
              roomPreference: bookingsTable.roomPreference,
              specialRequests: bookingsTable.specialRequests,
              specialRequestAddons: bookingsTable.specialRequestAddons,
              specialRequestTotal: bookingsTable.specialRequestTotal,
              customData: bookingsTable.customData,
              isArchived: bookingsTable.isArchived,
            })
            .from(bookingsTable)
            .where(inArray(bookingsTable.id, bookingIds))
        : Promise.resolve([]),
      getLatestBookingPaymentLinks(bookingIds).catch(() => new Map()),
      bookingIds.length
        ? getBookingWalletApprovalSummaries(bookingIds, staffProfile.id, canChargeWallet).catch(() => new Map())
        : Promise.resolve(new Map()),
      fetchLatestVisaMap(bookingIds).catch(() => new Map()),
    ]);
    const packageIds = [
      ...new Set(
        [
          ...bookingRows.map((b) => b.packageId),
          ...rows.map((r) => {
            const rd = (r.submission.reviewData as Record<string, unknown> | null) || {};
            const sn = (r.submission.snapshot as Record<string, unknown> | null) || {};
            return String(rd.packageId || sn.packageId || "");
          }),
        ].filter(Boolean),
      ),
    ];
    const agentIds = [
      ...bookingRows.map((b) => b.agentId),
      ...rows.map((r) =>
        resolveSubmissionAgentId(
          r.submission.reviewData as Record<string, unknown> | null,
          r.submission.snapshot as Record<string, unknown> | null,
        ),
      ),
    ];
    const [packageRows, agentMap] = await Promise.all([
      packageIds.length
        ? db
            .select({ id: packagesTable.id, name: packagesTable.name })
            .from(packagesTable)
            .where(inArray(packagesTable.id, packageIds))
        : Promise.resolve([]),
      fetchActiveAgentMap(agentIds),
    ]);
    const packageNameMap = new Map(packageRows.map((p) => [p.id, p.name]));
    const bookingMap = new Map(
      bookingRows.map((b) => [
        b.id,
        summarizeBooking(
          b,
          packageNameMap.get(b.packageId) ?? null,
          b.agentId ? (agentMap.get(b.agentId) ?? null) : null,
          visaMap.get(b.id) ?? null,
        ),
      ]),
    );

    return res.json({
      submissions: rows.map((r) => {
        const snap = (r.submission.snapshot as Record<string, unknown>) || {};
        const rev = (r.submission.reviewData as Record<string, unknown> | null) || {};
        const bookingId = r.submission.bookingId;
        const bookingSummary = bookingId ? (bookingMap.get(bookingId) ?? null) : null;
        const pkgId = String(bookingSummary?.packageId || rev.packageId || snap.packageId || "");
        const submissionAgentId = resolveSubmissionAgentId(rev, snap);
        const effectiveAgentId = bookingSummary?.agentId ?? submissionAgentId;
        const resolvedAgent = effectiveAgentId ? (agentMap.get(effectiveAgentId) ?? null) : null;
        const snapAgentId = typeof snap.agentId === "string" && snap.agentId.trim() ? snap.agentId.trim() : null;
        const fallbackSnapAgentName =
          typeof snap.agentName === "string" && snap.agentName.trim() && effectiveAgentId === snapAgentId
            ? snap.agentName.trim()
            : null;
        const resolvedAgentName =
          bookingSummary?.agentName ??
          agentDisplayName(resolvedAgent) ??
          fallbackSnapAgentName;
        return {
          ...r.submission,
          channel: r.session.channel,
          displayName: r.session.displayName,
          phone: r.session.phone,
          actorRole: typeof snap.actorRole === "string" ? snap.actorRole : "user",
          actorName: typeof snap.actorName === "string" ? snap.actorName : null,
          agentId: effectiveAgentId,
          agentName: resolvedAgentName,
          packageName: pkgId ? (packageNameMap.get(pkgId) ?? null) : null,
          autoApproved: snap.autoApproved === true,
          agentInstantBooked: snap.agentInstantBooked === true,
          needsPassportSpotCheck: snap.needsPassportSpotCheck === true && !snap.passportSpotCheckedAt,
          passportSpotCheckedAt: typeof snap.passportSpotCheckedAt === "string" ? snap.passportSpotCheckedAt : null,
          autoApproveFallbackReason:
            typeof snap.autoApproveFallbackReason === "string" ? snap.autoApproveFallbackReason : null,
          booking: bookingSummary,
          activePaymentLink: bookingId ? (paymentLinks.get(bookingId) ?? null) : null,
          walletApproval: bookingId ? (walletApprovalsMap.get(bookingId) ?? null) : null,
        };
      }),
      total: Number(count),
      page,
      limit,
    });
  },
);

/* ── GET /admin/ai-registrations/:id — detail ────────────────────────────── */

router.get(
  "/admin/ai-registrations/stats",
  requireAiRegistrationAccess() as any,
  async (_req, res) => {
    const byStatus = await db
      .select({ status: aiRegistrationSubmissionsTable.status, count: sql<number>`count(*)` })
      .from(aiRegistrationSubmissionsTable)
      .groupBy(aiRegistrationSubmissionsTable.status);

    const byChannel = await db
      .select({ channel: aiRegistrationSessionsTable.channel, count: sql<number>`count(*)` })
      .from(aiRegistrationSessionsTable)
      .groupBy(aiRegistrationSessionsTable.channel);

    const byProvider = await db
      .select({ provider: aiRegistrationSubmissionsTable.extractionProvider, count: sql<number>`count(*)` })
      .from(aiRegistrationSubmissionsTable)
      .groupBy(aiRegistrationSubmissionsTable.extractionProvider);

    const byDuplicateStatus = await db
      .select({ duplicateStatus: aiRegistrationSubmissionsTable.duplicateStatus, count: sql<number>`count(*)` })
      .from(aiRegistrationSubmissionsTable)
      .groupBy(aiRegistrationSubmissionsTable.duplicateStatus);

    const [{ fallbackCount }] = await db
      .select({ fallbackCount: sql<number>`count(*)` })
      .from(aiRegistrationSessionsTable)
      .where(eq(aiRegistrationSessionsTable.fallbackTriggered, true));

    const [{ needsSpotCheck }] = await db
      .select({ needsSpotCheck: sql<number>`count(*)` })
      .from(aiRegistrationSubmissionsTable)
      .where(
        and(
          eq(aiRegistrationSubmissionsTable.status, "approved"),
          sql`(${aiRegistrationSubmissionsTable.snapshot}->>'needsPassportSpotCheck') = 'true' AND (${aiRegistrationSubmissionsTable.snapshot}->>'passportSpotCheckedAt') IS NULL`,
        ),
      );

    const [convStats] = rowsOf<{
      active: number;
      needs_assistance: number;
      human_takeover: number;
      failed_jobs: number;
    }>(await db.execute(sql`
      WITH latest_sessions AS (
        SELECT DISTINCT ON (s.channel, s.channel_user_id)
          s.status,
          s.needs_assistance,
          s.human_takeover
        FROM ai_registration_sessions s
        ORDER BY s.channel, s.channel_user_id, s.created_at DESC, s.id DESC
      )
      SELECT
        (SELECT count(*) FILTER (WHERE status IN ('collecting', 'ready_for_review', 'pending_review'))::int FROM latest_sessions) AS active,
        (SELECT count(*) FILTER (WHERE needs_assistance = true)::int FROM latest_sessions) AS needs_assistance,
        (SELECT count(*) FILTER (WHERE human_takeover = true)::int FROM latest_sessions) AS human_takeover,
        (SELECT count(*)::int FROM ai_registration_jobs WHERE status = 'failed' AND COALESCE(dedupe_key, '') NOT LIKE 'broadcast:%') AS failed_jobs
    `));

    return res.json({
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.count)])),
      byChannel: Object.fromEntries(byChannel.map((r) => [r.channel, Number(r.count)])),
      byProvider: Object.fromEntries(byProvider.map((r) => [r.provider ?? "none", Number(r.count)])),
      byDuplicateStatus: Object.fromEntries(byDuplicateStatus.map((r) => [r.duplicateStatus ?? "none", Number(r.count)])),
      geminiFallbackCount: Number(fallbackCount),
      needsSpotCheck: Number(needsSpotCheck),
      conversations: {
        active: Number(convStats?.active ?? 0),
        needsAssistance: Number(convStats?.needs_assistance ?? 0),
        humanTakeover: Number(convStats?.human_takeover ?? 0),
        failedJobs: Number(convStats?.failed_jobs ?? 0),
      },
      queue: rowsOf(await db.execute(sql`SELECT direction, status, count(*)::int AS count, min(created_at) AS oldest FROM ai_registration_jobs GROUP BY direction, status`)),
      extraction: rowsOf(await db.execute(sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE extraction_provider IS NOT NULL)::int AS succeeded FROM ai_registration_submissions`))[0],
    });
  },
);

router.post("/admin/ai-registrations/purge", requireAiRegistrationAccess() as any, async (_req, res) => {
  const purged = await purgeRetainedMedia();
  return res.json({ purged });
});

router.post(
  "/admin/ai-registrations/:id/spot-check",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
    });
    if (!submission) return res.status(404).json({ error: "Submission not found" });
    if (submission.status !== "approved") {
      return res.status(409).json({ error: "Only approved submissions can be marked as passport spot-checked." });
    }
    const existingSnap =
      submission.snapshot && typeof submission.snapshot === "object" && !Array.isArray(submission.snapshot)
        ? (submission.snapshot as Record<string, unknown>)
        : {};
    const checkedAt = new Date().toISOString();
    const [updated] = await db
      .update(aiRegistrationSubmissionsTable)
      .set({
        snapshot: {
          ...existingSnap,
          needsPassportSpotCheck: false,
          passportSpotCheckedAt: checkedAt,
          passportSpotCheckedBy: staffProfile.id,
        },
        updatedAt: new Date(),
      })
      .where(eq(aiRegistrationSubmissionsTable.id, submission.id))
      .returning();

    await db.insert(aiRegistrationAuditTable).values({
      id: randomUUID(),
      sessionId: submission.sessionId,
      submissionId: submission.id,
      event: "passport_spot_checked",
      actor: `staff:${staffProfile.id}`,
      metadata: { bookingId: submission.bookingId, checkedAt },
    });
    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: staffProfile.id,
      eventType: "ai_registration_passport_spot_checked",
      bookingId: submission.bookingId,
      metadata: { submissionId: submission.id },
    });

    return res.json({
      verified: true,
      passportSpotCheckedAt: checkedAt,
      submissionId: updated?.id ?? submission.id,
    });
  },
);
router.post("/admin/ai-registrations/notices/:id/retry", requireAiRegistrationAccess() as any, async (req, res) => {
  const profile = (req as any).staffProfile;
  if (!["admin", "super_admin"].includes(profile.role)) return res.sendStatus(403);
  const id = req.params.id;
  if (!/^[1-9]\d{0,17}$/.test(id)) return res.sendStatus(400);
  if (process.env.PACKAGE_NOTICES === "off" || !(await packageNoticesReady())) return res.sendStatus(409);
  const queued = await registrationTransaction(async () => {
    const rows = rowsOf(await db.execute(sql`UPDATE package_notices SET outcome=NULL,
      finished_at=NULL, available_at=now() WHERE id=${id} AND outcome='failed'
      AND attempts=4 AND ${canRetryNotice} RETURNING id`));
    if (!rows.length) return false;
    await db.insert(userActivityTable).values({
      id: randomUUID(), userId: profile.id, eventType: "package_notice_retry", metadata: { noticeId: id },
    });
    return true;
  });
  if (!queued) return res.sendStatus(409);
  workers.wakeMaintenance();
  return res.json({ queued });
});
router.get("/admin/ai-registrations/jobs", requireAiRegistrationAccess() as any, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const notices = ["admin", "super_admin"].includes((req as any).staffProfile.role)
    && process.env.PACKAGE_NOTICES !== "off" && await packageNoticesReady()
    ? rowsOf(await db.execute(sql`SELECT n.id::text, n.kind, b.reference, n.attempts, n.retryable
        FROM (SELECT *, (attempts=4 AND ${canRetryNotice}) AS retryable FROM package_notices
          WHERE outcome='failed' AND created_at > now()-interval '30 days'
          ORDER BY finished_at DESC LIMIT 50) n JOIN bookings b ON b.id=n.booking_id
        ORDER BY n.finished_at DESC`))
    : [];
  return res.json({ notices, jobs: rowsOf(await db.execute(sql`SELECT id, direction, channel, attempts, created_at, last_error, payload <> '{}'::jsonb AS retryable FROM ai_registration_jobs WHERE status = 'failed' AND COALESCE(dedupe_key, '') NOT LIKE 'broadcast:%' ORDER BY created_at LIMIT 100`)) });
});
router.post("/admin/ai-registrations/jobs/:jobId/skip", requireAiRegistrationAccess() as any, async (req, res) => {
  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "A reason is required" });
  const skipped = await registrationTransaction(async () => {
    const rows = rowsOf(await db.execute(sql`UPDATE ai_registration_jobs SET status = 'completed', payload = '{}'::jsonb,
      completed_at = now(), last_error = 'Skipped by staff' WHERE id = ${req.params.jobId} AND status = 'failed' RETURNING id`));
    if (!rows.length) return false;
    await db.insert(userActivityTable).values({ id: randomUUID(), userId: (req as any).staffProfile.id,
      eventType: "ai_registration_job_skipped", metadata: { jobId: req.params.jobId, reason: parsed.data.reason } });
    return true;
  });
  if (skipped) workers.wakeChat();
  return res.status(skipped ? 200 : 409).json({ skipped });
});
router.post("/admin/ai-registrations/jobs/:jobId/retry", requireAiRegistrationAccess() as any, async (req, res) => {
  const rows = rowsOf(await db.execute(sql`UPDATE ai_registration_jobs SET status = 'pending', attempts = 0, available_at = now(), last_error = NULL
    WHERE id = ${req.params.jobId} AND status = 'failed' AND payload <> '{}'::jsonb RETURNING id`));
  if (!rows.length) return res.status(409).json({ error: "Job is not retryable" });
  workers.wakeChat();
  return res.json({ retried: true });
});

/* ── Live Conversations & Human Assistance Inbox (mounted BEFORE /:id) ──── */

const staffReplySchema = z.object({
  text: z.string().trim().min(1, "Reply message cannot be empty").max(1500, "Reply message must be 1500 characters or less"),
  pauseBot: z.boolean().default(true),
});

const updateAssistanceSchema = z.object({
  needsAssistance: z.boolean().optional(),
  humanTakeover: z.boolean().optional(),
  assignedStaffId: z.string().trim().min(1).nullable().optional(),
  assistanceReason: z.string().trim().max(300).nullable().optional(),
  notifyUserOnResume: z.boolean().optional(),
});

interface ConversationListRawRow {
  session_id: string;
  channel: "whatsapp" | "telegram";
  channel_user_id: string;
  display_name: string | null;
  phone: string | null;
  telegram_username: string | null;
  status: string;
  current_step: string;
  needs_assistance: boolean;
  assistance_reason: string | null;
  assistance_requested_at: string | Date | null;
  human_takeover: boolean;
  assigned_staff_id: string | null;
  assigned_staff_name: string | null;
  last_staff_reply_at: string | Date | null;
  last_message_at: string | Date | null;
  last_message_body: string | null;
  last_message_direction: "inbound" | "outbound" | null;
  last_message_sender: "user" | "bot" | "staff" | null;
  unread_count: number;
  failed_jobs_count: number;
  last_job_error: string | null;
  linked_role: string | null;
  linked_name: string | null;
  linked_agent_name: string | null;
  latest_submission_id: string | null;
  latest_booking_ref: string | null;
  whatsapp_window_open: boolean;
}

function mapConversationRow(r: ConversationListRawRow) {
  return {
    sessionId: r.session_id,
    channel: r.channel,
    channelUserId: r.channel_user_id,
    displayName: r.display_name ?? null,
    phone: r.phone ?? null,
    telegramUsername: r.telegram_username ?? null,
    status: r.status,
    currentStep: r.current_step,
    needsAssistance: Boolean(r.needs_assistance),
    assistanceReason: r.assistance_reason ?? null,
    assistanceRequestedAt: r.assistance_requested_at ?? null,
    humanTakeover: Boolean(r.human_takeover),
    assignedStaffId: r.assigned_staff_id ?? null,
    assignedStaffName: r.assigned_staff_name ?? null,
    lastStaffReplyAt: r.last_staff_reply_at ?? null,
    lastMessageAt: r.last_message_at ?? null,
    lastMessageBody: r.last_message_body ?? null,
    lastMessageDirection: r.last_message_direction ?? null,
    lastMessageSender: r.last_message_sender ?? null,
    unreadCount: Number(r.unread_count ?? 0),
    failedJobsCount: Number(r.failed_jobs_count ?? 0),
    lastJobError: r.last_job_error ?? null,
    linkedRole: r.linked_role ?? null,
    linkedName: r.linked_name ?? null,
    linkedAgentName: r.linked_agent_name ?? null,
    latestSubmissionId: r.latest_submission_id ?? null,
    latestBookingRef: r.latest_booking_ref ?? null,
    whatsappWindowOpen: Boolean(r.whatsapp_window_open),
  };
}

/* ── Bulk Direct Messaging by Package ──────────────────────────────────── */

const broadcastFilterSchema = z.object({
  packageId: z.string().max(120).optional().nullable(),
  packageCategory: z.enum(["all", "budget", "standard", "premium"]).optional().default("all"),
  bookingStatus: z.enum(["active", "confirmed", "pending"]).optional().default("active"),
  channel: z.enum(["all", "whatsapp", "telegram"]).optional().default("all"),
});

const broadcastPreviewSchema = broadcastFilterSchema.extend({
  sampleMessage: z.string().max(1500).optional(),
});

const broadcastSendSchema = broadcastFilterSchema.extend({
  message: z.string().trim().min(5, "Message must be at least 5 characters").max(1500),
  confirm: z.literal(true),
  idempotencyKey: z.string().trim().min(6).max(120).optional(),
});

router.get(
  "/admin/ai-registrations/broadcast/packages",
  requireAiRegistrationAccess() as any,
  async (_req, res) => {
    try {
      const packages = await listBroadcastPackages();
      return res.json({ packages });
    } catch (err) {
      return res.status(500).json({ error: "Failed to load broadcast packages" });
    }
  },
);

router.post(
  "/admin/ai-registrations/broadcast/preview",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const parsed = broadcastPreviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid broadcast filter", fields: parsed.error.flatten() });
    }
    try {
      const preview = await previewPackageBroadcast(
        {
          packageId: parsed.data.packageId,
          packageCategory: parsed.data.packageCategory,
          bookingStatus: parsed.data.bookingStatus,
          channel: parsed.data.channel,
        },
        parsed.data.sampleMessage,
      );
      return res.json(preview);
    } catch (err) {
      if (err instanceof BroadcastError) {
        return res.status(err.status).json({ error: err.message });
      }
      return res.status(500).json({ error: "Failed to preview recipients" });
    }
  },
);

router.post(
  "/admin/ai-registrations/broadcast/send",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const parsed = broadcastSendSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: "Provide a message (5-1500 characters) and explicit confirmation",
        fields: parsed.error.flatten(),
      });
    }
    const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
    try {
      const result = await sendPackageBroadcast({
        filter: {
          packageId: parsed.data.packageId,
          packageCategory: parsed.data.packageCategory,
          bookingStatus: parsed.data.bookingStatus,
          channel: parsed.data.channel,
        },
        message: parsed.data.message,
        staffId: staffProfile.id,
        staffName: staffProfile.fullName || staffProfile.email || "Staff",
        idempotencyKey: parsed.data.idempotencyKey,
      });
      return res.json(result);
    } catch (err) {
      if (err instanceof BroadcastError) {
        return res.status(err.status).json({ error: err.message });
      }
      return res.status(500).json({ error: "Failed to queue bulk broadcast" });
    }
  },
);

router.get(
  "/admin/ai-registrations/broadcast/history",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const limitRaw = Number.parseInt(String(req.query.limit ?? "20"), 10);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 20;
    try {
      const broadcasts = await listPackageBroadcastHistory(limit);
      return res.json({ broadcasts });
    } catch (err) {
      return res.status(500).json({ error: "Failed to load broadcast history" });
    }
  },
);

router.get(
  "/admin/ai-registrations/conversations",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    workers.requestInboxCheck();
    const {
      filter = "all",
      channel,
      q,
      page: pageStr = "1",
      limit: limitStr = "30",
    } = req.query as Record<string, string>;

    const allowedFilters = ["all", "needs_assistance", "human_takeover", "active", "failed", "payment_review", "ocr_failed", "booking_help", "user_requested_human", "overdue", "unclassified"];
    if (
      !allowedFilters.includes(filter) ||
      (channel && !["whatsapp", "telegram"].includes(channel)) ||
      (q && (typeof q !== "string" || q.length > 200))
    ) {
      return res.status(400).json({ error: "Invalid conversation filters" });
    }

    const page = Math.max(1, Math.min(100000, parseInt(pageStr) || 1));
    const limit = Math.min(100, Math.max(1, parseInt(limitStr) || 30));
    const offset = (page - 1) * limit;
    const searchPattern = q && q.trim() ? `%${q.trim()}%` : null;

    const channelClause = channel ? sql`WHERE s.channel = ${channel}` : sql``;

    const filterClause =
      filter === "overdue"
        ? sql`e.needs_assistance AND e.assistance_requested_at <= now() - interval '30 minutes'`
        : filter === "unclassified"
        ? sql`e.needs_assistance AND COALESCE(e.assistance_reason,'') NOT IN ('payment_review','ocr_failed','booking_help','user_requested_human','delivery_failed')`
        : ["payment_review", "ocr_failed", "booking_help", "user_requested_human"].includes(filter)
        ? sql`e.needs_assistance AND e.assistance_reason = ${filter}`
        : filter === "needs_assistance"
        ? sql`e.needs_assistance = true`
        : filter === "human_takeover"
          ? sql`e.human_takeover = true`
          : filter === "active"
            ? sql`e.status IN ('collecting', 'ready_for_review', 'pending_review')`
            : filter === "failed"
              ? sql`e.failed_jobs_count > 0`
              : sql`true`;

    const searchClause = searchPattern
      ? sql`(
          COALESCE(e.display_name, '') ILIKE ${searchPattern}
          OR COALESCE(e.phone, '') ILIKE ${searchPattern}
          OR COALESCE(e.channel_user_id, '') ILIKE ${searchPattern}
          OR COALESCE(e.telegram_username, '') ILIKE ${searchPattern}
          OR COALESCE(e.last_message_body, '') ILIKE ${searchPattern}
          OR COALESCE(e.linked_name, '') ILIKE ${searchPattern}
          OR COALESCE(e.linked_agent_name, '') ILIKE ${searchPattern}
          OR COALESCE(e.latest_booking_ref, '') ILIKE ${searchPattern}
        )`
      : sql`true`;

    const [resultRow] = rowsOf<{
      counts: {
        all: number;
        needsAssistance: number;
        humanTakeover: number;
        active: number;
        failed: number;
        unread: number;
      };
      total: number;
      health: { pending: number; failed: number; oldestSeconds: number; reviewSeconds: number };
      rows: ConversationListRawRow[];
    }>(await db.execute(sql`
      WITH latest_sessions AS (
        SELECT DISTINCT ON (s.channel, s.channel_user_id)
          s.id AS session_id,
          s.channel,
          s.channel_user_id,
          s.display_name,
          s.phone,
          s.telegram_username,
          s.status,
          s.current_step,
          s.needs_assistance,
          s.assistance_reason,
          s.assistance_requested_at,
          s.human_takeover,
          s.assigned_staff_id,
          s.last_staff_reply_at,
          s.last_read_by_staff_at,
          s.last_message_at,
          s.created_at,
          s.booking_id
        FROM ai_registration_sessions s
        ${channelClause}
        ORDER BY s.channel, s.channel_user_id, s.created_at DESC, s.id DESC
      ),
      enriched AS (
        SELECT
          ls.session_id,
          ls.channel,
          ls.channel_user_id,
          ls.display_name,
          ls.phone,
          ls.telegram_username,
          ls.status,
          ls.current_step,
          ls.needs_assistance,
          ls.assistance_reason,
          ls.assistance_requested_at,
          ls.human_takeover,
          ls.assigned_staff_id,
          sp.full_name AS assigned_staff_name,
          ls.last_staff_reply_at,
          COALESCE(lm.created_at AT TIME ZONE 'UTC', ls.last_message_at AT TIME ZONE 'UTC', ls.created_at AT TIME ZONE 'UTC') AS last_message_at,
          ls.created_at AT TIME ZONE 'UTC' AS created_at,
          regexp_replace(lm.body, 'LINK-[A-Z0-9]+', '[private link code]', 'gi') AS last_message_body,
          lm.direction AS last_message_direction,
          CASE
            WHEN lm.direction = 'inbound' THEN 'user'
            WHEN lm.direction = 'outbound' AND (lm.metadata->>'sender') = 'staff' THEN 'staff'
            WHEN lm.direction = 'outbound' THEN 'bot'
            ELSE NULL
          END AS last_message_sender,
          COALESCE(uc.unread_count, 0)::int AS unread_count,
          COALESCE(fj.failed_jobs_count, 0)::int AS failed_jobs_count,
          fj.last_job_error,
          cl.role AS linked_role,
          COALESCE(NULLIF(trim(lp.full_name), ''), NULLIF(trim(cl.display_label), '')) AS linked_name,
          COALESCE(NULLIF(trim(la.business_name), ''), NULLIF(trim(la.company_name), '')) AS linked_agent_name,
          lsub.submission_id AS latest_submission_id,
          COALESCE(lsub.booking_ref, lb.reference) AS latest_booking_ref,
          CASE
            WHEN ls.channel = 'telegram' THEN true
            WHEN li.last_inbound_at IS NOT NULL AND li.last_inbound_at > now() - interval '24 hours' THEN true
            ELSE false
          END AS whatsapp_window_open
        FROM latest_sessions ls
        LEFT JOIN profiles sp ON sp.id = ls.assigned_staff_id
        LEFT JOIN ai_channel_links cl ON cl.channel = ls.channel AND cl.channel_user_id = ls.channel_user_id
        LEFT JOIN profiles lp ON lp.id = cl.profile_id
        LEFT JOIN agents la ON la.id = cl.agent_id
        LEFT JOIN bookings lb ON lb.id = ls.booking_id
        LEFT JOIN LATERAL (
          SELECT m.body, m.direction, m.metadata, m.created_at
          FROM ai_registration_messages m
          INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
          WHERE s2.channel = ls.channel AND s2.channel_user_id = ls.channel_user_id
          ORDER BY m.created_at DESC
          LIMIT 1
        ) lm ON true
        LEFT JOIN LATERAL (
          SELECT max(m.created_at) AT TIME ZONE 'UTC' AS last_inbound_at
          FROM ai_registration_messages m
          INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
          WHERE s2.channel = ls.channel AND s2.channel_user_id = ls.channel_user_id
            AND m.direction = 'inbound'
        ) li ON true
        LEFT JOIN LATERAL (
          SELECT max(sr.last_read_by_staff_at) AS last_read_at
          FROM ai_registration_sessions sr
          WHERE sr.channel = ls.channel AND sr.channel_user_id = ls.channel_user_id
        ) lr ON true
        LEFT JOIN LATERAL (
          SELECT count(*)::int AS unread_count
          FROM ai_registration_messages m
          INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
          WHERE s2.channel = ls.channel AND s2.channel_user_id = ls.channel_user_id
            AND m.direction = 'inbound'
            AND (m.created_at AT TIME ZONE 'UTC') > COALESCE(lr.last_read_at, '1970-01-01'::timestamptz)
        ) uc ON true
        LEFT JOIN LATERAL (
          SELECT
            count(*)::int AS failed_jobs_count,
            (ARRAY_AGG(j.last_error ORDER BY j.created_at DESC))[1] AS last_job_error
          FROM ai_registration_jobs j
          WHERE j.channel = ls.channel AND j.channel_user_id = ls.channel_user_id
            AND j.status = 'failed'
            AND COALESCE(j.dedupe_key, '') NOT LIKE 'broadcast:%'
        ) fj ON true
        LEFT JOIN LATERAL (
          SELECT sub.id AS submission_id, b.reference AS booking_ref
          FROM ai_registration_submissions sub
          INNER JOIN ai_registration_sessions s2 ON s2.id = sub.session_id
          LEFT JOIN bookings b ON b.id = COALESCE(sub.booking_id, s2.booking_id)
          WHERE s2.channel = ls.channel AND s2.channel_user_id = ls.channel_user_id
          ORDER BY sub.created_at DESC
          LIMIT 1
        ) lsub ON true
      ),
      filtered AS (
        SELECT * FROM enriched e
        WHERE ${filterClause} AND ${searchClause}
      ),
      paged AS (
        SELECT * FROM filtered
        ORDER BY COALESCE(last_message_at, created_at) DESC, created_at DESC, session_id DESC
        LIMIT ${limit} OFFSET ${offset}
      )
      SELECT
        jsonb_build_object(
          'all', (SELECT count(*)::int FROM enriched),
          'needsAssistance', (SELECT count(*) FILTER (WHERE needs_assistance = true)::int FROM enriched),
          'humanTakeover', (SELECT count(*) FILTER (WHERE human_takeover = true)::int FROM enriched),
          'active', (SELECT count(*) FILTER (WHERE status IN ('collecting', 'ready_for_review', 'pending_review'))::int FROM enriched),
          'failed', (SELECT count(*) FILTER (WHERE failed_jobs_count > 0)::int FROM enriched),
          'unread', (SELECT count(*) FILTER (WHERE unread_count > 0)::int FROM enriched)
        ) AS counts,
        (SELECT jsonb_build_object(
          'pending', count(*) FILTER (WHERE status='pending')::int,
          'failed', count(*) FILTER (WHERE status='failed' AND direction='outbound')::int,
          'oldestSeconds', GREATEST(0, EXTRACT(EPOCH FROM now() - (min(created_at) FILTER (WHERE status='pending')))::int),
          'reviewSeconds', (SELECT GREATEST(0, EXTRACT(EPOCH FROM now() - min(assistance_requested_at))::int)
                            FROM enriched WHERE needs_assistance)
        ) FROM ai_registration_jobs WHERE status IN ('pending','failed')
          ${channel ? sql`AND channel = ${channel}` : sql``}) AS health,
        (SELECT count(*)::int FROM filtered) AS total,
        COALESCE((SELECT jsonb_agg(row_to_json(p.*) ORDER BY COALESCE(p.last_message_at, p.created_at) DESC, p.created_at DESC, p.session_id DESC) FROM paged p), '[]'::jsonb) AS rows
    `));

    const rawRows = Array.isArray(resultRow?.rows) ? resultRow.rows : [];
    const counts = resultRow?.counts ?? {
      all: 0,
      needsAssistance: 0,
      humanTakeover: 0,
      active: 0,
      failed: 0,
      unread: 0,
    };

    return res.json({
      conversations: rawRows.map(mapConversationRow),
      health: resultRow?.health,
      total: Number(resultRow?.total ?? 0),
      page,
      limit,
      counts,
    });
  },
);

router.get(
  "/admin/ai-registrations/conversations/:sessionId",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    workers.requestInboxCheck();
    const includeHistory = req.query.includeHistory !== "false";
    const markRead = req.query.markRead !== "false";

    const session = await db.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, req.params.sessionId),
    });
    if (!session) return res.status(404).json({ error: "Conversation not found" });

    let lastReadByStaffAt = session.lastReadByStaffAt;
    if (markRead) {
      const updatedReadRows = rowsOf<{ last_read_by_staff_at: string | Date }>(
        await db.execute(sql`
          UPDATE ai_registration_sessions
          SET last_read_by_staff_at = GREATEST(
            now(),
            COALESCE(
              (SELECT max(m.created_at) AT TIME ZONE 'UTC'
               FROM ai_registration_messages m
               INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
               WHERE s2.channel = ${session.channel}
                 AND s2.channel_user_id = ${session.channelUserId}),
              now()
            )
          )
          WHERE id = ${session.id}
          RETURNING last_read_by_staff_at
        `),
      );
      if (updatedReadRows[0]?.last_read_by_staff_at) {
        lastReadByStaffAt = new Date(updatedReadRows[0].last_read_by_staff_at);
      }
    }

    const [
      messageRowsResult,
      lastInboundResult,
      failedJobsResult,
      linkedSubmissionsResult,
      channelLinkRow,
      assignedStaffRow,
      unreadCountResult,
    ] = await Promise.all([
      includeHistory
        ? db.execute(sql`
            SELECT * FROM (
              SELECT
                m.id,
                m.session_id,
                m.direction,
                m.type,
                m.channel_message_id,
                m.body,
                m.media_r2_key,
                m.media_mime_type,
                m.metadata,
                m.created_at AT TIME ZONE 'UTC' AS created_at
              FROM ai_registration_messages m
              INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
              WHERE s2.channel = ${session.channel} AND s2.channel_user_id = ${session.channelUserId}
              ORDER BY m.created_at DESC
              LIMIT 200
            ) recent
            ORDER BY recent.created_at ASC
          `)
        : db.execute(sql`
            SELECT * FROM (
              SELECT
                m.id,
                m.session_id,
                m.direction,
                m.type,
                m.channel_message_id,
                m.body,
                m.media_r2_key,
                m.media_mime_type,
                m.metadata,
                m.created_at AT TIME ZONE 'UTC' AS created_at
              FROM ai_registration_messages m
              WHERE m.session_id = ${session.id}
              ORDER BY m.created_at DESC
              LIMIT 200
            ) recent
            ORDER BY recent.created_at ASC
          `),
      db.execute(sql`
        SELECT max(m.created_at) AT TIME ZONE 'UTC' AS last_inbound_at
        FROM ai_registration_messages m
        INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
        WHERE s2.channel = ${session.channel}
          AND s2.channel_user_id = ${session.channelUserId}
          AND m.direction = 'inbound'
      `),
      db.execute(sql`
        SELECT id, direction, channel, attempts, created_at, last_error, payload <> '{}'::jsonb AS retryable
        FROM ai_registration_jobs
        WHERE channel = ${session.channel}
          AND channel_user_id = ${session.channelUserId}
          AND status = 'failed'
          AND COALESCE(dedupe_key, '') NOT LIKE 'broadcast:%'
        ORDER BY created_at DESC
        LIMIT 50
      `),
      db.execute(sql`
        SELECT
          sub.id,
          sub.session_id,
          sub.status,
          sub.booking_id,
          sub.created_at AT TIME ZONE 'UTC' AS created_at,
          COALESCE(sub.review_data->>'fullName', sub.snapshot->>'fullName') AS full_name,
          b.reference AS booking_ref,
          b.status AS booking_status,
          b.passport_status,
          b.passport_status_notes,
          b.visa_number,
          p.name AS package_name,
          v.status AS visa_status
        FROM ai_registration_submissions sub
        INNER JOIN ai_registration_sessions s2 ON s2.id = sub.session_id
        LEFT JOIN bookings b ON b.id = COALESCE(sub.booking_id, s2.booking_id)
        LEFT JOIN packages p ON p.id = b.package_id
        LEFT JOIN LATERAL (
          SELECT va.status
          FROM visa_applications va
          WHERE va.booking_id = b.id
          ORDER BY va.updated_at DESC, va.created_at DESC
          LIMIT 1
        ) v ON true
        WHERE s2.channel = ${session.channel}
          AND s2.channel_user_id = ${session.channelUserId}
        ORDER BY sub.created_at DESC
        LIMIT 20
      `),
      db.query.aiChannelLinksTable.findFirst({
        where: and(
          eq(aiChannelLinksTable.channel, session.channel),
          eq(aiChannelLinksTable.channelUserId, session.channelUserId),
        ),
      }),
      session.assignedStaffId
        ? db.query.profilesTable.findFirst({
            where: eq(profilesTable.id, session.assignedStaffId),
            columns: { id: true, fullName: true },
          })
        : Promise.resolve(null),
      !markRead
        ? db.execute(sql`
            SELECT count(*)::int AS unread_count
            FROM ai_registration_messages m
            INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
            WHERE s2.channel = ${session.channel}
              AND s2.channel_user_id = ${session.channelUserId}
              AND m.direction = 'inbound'
              AND (m.created_at AT TIME ZONE 'UTC') > COALESCE(
                (SELECT max(sr.last_read_by_staff_at)
                 FROM ai_registration_sessions sr
                 WHERE sr.channel = ${session.channel}
                   AND sr.channel_user_id = ${session.channelUserId}),
                '1970-01-01'::timestamptz
              )
          `)
        : Promise.resolve(null),
    ]);

    let linkedActor: {
      role: string;
      profileId: string;
      name: string | null;
      email: string | null;
      phone: string | null;
      agentId: string | null;
      agentName: string | null;
      agentCode: string | null;
      linkedVia: string;
      displayLabel: string | null;
    } | null = null;

    if (channelLinkRow) {
      const [actorProfile, actorAgent] = await Promise.all([
        db.query.profilesTable.findFirst({
          where: eq(profilesTable.id, channelLinkRow.profileId),
          columns: { id: true, fullName: true, email: true, phone: true },
        }),
        channelLinkRow.agentId
          ? db.query.agentsTable.findFirst({
              where: eq(agentsTable.id, channelLinkRow.agentId),
              columns: { id: true, businessName: true, companyName: true, agentCode: true },
            })
          : Promise.resolve(null),
      ]);
      linkedActor = {
        role: channelLinkRow.role,
        profileId: channelLinkRow.profileId,
        name: actorProfile?.fullName?.trim() || channelLinkRow.displayLabel?.trim() || null,
        email: actorProfile?.email ?? null,
        phone: actorProfile?.phone ?? null,
        agentId: actorAgent?.id ?? channelLinkRow.agentId ?? null,
        agentName: agentDisplayName(actorAgent),
        agentCode: actorAgent?.agentCode ?? null,
        linkedVia: channelLinkRow.linkedVia,
        displayLabel: channelLinkRow.displayLabel ?? null,
      };
    }

    const rawMessages = rowsOf<{
      id: string;
      session_id: string;
      direction: "inbound" | "outbound";
      type: string;
      channel_message_id: string;
      body: string | null;
      media_r2_key: string | null;
      media_mime_type: string | null;
      metadata: Record<string, unknown> | null;
      created_at: string | Date;
    }>(messageRowsResult);

    const messages = rawMessages.map((m) => {
      const meta = m.metadata && typeof m.metadata === "object" ? m.metadata : null;
      const sender: "user" | "bot" | "staff" =
        m.direction === "inbound"
          ? "user"
          : meta?.sender === "staff"
            ? "staff"
            : "bot";
      return {
        id: m.id,
        sessionId: m.session_id,
        direction: m.direction,
        type: m.type,
        channelMessageId: m.channel_message_id,
        body: m.body?.replace(/LINK-[A-Z0-9]+/gi, "[private link code]") ?? null,
        mediaR2Key: m.media_r2_key,
        mediaMimeType: m.media_mime_type,
        metadata: meta,
        sender,
        staffId: typeof meta?.staffId === "string" ? meta.staffId : null,
        staffName: typeof meta?.staffName === "string" ? meta.staffName : null,
        createdAt: m.created_at,
      };
    });

    const lastInboundAtRaw = rowsOf<{ last_inbound_at: string | Date | null }>(lastInboundResult)[0]?.last_inbound_at ?? null;
    const whatsappWindowOpen =
      session.channel === "telegram"
        ? true
        : Boolean(
            lastInboundAtRaw &&
              Date.now() - new Date(lastInboundAtRaw).getTime() < 24 * 60 * 60 * 1000,
          );

    const failedJobs = rowsOf<{
      id: string;
      direction: string;
      channel: string;
      attempts: number;
      created_at: string | Date;
      last_error: string | null;
    retryable: boolean;
    }>(failedJobsResult).map((j) => ({
      retryable: j.retryable,
      id: j.id,
      direction: j.direction,
      channel: j.channel,
      attempts: Number(j.attempts ?? 0),
      createdAt: j.created_at,
      created_at: j.created_at,
      lastError: j.last_error ?? null,
      last_error: j.last_error ?? null,
    }));

    const linkedSubmissions = rowsOf<{
      id: string;
      session_id: string;
      status: string;
      booking_id: string | null;
      created_at: string | Date;
      full_name: string | null;
      booking_ref: string | null;
      booking_status: string | null;
      passport_status: string | null;
      passport_status_notes: string | null;
      visa_number: string | null;
      package_name: string | null;
      visa_status: string | null;
    }>(linkedSubmissionsResult).map((sub) => ({
      id: sub.id,
      sessionId: sub.session_id,
      status: sub.status,
      bookingId: sub.booking_id ?? null,
      bookingRef: sub.booking_ref ?? null,
      bookingStatus: sub.booking_status ?? null,
      fullName: sub.full_name ?? null,
      packageName: sub.package_name ?? null,
      passportStatus: sub.passport_status ?? null,
      passportStatusNotes: sub.passport_status_notes ?? null,
      visaStatus: sub.visa_status ?? null,
      visaNumber: sub.visa_number ?? null,
      createdAt: sub.created_at,
    }));

    const lastMsg = messages.length ? messages[messages.length - 1] : null;
    const latestSub = linkedSubmissions[0] ?? null;

    const conversation = {
      sessionId: session.id,
      channel: session.channel,
      channelUserId: session.channelUserId,
      displayName: session.displayName ?? null,
      phone: session.phone ?? null,
      telegramUsername: session.telegramUsername ?? null,
      status: session.status,
      currentStep: session.currentStep,
      needsAssistance: Boolean(session.needsAssistance),
      assistanceReason: session.assistanceReason ?? null,
      assistanceRequestedAt: session.assistanceRequestedAt ?? null,
      humanTakeover: Boolean(session.humanTakeover),
      assignedStaffId: session.assignedStaffId ?? null,
      assignedStaffName: assignedStaffRow?.fullName ?? null,
      lastStaffReplyAt: session.lastStaffReplyAt ?? null,
      lastReadByStaffAt: lastReadByStaffAt ?? null,
      lastMessageAt: lastMsg?.createdAt ?? session.lastMessageAt ?? session.createdAt,
      lastMessageBody: lastMsg?.body ?? null,
      lastMessageDirection: lastMsg?.direction ?? null,
      lastMessageSender: lastMsg?.sender ?? null,
      unreadCount: markRead
        ? 0
        : Number(rowsOf<{ unread_count: number }>(unreadCountResult)[0]?.unread_count ?? 0),
      failedJobsCount: failedJobs.length,
      lastJobError: failedJobs[0]?.lastError ?? null,
      linkedRole: linkedActor?.role ?? null,
      linkedName: linkedActor?.name ?? null,
      linkedAgentName: linkedActor?.agentName ?? null,
      latestSubmissionId: latestSub?.id ?? null,
      latestBookingRef: latestSub?.bookingRef ?? null,
      whatsappWindowOpen,
      collectedData: session.collectedData ?? {},
      missingFields: session.missingFields ?? [],
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
    };

    return res.json({
      conversation,
      messages,
      failedJobs,
      linkedSubmissions,
      linkedActor,
      whatsappWindowOpen,
    });
  },
);

router.post(
  "/admin/ai-registrations/conversations/:sessionId/reply",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const parsed = staffReplySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "A reply message (1-1500 characters) is required", fields: parsed.error.flatten() });
    }

    const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
    const session = await db.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, req.params.sessionId),
    });
    if (!session) return res.status(404).json({ error: "Conversation not found" });

    const { text, pauseBot } = parsed.data;
    const adapter = session.channel === "whatsapp" ? await getActiveWhatsAppAdapter() : TelegramAdapter;

    const now = new Date();
    const channelMessageId = `staff:${randomUUID()}`;
    const outcome = await registrationTransaction(async () => {
      await db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${session.channel}:${session.channelUserId}`}, 0))`,
      );

      const latestSession = await db.query.aiRegistrationSessionsTable.findFirst({
        where: and(
          eq(aiRegistrationSessionsTable.channel, session.channel),
          eq(aiRegistrationSessionsTable.channelUserId, session.channelUserId),
        ),
        orderBy: [desc(aiRegistrationSessionsTable.createdAt), desc(aiRegistrationSessionsTable.id)],
      });
      if (latestSession?.humanTakeover && latestSession.assignedStaffId && latestSession.assignedStaffId !== staffProfile.id) {
        return { code: 409, error: "Another team member is handling this chat. Ask them to resume the bot before replying." };
      }
      const tracker = adapter === TwilioWhatsAppAdapter
        ? await trackDelivery(channelMessageId, session.channelUserId, session.id) : undefined;
      try {
        if (tracker) await adapter.sendReply(session.channelUserId, { text }, tracker);
        else await adapter.sendReply(session.channelUserId, { text });
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : "Failed to send message via channel";
        const sanitizedError = sanitizeQueueError(rawMessage);
        const isClientOrWindowError = /(?:24\s*h|window|63016|131047|not configured|missing|blocked|chat not found|invalid|400|403)/i.test(rawMessage);
        return { code: isClientOrWindowError ? 400 : 502, error: sanitizedError };
      }

      const [inserted] = await db
        .insert(aiRegistrationMessagesTable)
        .values({
          id: randomUUID(),
          sessionId: session.id,
          direction: "outbound",
          type: "text",
          body: text,
          channelMessageId,
          metadata: {
            sender: "staff",
            ...(tracker ? await tracker.save() : {deliveryStatus:"accepted"}),
            staffId: staffProfile.id,
            staffName: staffProfile.fullName,
          },
          createdAt: now,
        })
        .returning();

      const sessionUpdates = {
        lastMessageAt: now,
        lastStaffReplyAt: now,
        lastReadByStaffAt: sql`GREATEST(now(), ${now.toISOString()}::timestamptz)`,
        assignedStaffId: pauseBot || latestSession?.humanTakeover ? staffProfile.id : null,
        ...(pauseBot ? { humanTakeover: true } : {}),
        updatedAt: now,
      };

      const [updated] = await db
        .update(aiRegistrationSessionsTable)
        .set(sessionUpdates)
        .where(eq(aiRegistrationSessionsTable.id, session.id))
        .returning();

      if (latestSession && latestSession.id !== session.id) {
        await db
          .update(aiRegistrationSessionsTable)
          .set(sessionUpdates)
          .where(eq(aiRegistrationSessionsTable.id, latestSession.id));
      }

      await db.insert(aiRegistrationAuditTable).values({
        id: randomUUID(),
        sessionId: session.id,
        event: "staff_reply_sent",
        actor: `staff:${staffProfile.id}`,
        metadata: {
          channel: session.channel,
          pauseBot,
          messageId: inserted?.id ?? null,
          length: text.length,
        },
      });

      await db.insert(userActivityTable).values({
        id: randomUUID(),
        userId: staffProfile.id,
        eventType: "ai_registration_staff_reply",
        metadata: {
          sessionId: session.id,
          channel: session.channel,
          pauseBot,
        },
      });

      return { insertedMessage: inserted, updatedSession: updated };
    });

    if ("code" in outcome) return res.status(outcome.code!).json({error: outcome.error});
    const { insertedMessage, updatedSession } = outcome;
    return res.json({
      sent: true,
      message: insertedMessage
        ? {
            ...insertedMessage,
            sender: "staff" as const,
            staffId: staffProfile.id,
            staffName: staffProfile.fullName,
          }
        : null,
      session: updatedSession ?? session,
    });
  },
);

router.patch(
  "/admin/ai-registrations/conversations/:sessionId/assistance",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const parsed = updateAssistanceSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid assistance update payload", fields: parsed.error.flatten() });
    }

    const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
    const session = await db.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, req.params.sessionId),
    });
    if (!session) return res.status(404).json({ error: "Conversation not found" });

    const { needsAssistance, assignedStaffId, assistanceReason, notifyUserOnResume } = parsed.data;
    if (assignedStaffId && parsed.data.humanTakeover === false) {
      return res.status(400).json({ error: "Resume the bot or assign a staff member in separate actions." });
    }
    // Assigning a human owns the handoff until it is explicitly released.
    const humanTakeover = assignedStaffId ? true : parsed.data.humanTakeover;

    if (typeof assignedStaffId === "string") {
      const assignee = await db.query.profilesTable.findFirst({
        where: eq(profilesTable.id, assignedStaffId),
        columns: { id: true, role: true, accountStatus: true },
      });
      if (
        !assignee ||
        assignee.accountStatus !== "active" ||
        !["staff", "admin", "super_admin"].includes(assignee.role)
      ) {
        return res.status(400).json({ error: "Assigned staff member must be an active staff or admin account" });
      }
      if (assignee.role === "staff" && !await db.query.staffPermissionsTable.findFirst({
        where: and(eq(staffPermissionsTable.userId, assignee.id), eq(staffPermissionsTable.permission, AI_REGISTRATIONS_PERMISSION)),
      })) return res.status(400).json({ error: "Assignee needs Channel Desk access." });
    }

    const now = new Date();
    const result = await registrationTransaction(async () => {
      await db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${session.channel}:${session.channelUserId}`}, 0))`,
      );

      const currentSession =
        (await db.query.aiRegistrationSessionsTable.findFirst({
          where: eq(aiRegistrationSessionsTable.id, session.id),
        })) ?? session;

      // Only an explicit finance resolution closes a payment investigation.
      const pendingReview = await db.query.aiRegistrationSessionsTable.findFirst({
        where: and(eq(aiRegistrationSessionsTable.channel, currentSession.channel),
          eq(aiRegistrationSessionsTable.channelUserId, currentSession.channelUserId),
          eq(aiRegistrationSessionsTable.needsAssistance, true),
          eq(aiRegistrationSessionsTable.assistanceReason, "payment_review")),
        columns: { id: true },
      });
      if (pendingReview && (assistanceReason !== undefined && assistanceReason !== "payment_review" ||
          needsAssistance === false && (humanTakeover !== undefined || !await hasStaffGrant(staffProfile, "payments"))))
        return "finance_required" as const;
      const target = assignedStaffId === undefined && humanTakeover ? staffProfile.id : assignedStaffId;
      {
        const latest = await db.query.aiRegistrationSessionsTable.findFirst({
          where: and(eq(aiRegistrationSessionsTable.channel, currentSession.channel),
            eq(aiRegistrationSessionsTable.channelUserId, currentSession.channelUserId)),
          orderBy: [desc(aiRegistrationSessionsTable.createdAt), desc(aiRegistrationSessionsTable.id)],
        });
        if (latest?.assignedStaffId && latest.humanTakeover &&
            ((target && latest.assignedStaffId !== target) ||
             (staffProfile.role === "staff" && latest.assignedStaffId !== staffProfile.id)))
          return null;
      }

      const [activeTakeoverRow] = await db
        .select({ id: aiRegistrationSessionsTable.id })
        .from(aiRegistrationSessionsTable)
        .where(
          and(
            eq(aiRegistrationSessionsTable.channel, currentSession.channel),
            eq(aiRegistrationSessionsTable.channelUserId, currentSession.channelUserId),
            eq(aiRegistrationSessionsTable.humanTakeover, true),
          ),
        )
        .limit(1);
      const hadActiveTakeover =
        currentSession.humanTakeover === true || Boolean(activeTakeoverRow);

      const updates: Partial<typeof aiRegistrationSessionsTable.$inferInsert> = {
        updatedAt: now,
      };

      if (needsAssistance !== undefined) {
        updates.needsAssistance = needsAssistance;
        if (needsAssistance === false) {
          updates.assistanceReason = null;
          updates.assistanceRequestedAt = null;
        } else {
          updates.assistanceRequestedAt = currentSession.assistanceRequestedAt ?? now;
          if (assistanceReason !== undefined) {
            updates.assistanceReason = assistanceReason;
          }
        }
      } else if (assistanceReason !== undefined) {
        updates.assistanceReason = assistanceReason;
      }

      if (humanTakeover !== undefined) {
        updates.humanTakeover = humanTakeover;
        if (!humanTakeover) updates.assignedStaffId = null;
        if (humanTakeover === true && assignedStaffId === undefined && (!currentSession.humanTakeover || !currentSession.assignedStaffId)) {
          updates.assignedStaffId = staffProfile.id;
        }
      }

      if (assignedStaffId !== undefined) {
        updates.assignedStaffId = assignedStaffId;
      }

      const [updated] = await db
        .update(aiRegistrationSessionsTable)
        .set(updates)
        .where(eq(aiRegistrationSessionsTable.id, currentSession.id))
        .returning();

      const latestSession = await db.query.aiRegistrationSessionsTable.findFirst({
        where: and(
          eq(aiRegistrationSessionsTable.channel, currentSession.channel),
          eq(aiRegistrationSessionsTable.channelUserId, currentSession.channelUserId),
        ),
        orderBy: [desc(aiRegistrationSessionsTable.createdAt), desc(aiRegistrationSessionsTable.id)],
      });
      if (latestSession && latestSession.id !== currentSession.id) {
        const latestUpdates: Partial<typeof aiRegistrationSessionsTable.$inferInsert> = {
          updatedAt: now,
        };
        if (needsAssistance !== undefined) {
          latestUpdates.needsAssistance = needsAssistance;
          if (needsAssistance === false) {
            latestUpdates.assistanceReason = null;
            latestUpdates.assistanceRequestedAt = null;
          } else {
            latestUpdates.assistanceRequestedAt =
              latestSession.assistanceRequestedAt ?? currentSession.assistanceRequestedAt ?? now;
            if (assistanceReason !== undefined) {
              latestUpdates.assistanceReason = assistanceReason;
            }
          }
        } else if (assistanceReason !== undefined) {
          latestUpdates.assistanceReason = assistanceReason;
        }
        if (humanTakeover !== undefined) {
          latestUpdates.humanTakeover = humanTakeover;
          if (!humanTakeover) latestUpdates.assignedStaffId = null;
          if (humanTakeover === true && assignedStaffId === undefined && (!latestSession.humanTakeover || !latestSession.assignedStaffId)) {
            latestUpdates.assignedStaffId = staffProfile.id;
          }
        }
        if (assignedStaffId !== undefined) {
          latestUpdates.assignedStaffId = assignedStaffId;
        }
        await db
          .update(aiRegistrationSessionsTable)
          .set(latestUpdates)
          .where(eq(aiRegistrationSessionsTable.id, latestSession.id));
      }

      // Clearing human takeover or assistance must clear ALL sessions for (channel, channelUserId),
      // so an older paused session never silently re-activates takeover after staff clicks Resume Bot.
      if (humanTakeover === false || needsAssistance === false) {
        const clearAllUpdates: Partial<typeof aiRegistrationSessionsTable.$inferInsert> = {
          updatedAt: now,
        };
        const dirtyConditions = [];
        if (humanTakeover === false) {
          clearAllUpdates.humanTakeover = false;
          clearAllUpdates.assignedStaffId = null;
          dirtyConditions.push(eq(aiRegistrationSessionsTable.humanTakeover, true));
        }
        if (needsAssistance === false) {
          clearAllUpdates.needsAssistance = false;
          clearAllUpdates.assistanceReason = null;
          clearAllUpdates.assistanceRequestedAt = null;
          dirtyConditions.push(
            eq(aiRegistrationSessionsTable.needsAssistance, true),
            sql`${aiRegistrationSessionsTable.assistanceReason} IS NOT NULL`,
            sql`${aiRegistrationSessionsTable.assistanceRequestedAt} IS NOT NULL`,
          );
        }
        await db
          .update(aiRegistrationSessionsTable)
          .set(clearAllUpdates)
          .where(
            and(
              eq(aiRegistrationSessionsTable.channel, currentSession.channel),
              eq(aiRegistrationSessionsTable.channelUserId, currentSession.channelUserId),
              or(...dirtyConditions),
            ),
          );
      }

      await db.insert(aiRegistrationAuditTable).values({
        id: randomUUID(),
        sessionId: currentSession.id,
        event: "assistance_updated",
        actor: `staff:${staffProfile.id}`,
        metadata: {
          needsAssistance,
          humanTakeover,
          assignedStaffId,
          assistanceReason: needsAssistance === false ? null : assistanceReason,
          notifyUserOnResume: Boolean(notifyUserOnResume),
        },
      });

      let didNotify = false;
      if (
        hadActiveTakeover &&
        humanTakeover === false &&
        notifyUserOnResume === true
      ) {
        let canNotify = true;
        if (currentSession.channel === "whatsapp") {
          const lastInbound =
            rowsOf<{ last_inbound_at: string | Date | null }>(
              await db.execute(sql`
                SELECT max(m.created_at) AT TIME ZONE 'UTC' AS last_inbound_at
                FROM ai_registration_messages m
                INNER JOIN ai_registration_sessions s2 ON s2.id = m.session_id
                WHERE s2.channel = ${currentSession.channel}
                  AND s2.channel_user_id = ${currentSession.channelUserId}
                  AND m.direction = 'inbound'
              `),
            )[0]?.last_inbound_at ?? null;
          canNotify = Boolean(
            lastInbound &&
              Date.now() - new Date(lastInbound).getTime() < 24 * 60 * 60 * 1000,
          );
        }
        if (canNotify) {
          await enqueueReply(
            currentSession.channel,
            currentSession.channelUserId,
            {
              text: "Our staff has finished assisting you — the automated registration assistant is back online! Send /menu anytime.",
            },
            `handback:${currentSession.id}:${randomUUID().slice(0, 8)}`,
            currentSession.id,
          );
          didNotify = true;
        }
      }

      return { updatedSession: updated, notifiedUser: didNotify };
    });

    if (!result) return res.status(409).json({error:"This chat is already assigned. Refresh before taking over."});
    if (result === "finance_required") return res.status(403).json({
      error: "Payment review stays open until a staff member with Payments access selects Mark Resolved.",
    });
    const { updatedSession, notifiedUser } = result;
    return res.json({
      session: updatedSession ?? session,
      notifiedUser,
    });
  },
);

router.get(
  "/admin/ai-registrations/conversations/:sessionId/messages/:messageId/media",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const session = await db.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, req.params.sessionId),
      columns: { id: true, channel: true, channelUserId: true },
    });
    if (!session) return res.status(404).json({ error: "Conversation not found" });

    const [msgRow] = await db
      .select({
        id: aiRegistrationMessagesTable.id,
        mediaR2Key: aiRegistrationMessagesTable.mediaR2Key,
        mediaMimeType: aiRegistrationMessagesTable.mediaMimeType,
      })
      .from(aiRegistrationMessagesTable)
      .innerJoin(
        aiRegistrationSessionsTable,
        eq(aiRegistrationMessagesTable.sessionId, aiRegistrationSessionsTable.id),
      )
      .where(
        and(
          eq(aiRegistrationMessagesTable.id, req.params.messageId),
          eq(aiRegistrationMessagesTable.sessionId, session.id),
          eq(aiRegistrationSessionsTable.channel, session.channel),
          eq(aiRegistrationSessionsTable.channelUserId, session.channelUserId),
        ),
      )
      .limit(1);

    if (!msgRow?.mediaR2Key) return res.status(404).json({ error: "Media not found" });
    if (
      (!msgRow.mediaR2Key.startsWith("passports/ai/") &&
        !msgRow.mediaR2Key.startsWith("support/ai/")) ||
      msgRow.mediaR2Key.includes("..")
    ) {
      return res.status(403).json({ error: "Invalid media key" });
    }

    try {
      const file = await getFromR2(msgRow.mediaR2Key);
      res.setHeader(
        "Content-Type",
        file.contentType || msgRow.mediaMimeType || "application/octet-stream",
      );
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      const body = file.body as any;
      if (typeof body?.pipe === "function") {
        await pipeline(body as Readable, res);
      } else {
        res.send(Buffer.from(await body.transformToByteArray()));
      }
      return;
    } catch {
      req.log.error("Failed to fetch conversation media from R2");
      if (!res.headersSent && !res.destroyed) {
        return res.status(500).json({ error: "Failed to load conversation media" });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      return;
    }
  },
);

router.get(
  "/admin/ai-registrations/:id",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
    });
    if (!submission) return res.status(404).json({ error: "Submission not found" });

    const session = await db.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, submission.sessionId),
    });

    const audit = await db.query.aiRegistrationAuditTable.findMany({
      where: eq(aiRegistrationAuditTable.submissionId, submission.id),
      orderBy: aiRegistrationAuditTable.createdAt,
    });
    const sessionAudit = session
      ? await db.query.aiRegistrationAuditTable.findMany({
          // Transport bookkeeping stays internal. Staff see the aggregate on the message.
          where: and(eq(aiRegistrationAuditTable.sessionId, session.id),
            sql`${aiRegistrationAuditTable.event} <> 'delivery_status'`),
          orderBy: aiRegistrationAuditTable.createdAt,
        })
      : [];

    let passportSignedUrl: string | null = null;
    if (submission.passportImageR2Key) {
      try {
        // Admin-gated fetch proxy — see GET /admin/ai-registrations/:id/passport-image below.
        passportSignedUrl = `/api/admin/ai-registrations/${submission.id}/passport-image`;
      } catch {
        passportSignedUrl = null;
      }
    }

    const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
    const canChargeWallet = await canStaffChargeWallet(staffProfile);
    const snap = (submission.snapshot as Record<string, unknown>) || {};
    const rev = (submission.reviewData as Record<string, unknown> | null) || {};
    const submissionAgentId = resolveSubmissionAgentId(rev, snap);

    let bookingSummary: ReturnType<typeof summarizeBooking> | null = null;
    let activePaymentLink = null;
    let walletApproval = null;
    let resolvedAgent: AgentSummaryRow | null = null;
    let canCurrentStaffRequestWallet = canChargeWallet;
    let hasBookingRow = false;
    let bookingPackageDateId: string | null = null;

    if (submission.bookingId) {
      const [bookingRow, linksMap, walletApprovalsMap, visaMap] = await Promise.all([
        db.query.bookingsTable.findFirst({
          where: eq(bookingsTable.id, submission.bookingId),
          columns: {
            id: true,
            reference: true,
            status: true,
            totalPrice: true,
            amountPaid: true,
            packageId: true,
            packageDateId: true,
            agentId: true,
            registeredByStaffId: true,
            passportStatus: true,
            passportStatusNotes: true,
            passportStatusUpdatedAt: true,
            visaNumber: true,
            roomPreference: true,
            specialRequests: true,
            specialRequestAddons: true,
            specialRequestTotal: true,
            customData: true,
            isArchived: true,
          },
        }),
        getLatestBookingPaymentLinks([submission.bookingId]).catch(() => new Map()),
        getBookingWalletApprovalSummaries([submission.bookingId], staffProfile.id, canChargeWallet).catch(() => new Map()),
        fetchLatestVisaMap([submission.bookingId]).catch(() => new Map()),
      ]);
      const effectiveAgentId = bookingRow?.agentId ?? submissionAgentId;
      const [pkg, agentMap] = await Promise.all([
        bookingRow?.packageId
          ? db.query.packagesTable.findFirst({
              where: eq(packagesTable.id, bookingRow.packageId),
              columns: { name: true },
            })
          : Promise.resolve(null),
        fetchActiveAgentMap([effectiveAgentId]),
      ]);
      resolvedAgent = effectiveAgentId ? (agentMap.get(effectiveAgentId) ?? null) : null;
      if (bookingRow) {
        hasBookingRow = true;
        bookingPackageDateId = typeof bookingRow.packageDateId === "string" ? bookingRow.packageDateId : null;
        canCurrentStaffRequestWallet = canChargeWallet && bookingRow.registeredByStaffId === staffProfile.id;
        bookingSummary = summarizeBooking(
          bookingRow,
          pkg?.name ?? null,
          bookingRow.agentId ? (agentMap.get(bookingRow.agentId) ?? null) : null,
          visaMap.get(bookingRow.id) ?? null,
        );
      }
      activePaymentLink = linksMap.get(submission.bookingId) ?? null;
      walletApproval = walletApprovalsMap.get(submission.bookingId) ?? null;
    } else if (submissionAgentId) {
      const agentMap = await fetchActiveAgentMap([submissionAgentId]);
      resolvedAgent = agentMap.get(submissionAgentId) ?? null;
    }

    const effectiveAgentId = bookingSummary?.agentId ?? submissionAgentId;
    const snapAgentId = typeof snap.agentId === "string" && snap.agentId.trim() ? snap.agentId.trim() : null;
    const fallbackSnapAgentName =
      typeof snap.agentName === "string" && snap.agentName.trim() && effectiveAgentId === snapAgentId
        ? snap.agentName.trim()
        : null;
    const resolvedAgentName =
      bookingSummary?.agentName ??
      agentDisplayName(resolvedAgent) ??
      fallbackSnapAgentName;

    const lookupPassport =
      (typeof rev.passportNumber === "string" && rev.passportNumber.trim()) ||
      (typeof snap.passportNumber === "string" && snap.passportNumber.trim()) ||
      null;
    const passportHistory = lookupPassport && await hasStaffGrant(staffProfile, "passports")
      ? await lookupPassportRegistrationHistory(lookupPassport).catch(() => null)
      : null;

    const hasRevPackageDate = typeof rev.packageDateId === "string";
    const effectivePackageDateId = hasBookingRow
      ? (bookingPackageDateId && bookingPackageDateId.trim() ? bookingPackageDateId.trim() : null)
      : hasRevPackageDate
        ? ((rev.packageDateId as string).trim() || null)
        : (typeof snap.packageDateId === "string" && snap.packageDateId.trim()
            ? snap.packageDateId.trim()
            : null);
    const selectedPackageDate = effectivePackageDateId
      ? await db.query.packageDatesTable
          .findFirst({
            where: eq(packageDatesTable.id, effectivePackageDateId),
            columns: {
              id: true,
              outbound: true,
              returnDate: true,
              outboundRoute: true,
              returnRoute: true,
              airline: true,
              status: true,
            },
          })
          .catch(() => null)
      : null;

    await db.insert(aiRegistrationAuditTable).values({
      id: randomUUID(),
      submissionId: submission.id,
      sessionId: session?.id,
      event: "ai_registration_viewed",
      actor: `staff:${staffProfile?.id ?? "unknown"}`,
    });

    await db.insert(userActivityTable).values({ id: randomUUID(), userId: staffProfile.id,
      eventType: "ai_registration_viewed", metadata: { submissionId: submission.id } });
    return res.json({
      submission: {
        ...submission,
        actorRole: typeof snap.actorRole === "string" ? snap.actorRole : "user",
        actorName: typeof snap.actorName === "string" ? snap.actorName : null,
        agentId: effectiveAgentId,
        agentName: resolvedAgentName,
        autoApproved: snap.autoApproved === true,
        agentInstantBooked: snap.agentInstantBooked === true,
        needsPassportSpotCheck: snap.needsPassportSpotCheck === true && !snap.passportSpotCheckedAt,
        passportSpotCheckedAt: typeof snap.passportSpotCheckedAt === "string" ? snap.passportSpotCheckedAt : null,
        autoApproveFallbackReason:
          typeof snap.autoApproveFallbackReason === "string" ? snap.autoApproveFallbackReason : null,
      },
      session,
      booking: bookingSummary,
      packageDate: selectedPackageDate,
      activePaymentLink,
      walletApproval,
      canCurrentStaffRequestWallet,
      passportImageUrl: passportSignedUrl,
      passportHistory,
      audit: [...new Map([...audit, ...sessionAudit].map((entry) => [entry.id, entry])).values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    });
  },
);

/* ── GET /admin/ai-registrations/:id/passport-image — admin-gated media fetch ── */

router.get(
  "/admin/ai-registrations/:id/passport-image",
  requireAiRegistrationAccess() as any,
  async (req, res) => {
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
    });
    if (!submission?.passportImageR2Key) return res.status(404).json({ error: "No passport image on file" });

    try {
      const file = await getFromR2(submission.passportImageR2Key);
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      // R2 Body shape varies with SDK version (Node stream vs web ReadableStream) — handle both at runtime.
      const body = file.body as any;
      if (typeof body?.pipe === "function") {
        await pipeline(body as Readable, res);
      } else {
        res.send(Buffer.from(await body.transformToByteArray()));
      }
      return;
    } catch (err: any) {
      req.log.error("Failed to fetch passport image from R2");
      if (!res.headersSent && !res.destroyed) {
        return res.status(500).json({ error: "Failed to load passport image" });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      return;
    }
  },
);

/* ── PUT /admin/ai-registrations/:id — staff corrections ─────────────────── */

const IDENTITY_DUPLICATE_FIELDS = ["passportNumber", "fullName", "dateOfBirth", "phone", "email"] as const;

function extractDepartureCityFromRoute(route: string | null | undefined): string | undefined {
  if (!route || !route.trim()) return undefined;
  const origin = route.split(/\s*[-–→>]+\s*/)[0]?.trim();
  if (!origin) return undefined;
  return origin.toLowerCase().replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

async function resolveDepartureCityForPackageDate(packageDateId: string): Promise<string | undefined> {
  const row = await db.query.packageDatesTable.findFirst({
    where: eq(packageDatesTable.id, packageDateId),
    columns: { outboundRoute: true },
  });
  return extractDepartureCityFromRoute(row?.outboundRoute);
}

router.put("/admin/ai-registrations/:id", requireAiRegistrationAccess() as any, async (req, res) => {
  const parsed = reviewFieldsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid review fields", fields: parsed.error.flatten() });
  const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
  let verifiedOwnedPhoto: string | null = null;
  if (parsed.data.profilePhotoUrl) {
    const existing = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
      columns: { reviewData: true },
    });
    const prevSavedPhoto =
      typeof (existing?.reviewData as Record<string, unknown> | null)?.profilePhotoUrl === "string"
        ? String((existing?.reviewData as Record<string, unknown>).profilePhotoUrl)
        : "";
    if (parsed.data.profilePhotoUrl !== prevSavedPhoto) {
      if (!(await ownsPrivateDocument(parsed.data.profilePhotoUrl, "photos", staffProfile.id))) {
        return res.status(400).json({ error: "Upload the pilgrim photo using your own private file upload." });
      }
      verifiedOwnedPhoto = parsed.data.profilePhotoUrl;
    }
  }
  try {
    const result = await registrationTransaction(async () => {
      const submission = await lockPending(req.params.id);
      const before = (submission.reviewData ?? submission.snapshot) as Record<string, unknown>;
      const prevRevPhoto =
        typeof (submission.reviewData as Record<string, unknown> | null)?.profilePhotoUrl === "string"
          ? String((submission.reviewData as Record<string, unknown>).profilePhotoUrl)
          : "";
      if (
        parsed.data.profilePhotoUrl &&
        parsed.data.profilePhotoUrl !== prevRevPhoto &&
        parsed.data.profilePhotoUrl !== verifiedOwnedPhoto
      ) {
        if (!(await ownsPrivateDocument(parsed.data.profilePhotoUrl, "photos", staffProfile.id))) {
          throw new RegistrationError("Upload the pilgrim photo using your own private file upload.", 400);
        }
      }
      const prevPkg = typeof before.packageId === "string" ? before.packageId.trim() : "";
      const nextPkg = typeof parsed.data.packageId === "string" ? parsed.data.packageId.trim() : "";
      const packageChanged = Boolean(nextPkg && prevPkg && nextPkg !== prevPkg);
      const explicitDepartureCity = parsed.data.departureCity !== undefined;
      const nextPatch: Record<string, unknown> = {
        ...parsed.data,
        ...(packageChanged && parsed.data.packageDateId === undefined ? { packageDateId: "" } : {}),
      };
      if (!explicitDepartureCity) {
        if (typeof parsed.data.packageDateId === "string") {
          const trimmedDateId = parsed.data.packageDateId.trim();
          if (trimmedDateId) {
            const derivedCity = await resolveDepartureCityForPackageDate(trimmedDateId);
            nextPatch.departureCity = derivedCity ?? "";
          } else {
            nextPatch.departureCity = "";
          }
        } else if (packageChanged) {
          nextPatch.departureCity = "";
        }
      }
      const changedFields = Object.keys(nextPatch).filter((key) => before[key] !== nextPatch[key]);
      const nextReviewData = { ...before, ...nextPatch };
      const identityChanged = IDENTITY_DUPLICATE_FIELDS.some((key) => changedFields.includes(key));
      let duplicatePatch: {
        duplicateStatus?: "no_duplicate_detected" | "possible_duplicate" | "duplicate_confirmed";
        duplicateMatches?: unknown;
      } = {};
      if (identityChanged) {
        const snap = (submission.snapshot as Record<string, unknown>) || {};
        const candidate: Record<string, unknown> = { ...snap, ...nextReviewData };
        const duplicate = await detectDuplicate({
          passportNumber: typeof candidate.passportNumber === "string" ? candidate.passportNumber : undefined,
          fullName: typeof candidate.fullName === "string" ? candidate.fullName : undefined,
          dateOfBirth: typeof candidate.dateOfBirth === "string" ? candidate.dateOfBirth : undefined,
          phone: typeof candidate.phone === "string" ? candidate.phone : undefined,
          email: typeof candidate.email === "string" ? candidate.email : undefined,
          passportImageHash: submission.passportImageHash,
          excludeSessionId: submission.sessionId,
          excludeBatchId: typeof snap.bulkId === "string" ? snap.bulkId : undefined,
        });
        duplicatePatch = {
          duplicateStatus: duplicate.status,
          duplicateMatches: duplicate.matches,
        };
        await db
          .update(aiRegistrationSessionsTable)
          .set({
            duplicateStatus: duplicate.status,
            duplicateMatches: duplicate.matches as any,
            duplicateCheckedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(aiRegistrationSessionsTable.id, submission.sessionId));
      }
      const [updated] = await db
        .update(aiRegistrationSubmissionsTable)
        .set({ reviewData: nextReviewData, ...duplicatePatch, updatedAt: new Date() })
        .where(eq(aiRegistrationSubmissionsTable.id, submission.id))
        .returning();
      await db.insert(aiRegistrationAuditTable).values({ id: randomUUID(), submissionId: submission.id, sessionId: submission.sessionId,
        event: "reviewer_edited", actor: `staff:${(req as any).staffProfile.id}`, metadata: { changedFields } });
      return { submission: updated };
    });
    return res.json(result);
  } catch (err) { return reviewError(req, res, err); }
});

/* ── POST /admin/ai-registrations/:id/retry-extraction ───────────────────── */

router.post("/admin/ai-registrations/:id/retry-extraction", requireAiRegistrationAccess() as any, async (req, res) => {
  try {
    const result = await registrationTransaction(async () => {
      const submission = await lockPending(req.params.id);
      if (!submission.passportImageR2Key) throw new RegistrationError("No passport image on file", 400);
      const file = await getFromR2(submission.passportImageR2Key);
      const buffer = await readR2BodyToBuffer(file.body);
      let outcome = await extractPassport(buffer.toString("base64"), file.contentType, { forceProvider: "mistral" });
      if (!outcome.ok) {
        const geminiOutcome = await extractPassport(buffer.toString("base64"), file.contentType, { forceProvider: "gemini" });
        if (geminiOutcome.ok) outcome = geminiOutcome;
      }
      if (!outcome.ok || !outcome.data || !outcome.data.isAcceptableQuality) throw new RegistrationError("Re-extraction failed; complete the fields manually or request a new photo", 422);
      const fields = extractionFields(outcome.data as unknown as Record<string, unknown>);
      const before = (submission.reviewData ?? (submission.snapshot as Record<string, unknown>)) as Record<string, unknown>;
      const snap = (submission.snapshot as Record<string, unknown>) || {};
      // A retry may fill gaps, but must not undo a reviewer's corrections.
      const nextReviewData = { ...before };
      const correctedName = ["firstName", "lastName", "fullName"].some(key =>
        Object.hasOwn(before, key) && before[key] !== snap[key]);
      for (const [key,value] of Object.entries(fields)) {
        if (typeof value !== "string" || !value.trim()) continue;
        if (correctedName && ["firstName","lastName","fullName"].includes(key)) continue;
        if (!Object.hasOwn(before,key) || before[key] === snap[key]) nextReviewData[key] = value.trim();
      }
      const candidate: Record<string, unknown> = { ...snap, ...nextReviewData };
      const duplicate = await detectDuplicate({
        passportNumber: typeof candidate.passportNumber === "string" ? candidate.passportNumber : undefined,
        fullName: typeof candidate.fullName === "string" ? candidate.fullName : undefined,
        dateOfBirth: typeof candidate.dateOfBirth === "string" ? candidate.dateOfBirth : undefined,
        phone: typeof candidate.phone === "string" ? candidate.phone : undefined,
        email: typeof candidate.email === "string" ? candidate.email : undefined,
        passportImageHash: submission.passportImageHash,
        excludeSessionId: submission.sessionId,
      });
      const [updated] = await db
        .update(aiRegistrationSubmissionsTable)
        .set({
          extractionProvider: outcome.provider,
          reviewData: nextReviewData,
          duplicateStatus: duplicate.status,
          duplicateMatches: duplicate.matches,
          updatedAt: new Date(),
        })
        .where(eq(aiRegistrationSubmissionsTable.id, submission.id))
        .returning();
      await db
        .update(aiRegistrationSessionsTable)
        .set({
          extractionResult: outcome.data,
          extractionProvider: outcome.provider,
          duplicateStatus: duplicate.status,
          duplicateMatches: duplicate.matches as any,
          duplicateCheckedAt: new Date(),
          extractionAttempts: sql`${aiRegistrationSessionsTable.extractionAttempts} + 1`,
        })
        .where(eq(aiRegistrationSessionsTable.id, submission.sessionId));
      await db.insert(aiRegistrationAuditTable).values({ id: randomUUID(), submissionId: submission.id, sessionId: submission.sessionId,
        event: "retry_extraction_completed", actor: `staff:${(req as any).staffProfile.id}`, metadata: { provider: outcome.provider } });
      return { submission: updated, extraction: outcome.data, provider: outcome.provider };
    });
    return res.json(result);
  } catch (err) { return reviewError(req, res, err); }
});

/* ── POST /admin/ai-registrations/:id/approve ─────────────────────────────── */

router.post("/admin/ai-registrations/:id/approve", requireAiRegistrationAccess() as any, async (req, res) => {
  const parsed = approveSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid approval fields", fields: parsed.error.flatten() });
  const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
  let verifiedOwnedPhoto: string | null = null;
  if (parsed.data.profilePhotoUrl) {
    const existing = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
      columns: { reviewData: true },
    });
    const prevSavedPhoto =
      typeof (existing?.reviewData as Record<string, unknown> | null)?.profilePhotoUrl === "string"
        ? String((existing?.reviewData as Record<string, unknown>).profilePhotoUrl)
        : "";
    if (parsed.data.profilePhotoUrl !== prevSavedPhoto) {
      if (!(await ownsPrivateDocument(parsed.data.profilePhotoUrl, "photos", staffProfile.id))) {
        return res.status(400).json({ error: "Upload the pilgrim photo using your own private file upload." });
      }
      verifiedOwnedPhoto = parsed.data.profilePhotoUrl;
    }
  }
  try {
    const result = await registrationTransaction(async () => {
      // Serializes duplicate checks across approvals, then locks the submission.
      await db.execute(sql`SELECT pg_advisory_xact_lock(746281009)`);
      await db.execute(sql`SELECT id FROM ai_registration_submissions WHERE id = ${req.params.id} FOR UPDATE`);
      const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({ where: eq(aiRegistrationSubmissionsTable.id, req.params.id) });
      if (!submission) throw new RegistrationError("Submission not found", 404);
      if (submission.status !== "pending_review") throw new RegistrationError(`Submission is already ${submission.status}`, 409);
      const { duplicateOverrideReason, packageDateId, agentId, requestWalletApproval, ...patch } = parsed.data;
      const snap = (submission.snapshot as Record<string, unknown>) || {};
      const rev = (submission.reviewData as Record<string, unknown> | null) || {};
      const merged = { ...snap, ...rev, ...patch, ...(agentId !== undefined ? { agentId } : {}) };
      const fields = reviewFieldsSchema.parse(
        Object.fromEntries(
          Object.entries(merged).filter(
            ([key, val]) => key in reviewFieldsSchema.shape && val !== null && val !== undefined,
          ),
        ),
      );
      const prevRevPhoto = typeof rev.profilePhotoUrl === "string" ? rev.profilePhotoUrl : "";
      if (
        fields.profilePhotoUrl &&
        fields.profilePhotoUrl !== prevRevPhoto &&
        fields.profilePhotoUrl !== verifiedOwnedPhoto
      ) {
        if (!(await ownsPrivateDocument(fields.profilePhotoUrl, "photos", staffProfile.id))) {
          throw new RegistrationError("Upload the pilgrim photo using your own private file upload.", 400);
        }
      }
      if (!fields.packageId || !fields.fullName || !fields.phone || !fields.passportNumber || !fields.dateOfBirth || !fields.passportExpiry) {
        throw new RegistrationError("Package, full name, phone, passport number, date of birth and passport expiry must be completed before approval", 400);
      }
      const validity = passportValidity(fields.passportExpiry, new Intl.DateTimeFormat("sv-SE", {timeZone:"Africa/Lagos"}).format(new Date()));
      if (validity?.blocked) throw new RegistrationError(validity.message,400);
      if (fields.dateOfBirth > new Date().toISOString().slice(0, 10)) throw new RegistrationError("Date of birth cannot be in the future", 400);
      const duplicate = await detectDuplicate({
        ...fields,
        passportImageHash: submission.passportImageHash,
        excludeSessionId: submission.sessionId,
        excludeBatchId: typeof snap.bulkId === "string" ? snap.bulkId : undefined,
      });
      if (duplicate.status === "duplicate_confirmed" && !duplicateOverrideReason) throw new RegistrationError("Duplicate confirmed: an override reason of at least five characters is required", 409);
      const session = await db.query.aiRegistrationSessionsTable.findFirst({ where: eq(aiRegistrationSessionsTable.id, submission.sessionId) });
      if (!session) throw new RegistrationError("Session not found", 404);

      const resolvedAgentId =
        typeof fields.agentId === "string" && fields.agentId.trim()
          ? fields.agentId.trim()
          : undefined;
      let walletRequestAgent: { id: string; userId: string; businessName: string; agentCode: string | null } | null = null;
      if (requestWalletApproval === true) {
        if (!resolvedAgentId) {
          throw new RegistrationError("Select an active Travel Agent to request Agent Wallet approval.", 400);
        }
        if (!(await canStaffChargeWallet(staffProfile))) {
          throw new RegistrationError(
            "Both Register Pilgrim and Payments permissions are required to request Agent Wallet approval.",
            403,
          );
        }
        const agentRow = await db.query.agentsTable.findFirst({
          where: eq(agentsTable.id, resolvedAgentId),
          columns: { id: true, userId: true, businessName: true, companyName: true, agentCode: true, status: true },
        });
        if (!agentRow || agentRow.status !== "active") {
          throw new RegistrationError("Select an active Travel Agent to request Agent Wallet approval.", 400);
        }
        if (agentRow.userId === staffProfile.id) {
          throw new RegistrationError("You cannot request Agent Wallet approval for your own agency.", 400);
        }
        const agentOwner = await db.query.profilesTable.findFirst({
          where: eq(profilesTable.id, agentRow.userId),
          columns: { id: true, role: true, accountStatus: true },
        });
        if (!agentOwner || agentOwner.accountStatus !== "active" || agentOwner.role !== "agent") {
          throw new RegistrationError("Select an active Travel Agent to request Agent Wallet approval.", 400);
        }
        walletRequestAgent = {
          id: agentRow.id,
          userId: agentRow.userId,
          businessName: agentDisplayName(agentRow) || agentRow.businessName,
          agentCode: agentRow.agentCode,
        };
      }

      const resolvedRegisteredByStaffId =
        requestWalletApproval === true
          ? staffProfile.id
          : snap.actorRole === "staff" && typeof snap.actorProfileId === "string" && snap.actorProfileId.trim()
            ? snap.actorProfileId
            : staffProfile.id;
      let resolvedUserId: string | undefined;
      if (snap.actorRole === "user" && typeof snap.actorProfileId === "string" && snap.actorProfileId.trim()) {
        const linkedProfile = await db.query.profilesTable.findFirst({
          where: and(
            eq(profilesTable.id, snap.actorProfileId.trim()),
            eq(profilesTable.accountStatus, "active"),
          ),
          columns: { id: true },
        });
        if (linkedProfile) resolvedUserId = linkedProfile.id;
      }
      const prevPackageId =
        (typeof rev.packageId === "string" && rev.packageId.trim()) ||
        (typeof snap.packageId === "string" && snap.packageId.trim()) ||
        undefined;
      const packageChanged = Boolean(prevPackageId && fields.packageId && fields.packageId !== prevPackageId);
      const resolvedPackageDateId =
        packageDateId !== undefined
          ? (packageDateId.trim() || undefined)
          : packageChanged
            ? undefined
            : (typeof fields.packageDateId === "string" && fields.packageDateId.trim()
                ? fields.packageDateId.trim()
                : undefined);
      const explicitDepartureCity = patch.departureCity !== undefined;
      let resolvedDepartureCity: string | undefined;
      if (explicitDepartureCity) {
        resolvedDepartureCity = patch.departureCity?.trim() || undefined;
      } else if (resolvedPackageDateId) {
        const derivedCity = await resolveDepartureCityForPackageDate(resolvedPackageDateId);
        resolvedDepartureCity =
          derivedCity ??
          (packageDateId !== undefined || packageChanged
            ? undefined
            : (fields.departureCity?.trim() || undefined));
      } else if (packageDateId !== undefined || packageChanged) {
        resolvedDepartureCity = undefined;
      } else {
        resolvedDepartureCity = fields.departureCity?.trim() || undefined;
      }
      const { booking } = await createBooking({
        ...fields,
        pilgrimType: detectPilgrimTypeFromDob(fields.dateOfBirth),
        packageId: fields.packageId,
        packageDateId: resolvedPackageDateId,
        departureCity: resolvedDepartureCity,
        agentId: resolvedAgentId,
        userId: resolvedUserId,
        batchId: snap.bulkId as string | undefined,
        registeredByStaffId: resolvedRegisteredByStaffId,
        requestWalletApproval: requestWalletApproval === true ? true : undefined,
        reviewedById: staffProfile.id,
        source: session.channel === "whatsapp" ? "whatsapp_ai" : "telegram_ai",
        aiSessionId: session.id,
        duplicateStatus: duplicate.status,
        duplicateMatches: duplicate.matches,
        passportCopyUrl: submission.passportImageR2Key ? `/api/admin/ai-registrations/${submission.id}/passport-image` : undefined,
        profilePhotoUrl: fields.profilePhotoUrl || undefined,
      });
      if (requestWalletApproval === true && packageBalanceKobo(booking) <= 0) {
        throw new RegistrationError("Booking has no unpaid balance requiring Agent Wallet approval.", 400);
      }
      const approvedReviewData = {
        ...fields,
        packageDateId: resolvedPackageDateId ?? "",
        departureCity: resolvedDepartureCity ?? "",
      };
      const [updated] = await db.update(aiRegistrationSubmissionsTable).set({ status: "approved", reviewData: approvedReviewData,
        duplicateStatus: duplicate.status, duplicateMatches: duplicate.matches, reviewedById: staffProfile.id,
        reviewedAt: new Date(), duplicateOverrideReason: duplicateOverrideReason ?? null, bookingId: booking.id, updatedAt: new Date() })
        .where(and(eq(aiRegistrationSubmissionsTable.id, submission.id), eq(aiRegistrationSubmissionsTable.status, "pending_review"))).returning();
      await db.update(aiRegistrationSessionsTable).set({ status: "approved", bookingId: booking.id, updatedAt: new Date() }).where(eq(aiRegistrationSessionsTable.id, session.id));
      await db.insert(aiRegistrationAuditTable).values({
        id: randomUUID(),
        sessionId: session.id,
        submissionId: submission.id,
        event: "submission_approved",
        actor: `staff:${staffProfile.id}`,
        metadata: {
          bookingId: booking.id,
          duplicateOverrideReason,
          agentId: resolvedAgentId ?? null,
          requestWalletApproval: requestWalletApproval === true,
        },
      });
      await db.insert(userActivityTable).values({ id: randomUUID(), userId: staffProfile.id, eventType: "ai_registration_approved", bookingId: booking.id });
      const timing = holdNotice(booking.capacityHoldExpiresAt);
      const remaining = timing.length ? await inventoryLine(db, booking.packageId, booking.packageDateId) : "";
      await enqueueOutcome(session, submission.id, "approved", booking.reference, [...timing, remaining].filter(Boolean));

      const pkg = booking.packageId
        ? await db.query.packagesTable.findFirst({
            where: eq(packagesTable.id, booking.packageId),
            columns: { name: true },
          })
        : null;
      const approvedPackageName = pkg?.name ?? null;

      let walletNotifiedChannels: string[] = [];
      if (requestWalletApproval === true && walletRequestAgent) {
        const snapshot = approvalSnapshot(booking);
        const notified = await notifyAgentWalletRequest(
          {
            booking,
            snapshot,
            staffName: staffProfile.fullName,
            packageName: approvedPackageName,
            agent: walletRequestAgent,
          },
          db,
        );
        walletNotifiedChannels = notified?.notifiedChannels ?? [];
        await db.insert(aiRegistrationAuditTable).values({
          id: randomUUID(),
          sessionId: session.id,
          submissionId: updated.id,
          event: "admin_wallet_approval_requested",
          actor: `staff:${staffProfile.id}`,
          metadata: {
            bookingId: booking.id,
            agentId: walletRequestAgent.id,
            snapshot,
            notifiedChannels: walletNotifiedChannels,
          },
        });
        await db.insert(userActivityTable).values({
          id: randomUUID(),
          userId: staffProfile.id,
          eventType: "wallet_approval_requested",
          bookingId: booking.id,
          metadata: {
            submissionId: updated.id,
            agentId: walletRequestAgent.id,
            notifiedChannels: walletNotifiedChannels,
          },
        });
      }

      return {
        submission: updated,
        booking,
        session,
        approvedPackageName,
        requestWalletApproval: requestWalletApproval === true,
        walletRequestAgent,
        walletNotifiedChannels,
      };
    });

    const { approvedPackageName } = result;

    if (result.requestWalletApproval && result.walletRequestAgent) {
      return res.json({
        submission: result.submission,
        booking: {
          ...result.booking,
          packageName: approvedPackageName,
          agentName: result.walletRequestAgent.businessName,
          agentCode: result.walletRequestAgent.agentCode,
          walletRequested: true,
        },
        paymentCheckout: null,
        paymentCheckoutError: null,
        walletApprovalRequested: true,
        walletNotifiedChannels: result.walletNotifiedChannels,
      });
    }

    let paymentCheckout: ChannelPaystackCheckout | null = null;
    let paymentCheckoutError: string | null = null;
    if (packageBalanceKobo(result.booking) > 0) {
      try {
        paymentCheckout = await createChannelPaystackPaymentLink(result.booking);
        if (paymentCheckout) {
          await enqueueChannelPaymentLink(result.session, result.booking, paymentCheckout, {
            dedupeKey: `paystack_link:${result.booking.id}`,
            packageName: approvedPackageName,
          });
          await db.insert(aiRegistrationAuditTable).values({
            id: randomUUID(),
            sessionId: result.session.id,
            submissionId: result.submission.id,
            event: "payment_link_sent",
            actor: `staff:${staffProfile.id}`,
            metadata: {
              bookingId: result.booking.id,
              reference: paymentCheckout.reference,
              amountNgn: paymentCheckout.amountNgn,
              reused: Boolean(paymentCheckout.reused),
              autoSentOnApproval: true,
            },
          });
        }
      } catch (err) {
        // Never block approval if Paystack initialization is temporarily unavailable
        paymentCheckoutError =
          err instanceof ChannelPaystackError
            ? err.message
            : "Paystack payment link could not be generated automatically. Use 'Send Payment Link' to retry.";
      }
    }
    const approvedAgentMap = result.booking.agentId
      ? await fetchActiveAgentMap([result.booking.agentId])
      : new Map();
    const approvedAgent = result.booking.agentId ? (approvedAgentMap.get(result.booking.agentId) ?? null) : null;

    return res.json({
      submission: result.submission,
      booking: {
        ...result.booking,
        packageName: approvedPackageName,
        agentName: agentDisplayName(approvedAgent),
        agentCode: approvedAgent?.agentCode ?? null,
        walletRequested: false,
      },
      paymentCheckout,
      paymentCheckoutError,
      walletApprovalRequested: false,
    });
  } catch (err) { return reviewError(req, res, err); }
});

/* ── POST /admin/ai-registrations/:id/request-wallet-approval ─────────────── */

router.post("/admin/ai-registrations/:id/request-wallet-approval", requireAiRegistrationAccess() as any, async (req, res) => {
  const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
  try {
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
    });
    if (!submission) return res.status(404).json({ error: "Submission not found" });
    if (submission.status !== "approved" || !submission.bookingId) {
      return res.status(409).json({ error: "Approve this registration before requesting Agent Wallet approval." });
    }

    const outcome = await requestBookingWalletApproval({
      bookingId: submission.bookingId,
      staffProfileId: staffProfile.id,
      staffRole: staffProfile.role,
    });

    await db.insert(aiRegistrationAuditTable).values({
      id: randomUUID(),
      sessionId: submission.sessionId,
      submissionId: submission.id,
      event: "admin_wallet_approval_requested",
      actor: `staff:${staffProfile.id}`,
      metadata: {
        bookingId: submission.bookingId,
        snapshot: outcome.snapshot,
        notifiedChannels: outcome.notifiedChannels,
      },
    });
    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: staffProfile.id,
      eventType: "wallet_approval_requested",
      bookingId: submission.bookingId,
      metadata: {
        submissionId: submission.id,
        notifiedChannels: outcome.notifiedChannels,
      },
    });

    return res.status(200).json({
      requested: true,
      notifiedChannels: outcome.notifiedChannels,
      bookingId: submission.bookingId,
    });
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      return res.status(err.status).json({ error: err.message });
    }
    return reviewError(req, res, err);
  }
});

/* ── POST /admin/ai-registrations/:id/payment-link — generate & send full-amount Paystack link ── */

const paymentLinkRequestSchema = z.object({
  sendToChat: z.boolean().default(true),
  regenerate: z.boolean().default(false),
  customMessage: z.string().trim().max(500).optional(),
}).strict();

router.post("/admin/ai-registrations/:id/payment-link", requireAiRegistrationAccess() as any, async (req, res) => {
  const parsed = paymentLinkRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payment link options. Full payment is required.", fields: parsed.error.flatten() });
  }
  const staffProfile = (req as any).staffProfile as typeof profilesTable.$inferSelect;
  try {
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
    });
    if (!submission) return res.status(404).json({ error: "Submission not found" });
    if (submission.status !== "approved" || !submission.bookingId) {
      return res.status(409).json({ error: "Approve this registration before generating a Paystack payment link." });
    }

    const [initialBooking, session] = await Promise.all([
      db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, submission.bookingId) }),
      db.query.aiRegistrationSessionsTable.findFirst({ where: eq(aiRegistrationSessionsTable.id, submission.sessionId) }),
    ]);
    if (!initialBooking) return res.status(404).json({ error: "Linked booking not found" });
    if (!session) return res.status(404).json({ error: "Registration session not found" });

    if (initialBooking.status === "cancelled" || initialBooking.isArchived) {
      throw new ChannelPaystackError("Cannot generate a payment link for a cancelled or archived booking.", 409);
    }
    if (packageBalanceKobo(initialBooking) <= 0) {
      throw new ChannelPaystackError("This booking is already paid in full.", 409);
    }

    // Initialize Paystack checkout FIRST so a disabled/failing Paystack gateway (502/503)
    // never destroys an active Agent Wallet Approval.
    const paymentCheckout = await createChannelPaystackPaymentLink(initialBooking, {
      regenerate: parsed.data.regenerate,
    });

    // Only after Paystack returns a checkout URL, lock `bookings` FIRST, clear
    // `walletRequested: false`, and revoke any open `wallet_approvals` SECOND
    // (matching `walletApprovals.ts` lock order to prevent AB-BA deadlocks).
    let booking = initialBooking;
    const clearedWalletApproval = await registrationTransaction(async () => {
      await db.execute(sql`SELECT id FROM bookings WHERE id = ${initialBooking.id} FOR UPDATE`);
      const freshBooking = await db.query.bookingsTable.findFirst({
        where: eq(bookingsTable.id, initialBooking.id),
      });
      if (!freshBooking) return { revokedCount: 0, clearedWalletRequest: false };

      const hadWalletRequested = requestedWallet(freshBooking);
      const openApprovalRow = await db.query.walletApprovalsTable.findFirst({
        where: and(
          eq(walletApprovalsTable.bookingId, freshBooking.id),
          isNull(walletApprovalsTable.revokedAt),
          isNull(walletApprovalsTable.spentAt),
        ),
        columns: { id: true },
      });

      if (hadWalletRequested || openApprovalRow) {
        const existingCustomData =
          freshBooking.customData && typeof freshBooking.customData === "object" && !Array.isArray(freshBooking.customData)
            ? (freshBooking.customData as Record<string, unknown>)
            : {};
        const [updatedBooking] = await db
          .update(bookingsTable)
          .set({
            customData: { ...existingCustomData, walletRequested: false },
            updatedAt: new Date(),
          })
          .where(eq(bookingsTable.id, freshBooking.id))
          .returning();
        if (updatedBooking) booking = updatedBooking;

        const revokedApprovals = await db
          .update(walletApprovalsTable)
          .set({ revokedAt: sql`clock_timestamp()` })
          .where(
            and(
              eq(walletApprovalsTable.bookingId, freshBooking.id),
              isNull(walletApprovalsTable.revokedAt),
              isNull(walletApprovalsTable.spentAt),
            ),
          )
          .returning({ id: walletApprovalsTable.id });

        return { revokedCount: revokedApprovals.length, clearedWalletRequest: hadWalletRequested };
      }

      booking = freshBooking;
      return { revokedCount: 0, clearedWalletRequest: false };
    });

    const [pkg, agentMap] = await Promise.all([
      booking.packageId
        ? db.query.packagesTable.findFirst({
            where: eq(packagesTable.id, booking.packageId),
            columns: { name: true },
          })
        : Promise.resolve(null),
      fetchActiveAgentMap([booking.agentId]),
    ]);
    const packageName = pkg?.name ?? null;
    const agentRow = booking.agentId ? (agentMap.get(booking.agentId) ?? null) : null;

    if (parsed.data.sendToChat) {
      await enqueueChannelPaymentLink(session, booking, paymentCheckout, {
        customMessage: parsed.data.customMessage,
        packageName,
        dedupeKey: `paystack_link:${booking.id}:${paymentCheckout.reference}:${randomUUID().slice(0, 8)}`,
      });
    }

    await db.insert(aiRegistrationAuditTable).values({
      id: randomUUID(),
      sessionId: session.id,
      submissionId: submission.id,
      event: parsed.data.sendToChat ? "payment_link_sent" : "payment_link_generated",
      actor: `staff:${staffProfile.id}`,
      metadata: {
        bookingId: booking.id,
        reference: paymentCheckout.reference,
        amountNgn: paymentCheckout.amountNgn,
        reused: Boolean(paymentCheckout.reused),
        sendToChat: parsed.data.sendToChat,
        ...(clearedWalletApproval.revokedCount > 0 || clearedWalletApproval.clearedWalletRequest
          ? {
              revokedWalletApprovals: clearedWalletApproval.revokedCount,
              clearedWalletRequest: clearedWalletApproval.clearedWalletRequest,
            }
          : {}),
      },
    });
    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: staffProfile.id,
      eventType: parsed.data.sendToChat ? "ai_payment_link_sent" : "ai_payment_link_generated",
      bookingId: booking.id,
      metadata: {
        submissionId: submission.id,
        channel: session.channel,
        amountNgn: paymentCheckout.amountNgn,
        reference: paymentCheckout.reference,
      },
    });

    return res.json({
      paymentCheckout,
      sentToChat: parsed.data.sendToChat,
      channel: session.channel,
      booking: summarizeBooking(booking, packageName, agentRow),
    });
  } catch (err) {
    if (err instanceof ChannelPaystackError) {
      return res.status(err.status).json({ error: err.message });
    }
    return reviewError(req, res, err);
  }
});

/* ── POST /admin/ai-registrations/:id/reject ──────────────────────────────── */

router.post("/admin/ai-registrations/:id/reject", requireAiRegistrationAccess() as any, async (req, res) => {
  const parsed = rejectSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "A rejection reason of at least three characters is required" });
  try {
    const result = await registrationTransaction(async () => {
      const submission = await lockPending(req.params.id);
      const [updated] = await db.update(aiRegistrationSubmissionsTable).set({ status: "rejected", rejectionReason: parsed.data.reason,
        reviewedById: (req as any).staffProfile.id, reviewedAt: new Date(), updatedAt: new Date() }).where(eq(aiRegistrationSubmissionsTable.id, submission.id)).returning();
      await db.update(aiRegistrationSessionsTable).set({ status: "rejected", updatedAt: new Date() }).where(eq(aiRegistrationSessionsTable.id, submission.sessionId));
      await db.insert(aiRegistrationAuditTable).values({ id: randomUUID(), submissionId: submission.id, sessionId: submission.sessionId,
        event: "submission_rejected", actor: `staff:${(req as any).staffProfile.id}` });
      const session = await db.query.aiRegistrationSessionsTable.findFirst({ where: eq(aiRegistrationSessionsTable.id, submission.sessionId) });
      if (session) await enqueueOutcome(session, submission.id, "rejected", "Contact staff for assistance");
      return { submission: updated };
    });
    return res.json(result);
  } catch (err) { return reviewError(req, res, err); }
});

/* ── GET /admin/ai-registrations/stats ────────────────────────────────────── */


async function readR2BodyToBuffer(body: unknown): Promise<Buffer> {
  const b = body as any;
  if (!b) throw new RegistrationError("Passport image body is empty", 422);
  if (typeof b.transformToByteArray === "function") {
    return Buffer.from(await b.transformToByteArray());
  }
  const chunks: Buffer[] = [];
  for await (const chunk of b as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function lockPending(id: string) {
  await db.execute(sql`SELECT id FROM ai_registration_submissions WHERE id = ${id} FOR UPDATE`);
  const row = await db.query.aiRegistrationSubmissionsTable.findFirst({ where: eq(aiRegistrationSubmissionsTable.id, id) });
  if (!row) throw new RegistrationError("Submission not found", 404);
  if (row.status !== "pending_review") throw new RegistrationError(`Submission is already ${row.status}`, 409);
  return row;
}
function reviewError(req: Request, res: Response, err: unknown) {
  if (err instanceof RegistrationError) return res.status(err.status).json({ error: err.message });
  if ((err as any)?.name === "ZodError") return res.status(400).json({ error: "Please complete valid pilgrim details" });
  req.log.error("AI registration review failed");
  return res.status(500).json({ error: "Review failed. Please retry." });
}
type AgentSummaryRow = {
  id: string;
  businessName: string;
  companyName: string | null;
  agentCode: string | null;
};

function agentDisplayName(agent: Pick<AgentSummaryRow, "businessName" | "companyName"> | null | undefined): string | null {
  if (!agent) return null;
  return agent.businessName?.trim() || agent.companyName?.trim() || null;
}

function resolveSubmissionAgentId(
  rev: Record<string, unknown> | null | undefined,
  snap: Record<string, unknown> | null | undefined,
): string | null {
  if (rev && typeof rev.agentId === "string") {
    const trimmed = rev.agentId.trim();
    return trimmed || null;
  }
  if (snap && typeof snap.agentId === "string") {
    const trimmed = snap.agentId.trim();
    return trimmed || null;
  }
  return null;
}

async function fetchActiveAgentMap(agentIds: Array<string | null | undefined>): Promise<Map<string, AgentSummaryRow>> {
  const uniqueIds = [...new Set(agentIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))];
  if (!uniqueIds.length) return new Map();
  const rows = await db
    .select({
      id: agentsTable.id,
      businessName: agentsTable.businessName,
      companyName: agentsTable.companyName,
      agentCode: agentsTable.agentCode,
    })
    .from(agentsTable)
    .where(and(inArray(agentsTable.id, uniqueIds), eq(agentsTable.status, "active")));
  return new Map(rows.map((a) => [a.id, a]));
}

async function canStaffChargeWallet(profile: { id: string; role: string; accountStatus?: string }): Promise<boolean> {
  if (profile.accountStatus && profile.accountStatus !== "active") return false;
  if (profile.role === "admin" || profile.role === "super_admin") return true;
  if (profile.role !== "staff") return false;
  const grants = await db
    .select({ permission: staffPermissionsTable.permission })
    .from(staffPermissionsTable)
    .where(
      and(
        eq(staffPermissionsTable.userId, profile.id),
        inArray(staffPermissionsTable.permission, ["register_pilgrim", "payments"]),
      ),
    );
  return new Set(grants.map((g) => g.permission)).size === 2;
}

type VisaSummaryRow = {
  status: string;
  visaNumber: string | null;
  notes: string | null;
};

async function fetchLatestVisaMap(bookingIds: string[]): Promise<Map<string, VisaSummaryRow>> {
  const uniqueIds = [...new Set(bookingIds.filter((id) => typeof id === "string" && id.trim().length > 0))];
  if (!uniqueIds.length) return new Map();
  const rows = await db
    .select({
      bookingId: visaApplicationsTable.bookingId,
      status: visaApplicationsTable.status,
      visaNumber: visaApplicationsTable.visaNumber,
      notes: visaApplicationsTable.notes,
    })
    .from(visaApplicationsTable)
    .where(inArray(visaApplicationsTable.bookingId, uniqueIds))
    .orderBy(desc(visaApplicationsTable.updatedAt), desc(visaApplicationsTable.createdAt));

  const map = new Map<string, VisaSummaryRow>();
  for (const row of rows) {
    if (!map.has(row.bookingId)) {
      map.set(row.bookingId, {
        status: row.status,
        visaNumber: row.visaNumber ?? null,
        notes: row.notes ?? null,
      });
    }
  }
  return map;
}

function summarizeBooking(
  b: {
    id: string;
    reference: string | null;
    status: string;
    totalPrice: string;
    amountPaid: string;
    packageId: string;
    agentId?: string | null;
    registeredByStaffId?: string | null;
    passportStatus?: string | null;
    passportStatusNotes?: string | null;
    passportStatusUpdatedAt?: Date | string | null;
    visaNumber?: string | null;
    roomPreference?: string | null;
    specialRequests?: string | null;
    specialRequestAddons?: unknown;
    specialRequestTotal?: string | number | null;
    customData?: unknown;
    isArchived?: boolean;
  },
  packageName: string | null = null,
  agent: Pick<AgentSummaryRow, "businessName" | "companyName" | "agentCode"> | null = null,
  visa: VisaSummaryRow | null = null,
) {
  const balanceNgn = Math.max(0, Number((packageBalanceKobo(b) / 100).toFixed(2)));
  const customData =
    b.customData && typeof b.customData === "object" && !Array.isArray(b.customData)
      ? (b.customData as Record<string, unknown>)
      : {};
  const rawLogs = Array.isArray(customData.departmentLogs) ? customData.departmentLogs : [];
  const departmentLogs = rawLogs.filter(
    (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"),
  );
  const activeDepartment =
    typeof customData.activeDepartment === "string" ? customData.activeDepartment : null;

  return {
    id: b.id,
    reference: b.reference || b.id.slice(0, 8),
    status: b.status,
    totalPrice: Number(b.totalPrice || 0),
    amountPaid: Number(b.amountPaid || 0),
    balanceNgn,
    packageId: b.packageId,
    packageName,
    agentId: b.agentId ?? null,
    agentName: agentDisplayName(agent),
    agentCode: agent?.agentCode ?? null,
    registeredByStaffId: b.registeredByStaffId ?? null,
    walletRequested: requestedWallet(b as any),
    isArchived: Boolean(b.isArchived),
    passportStatus: b.passportStatus ?? null,
    passportStatusNotes: b.passportStatusNotes ?? null,
    passportStatusUpdatedAt: b.passportStatusUpdatedAt ?? null,
    visaStatus: visa?.status ?? null,
    visaNumber: visa?.visaNumber ?? b.visaNumber ?? null,
    visaNotes: visa?.notes ?? null,
    roomPreference: b.roomPreference ?? null,
    specialRequests: b.specialRequests ?? null,
    specialRequestAddons: parseBookingSpecialRequestSnapshots(b.specialRequestAddons),
    specialRequestTotal: Number(b.specialRequestTotal ?? 0),
    activeDepartment,
    departmentLogs,
  };
}

async function enqueueOutcome(session: { channel: "whatsapp" | "telegram"; channelUserId: string; id: string }, id: string, status: string, reference: string, details: string[] = []) {
  const config = await getRegistrationConfig();
  const waProvider = session.channel === "whatsapp" ? resolveWhatsAppProvider(config) : null;
  const template = session.channel === "whatsapp" && waProvider === "meta" && config.whatsappReviewTemplate ? {
    name: config.whatsappReviewTemplate, language: config.whatsappTemplateLanguage, parameters: [status, reference],
  } : undefined;
  const twilioContent = session.channel === "whatsapp" && waProvider === "twilio" && config.twilioReviewContentSid ? {
    contentSid: config.twilioReviewContentSid, variables: { "1": status, "2": reference },
  } : undefined;
  await enqueueReply(
    session.channel,
    session.channelUserId,
    {
      text: [`Your registration was ${status}. ${reference}`, ...details].join("\n"),
      ...(template ? { template } : {}),
      ...(twilioContent ? { twilioContent } : {}),
    },
    `review:${id}:${status}`,
    session.id,
  );
}
export default router;
