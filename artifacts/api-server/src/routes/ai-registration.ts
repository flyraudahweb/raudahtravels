import { getRegistrationConfig, resolveWhatsAppProvider } from "../services/registration/config";
import { Router, type Request, type Response, type NextFunction } from "express";
import { getAuth } from "@clerk/express";
import { registrationDb as db, registrationTransaction } from "../services/registration/database";
import { approveSchema, reviewFieldsSchema, rejectSchema, extractionFields } from "../services/registration/validation";
import { enqueueReply, rowsOf } from "../services/channels/ChannelQueue";
import { purgeRetainedMedia } from "../services/registration/RetentionService";
import { randomUUID } from "node:crypto";
import {
  profilesTable, staffPermissionsTable, userActivityTable, bookingsTable, packagesTable,
  aiRegistrationSessionsTable, aiRegistrationSubmissionsTable, aiRegistrationAuditTable,
} from "@workspace/db";
import { eq, and, desc, ilike, sql, or, inArray } from "drizzle-orm";
import { z } from "zod";
import { createBooking, RegistrationError } from "../services/registration/RegistrationService";
import { detectDuplicate } from "../services/registration/DuplicateDetectionService";
import { extractPassport } from "../services/passport/PassportExtractionService";
import { getFromR2 } from "../lib/r2";
import {
  ChannelPaystackError,
  createChannelPaystackPaymentLink,
  getLatestBookingPaymentLinks,
  type ChannelPaystackCheckout,
} from "../services/payments/channelPaystack";
import { packageBalanceKobo } from "../services/payments/packagePaystack";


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
    const { status, channel, duplicateStatus, q, page: pageStr = "1", limit: limitStr = "20" } = req.query as Record<string, string>;
    if ((status && !["pending_review", "approved", "rejected"].includes(status)) || (channel && !["whatsapp", "telegram"].includes(channel)) ||
      (duplicateStatus && !["duplicate_confirmed", "possible_duplicate", "no_duplicate_detected"].includes(duplicateStatus)) || (q && (typeof q !== "string" || q.length > 200))) {
      return res.status(400).json({ error: "Invalid list filters" });
    }
    const page = Math.max(1, Math.min(100000, parseInt(pageStr) || 1));
    const limit = Math.min(100, Math.max(1, parseInt(limitStr) || 20));

    const conditions: any[] = [];
    if (status) conditions.push(eq(aiRegistrationSubmissionsTable.status, status as any));
    if (duplicateStatus) conditions.push(eq(aiRegistrationSubmissionsTable.duplicateStatus, duplicateStatus as any));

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

    const bookingIds = rows
      .map((r) => r.submission.bookingId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const [bookingRows, paymentLinks] = await Promise.all([
      bookingIds.length
        ? db
            .select({
              id: bookingsTable.id,
              reference: bookingsTable.reference,
              status: bookingsTable.status,
              totalPrice: bookingsTable.totalPrice,
              amountPaid: bookingsTable.amountPaid,
              packageId: bookingsTable.packageId,
              isArchived: bookingsTable.isArchived,
            })
            .from(bookingsTable)
            .where(inArray(bookingsTable.id, bookingIds))
        : Promise.resolve([]),
      getLatestBookingPaymentLinks(bookingIds).catch(() => new Map()),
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
    const packageRows = packageIds.length
      ? await db
          .select({ id: packagesTable.id, name: packagesTable.name })
          .from(packagesTable)
          .where(inArray(packagesTable.id, packageIds))
      : [];
    const packageNameMap = new Map(packageRows.map((p) => [p.id, p.name]));
    const bookingMap = new Map(
      bookingRows.map((b) => [b.id, summarizeBooking(b, packageNameMap.get(b.packageId) ?? null)]),
    );

    return res.json({
      submissions: rows.map((r) => {
        const snap = (r.submission.snapshot as Record<string, unknown>) || {};
        const rev = (r.submission.reviewData as Record<string, unknown> | null) || {};
        const bookingId = r.submission.bookingId;
        const bookingSummary = bookingId ? (bookingMap.get(bookingId) ?? null) : null;
        const pkgId = String(bookingSummary?.packageId || rev.packageId || snap.packageId || "");
        return {
          ...r.submission,
          channel: r.session.channel,
          displayName: r.session.displayName,
          phone: r.session.phone,
          actorRole: typeof snap.actorRole === "string" ? snap.actorRole : "user",
          actorName: typeof snap.actorName === "string" ? snap.actorName : null,
          agentId: typeof snap.agentId === "string" ? snap.agentId : null,
          agentName: typeof snap.agentName === "string" ? snap.agentName : null,
          packageName: pkgId ? (packageNameMap.get(pkgId) ?? null) : null,
          booking: bookingSummary,
          activePaymentLink: bookingId ? (paymentLinks.get(bookingId) ?? null) : null,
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

    return res.json({
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.count)])),
      byChannel: Object.fromEntries(byChannel.map((r) => [r.channel, Number(r.count)])),
      byProvider: Object.fromEntries(byProvider.map((r) => [r.provider ?? "none", Number(r.count)])),
      byDuplicateStatus: Object.fromEntries(byDuplicateStatus.map((r) => [r.duplicateStatus ?? "none", Number(r.count)])),
      geminiFallbackCount: Number(fallbackCount),
      queue: rowsOf(await db.execute(sql`SELECT direction, status, count(*)::int AS count, min(created_at) AS oldest FROM ai_registration_jobs GROUP BY direction, status`)),
      extraction: rowsOf(await db.execute(sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE extraction_provider IS NOT NULL)::int AS succeeded FROM ai_registration_submissions`))[0],
    });
  },
);

router.post("/admin/ai-registrations/purge", requireAiRegistrationAccess() as any, async (_req, res) => {
  const purged = await purgeRetainedMedia();
  return res.json({ purged });
});
router.get("/admin/ai-registrations/jobs", requireAiRegistrationAccess() as any, async (_req, res) => {
  return res.json({ jobs: rowsOf(await db.execute(sql`SELECT id, direction, channel, attempts, created_at, last_error FROM ai_registration_jobs WHERE status = 'failed' ORDER BY created_at LIMIT 100`)) });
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
  return res.status(skipped ? 200 : 409).json({ skipped });
});
router.post("/admin/ai-registrations/jobs/:jobId/retry", requireAiRegistrationAccess() as any, async (req, res) => {
  const rows = rowsOf(await db.execute(sql`UPDATE ai_registration_jobs SET status = 'pending', attempts = 0, available_at = now(), last_error = NULL
    WHERE id = ${req.params.jobId} AND status = 'failed' AND payload <> '{}'::jsonb RETURNING id`));
  if (!rows.length) return res.status(409).json({ error: "Job is not retryable" });
  return res.json({ retried: true });
});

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
          where: eq(aiRegistrationAuditTable.sessionId, session.id),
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

    let bookingSummary: ReturnType<typeof summarizeBooking> | null = null;
    let activePaymentLink = null;
    if (submission.bookingId) {
      const [bookingRow, linksMap] = await Promise.all([
        db.query.bookingsTable.findFirst({
          where: eq(bookingsTable.id, submission.bookingId),
          columns: {
            id: true,
            reference: true,
            status: true,
            totalPrice: true,
            amountPaid: true,
            packageId: true,
            isArchived: true,
          },
        }),
        getLatestBookingPaymentLinks([submission.bookingId]).catch(() => new Map()),
      ]);
      if (bookingRow) {
        const pkg = bookingRow.packageId
          ? await db.query.packagesTable.findFirst({
              where: eq(packagesTable.id, bookingRow.packageId),
              columns: { name: true },
            })
          : null;
        bookingSummary = summarizeBooking(bookingRow, pkg?.name ?? null);
      }
      activePaymentLink = linksMap.get(submission.bookingId) ?? null;
    }

    await db.insert(aiRegistrationAuditTable).values({
      id: randomUUID(),
      submissionId: submission.id,
      sessionId: session?.id,
      event: "ai_registration_viewed",
      actor: `staff:${(req as any).staffProfile?.id ?? "unknown"}`,
    });

    await db.insert(userActivityTable).values({ id: randomUUID(), userId: (req as any).staffProfile.id,
      eventType: "ai_registration_viewed", metadata: { submissionId: submission.id } });
    return res.json({
      submission,
      session,
      booking: bookingSummary,
      activePaymentLink,
      passportImageUrl: passportSignedUrl,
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
        body.pipe(res);
      } else {
        res.send(Buffer.from(await body.transformToByteArray()));
      }
      return;
    } catch (err: any) {
      req.log.error("Failed to fetch passport image from R2");
      return res.status(500).json({ error: "Failed to load passport image" });
    }
  },
);

/* ── PUT /admin/ai-registrations/:id — staff corrections ─────────────────── */

router.put("/admin/ai-registrations/:id", requireAiRegistrationAccess() as any, async (req, res) => {
  const parsed = reviewFieldsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid review fields", fields: parsed.error.flatten() });
  try {
    const result = await registrationTransaction(async () => {
      const submission = await lockPending(req.params.id);
      const before = (submission.reviewData ?? submission.snapshot) as Record<string, unknown>;
      const changedFields = Object.keys(parsed.data).filter((key) => before[key] !== (parsed.data as any)[key]);
      const [updated] = await db.update(aiRegistrationSubmissionsTable).set({ reviewData: { ...before, ...parsed.data }, updatedAt: new Date() })
        .where(eq(aiRegistrationSubmissionsTable.id, submission.id)).returning();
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
      const [updated] = await db.update(aiRegistrationSubmissionsTable).set({ extractionProvider: outcome.provider,
        reviewData: { ...(submission.reviewData ?? submission.snapshot as Record<string, unknown>), ...fields }, updatedAt: new Date() })
        .where(eq(aiRegistrationSubmissionsTable.id, submission.id)).returning();
      await db.update(aiRegistrationSessionsTable).set({ extractionResult: outcome.data, extractionProvider: outcome.provider,
        extractionAttempts: sql`${aiRegistrationSessionsTable.extractionAttempts} + 1` }).where(eq(aiRegistrationSessionsTable.id, submission.sessionId));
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
  try {
    const result = await registrationTransaction(async () => {
      // Serializes duplicate checks across approvals, then locks the submission.
      await db.execute(sql`SELECT pg_advisory_xact_lock(746281009)`);
      await db.execute(sql`SELECT id FROM ai_registration_submissions WHERE id = ${req.params.id} FOR UPDATE`);
      const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({ where: eq(aiRegistrationSubmissionsTable.id, req.params.id) });
      if (!submission) throw new RegistrationError("Submission not found", 404);
      if (submission.status !== "pending_review") throw new RegistrationError(`Submission is already ${submission.status}`, 409);
      const { duplicateOverrideReason, packageDateId, agentId, ...patch } = parsed.data;
      const snap = (submission.snapshot as Record<string, unknown>) || {};
      const merged = { ...snap, ...(submission.reviewData as Record<string, unknown> ?? {}), ...patch };
      const fields = reviewFieldsSchema.parse(
        Object.fromEntries(
          Object.entries(merged).filter(
            ([key, val]) => key in reviewFieldsSchema.shape && val !== null && val !== undefined,
          ),
        ),
      );
      if (!fields.packageId || !fields.fullName || !fields.phone || !fields.passportNumber || !fields.dateOfBirth || !fields.passportExpiry) {
        throw new RegistrationError("Package, full name, phone, passport number, date of birth and passport expiry must be completed before approval", 400);
      }
      if (fields.passportExpiry <= new Date().toISOString().slice(0, 10)) throw new RegistrationError("Passport has expired", 400);
      if (fields.dateOfBirth > new Date().toISOString().slice(0, 10)) throw new RegistrationError("Date of birth cannot be in the future", 400);
      const duplicate = await detectDuplicate({ ...fields, passportImageHash: submission.passportImageHash, excludeSessionId: submission.sessionId });
      if (duplicate.status === "duplicate_confirmed" && !duplicateOverrideReason) throw new RegistrationError("Duplicate confirmed: an override reason of at least five characters is required", 409);
      const session = await db.query.aiRegistrationSessionsTable.findFirst({ where: eq(aiRegistrationSessionsTable.id, submission.sessionId) });
      if (!session) throw new RegistrationError("Session not found", 404);
      const resolvedAgentId =
        agentId ?? (typeof snap.agentId === "string" && snap.agentId.trim() ? snap.agentId : undefined);
      const resolvedRegisteredByStaffId =
        snap.actorRole === "staff" && typeof snap.actorProfileId === "string" && snap.actorProfileId.trim()
          ? snap.actorProfileId
          : (req as any).staffProfile.id;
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
      const { booking } = await createBooking({ ...fields, packageId: fields.packageId, packageDateId, agentId: resolvedAgentId,
        userId: resolvedUserId,
        batchId: snap.bulkId as string | undefined,
        registeredByStaffId: resolvedRegisteredByStaffId, reviewedById: (req as any).staffProfile.id,
        source: session.channel === "whatsapp" ? "whatsapp_ai" : "telegram_ai", aiSessionId: session.id,
        duplicateStatus: duplicate.status, duplicateMatches: duplicate.matches,
        passportCopyUrl: submission.passportImageR2Key ? `/api/admin/ai-registrations/${submission.id}/passport-image` : undefined,
        profilePhotoUrl: fields.profilePhotoUrl || undefined });
      const [updated] = await db.update(aiRegistrationSubmissionsTable).set({ status: "approved", reviewData: fields,
        duplicateStatus: duplicate.status, duplicateMatches: duplicate.matches, reviewedById: (req as any).staffProfile.id,
        reviewedAt: new Date(), duplicateOverrideReason: duplicateOverrideReason ?? null, bookingId: booking.id, updatedAt: new Date() })
        .where(and(eq(aiRegistrationSubmissionsTable.id, submission.id), eq(aiRegistrationSubmissionsTable.status, "pending_review"))).returning();
      await db.update(aiRegistrationSessionsTable).set({ status: "approved", bookingId: booking.id, updatedAt: new Date() }).where(eq(aiRegistrationSessionsTable.id, session.id));
      await db.insert(aiRegistrationAuditTable).values({ id: randomUUID(), sessionId: session.id, submissionId: submission.id,
        event: "submission_approved", actor: `staff:${(req as any).staffProfile.id}`, metadata: { bookingId: booking.id, duplicateOverrideReason } });
      await db.insert(userActivityTable).values({ id: randomUUID(), userId: (req as any).staffProfile.id, eventType: "ai_registration_approved", bookingId: booking.id });
      await enqueueOutcome(session, submission.id, "approved", booking.reference);
      return { submission: updated, booking, session };
    });
    let paymentCheckout: ChannelPaystackCheckout | null = null;
    let paymentCheckoutError: string | null = null;
    let approvedPackageName: string | null = null;
    try {
      const pkg = result.booking.packageId
        ? await db.query.packagesTable.findFirst({
            where: eq(packagesTable.id, result.booking.packageId),
            columns: { name: true },
          })
        : null;
      approvedPackageName = pkg?.name ?? null;
      paymentCheckout = await createChannelPaystackPaymentLink(result.booking);
      if (paymentCheckout) {
        await enqueueChannelPaymentLink(result.session, result.booking, paymentCheckout, {
          dedupeKey: `paystack_link:${result.booking.id}`,
          packageName: approvedPackageName,
        });
      }
    } catch (err) {
      // Never block approval if Paystack initialization is temporarily unavailable
      paymentCheckoutError =
        err instanceof ChannelPaystackError
          ? err.message
          : "Paystack payment link could not be generated automatically. Use 'Send Payment Link' to retry.";
    }
    return res.json({
      submission: result.submission,
      booking: { ...result.booking, packageName: approvedPackageName },
      paymentCheckout,
      paymentCheckoutError,
    });
  } catch (err) { return reviewError(req, res, err); }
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
  try {
    const submission = await db.query.aiRegistrationSubmissionsTable.findFirst({
      where: eq(aiRegistrationSubmissionsTable.id, req.params.id),
    });
    if (!submission) return res.status(404).json({ error: "Submission not found" });
    if (submission.status !== "approved" || !submission.bookingId) {
      return res.status(409).json({ error: "Approve this registration before generating a Paystack payment link." });
    }

    const [booking, session] = await Promise.all([
      db.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, submission.bookingId) }),
      db.query.aiRegistrationSessionsTable.findFirst({ where: eq(aiRegistrationSessionsTable.id, submission.sessionId) }),
    ]);
    if (!booking) return res.status(404).json({ error: "Linked booking not found" });
    if (!session) return res.status(404).json({ error: "Registration session not found" });

    const pkg = booking.packageId
      ? await db.query.packagesTable.findFirst({
          where: eq(packagesTable.id, booking.packageId),
          columns: { name: true },
        })
      : null;
    const packageName = pkg?.name ?? null;

    const paymentCheckout = await createChannelPaystackPaymentLink(booking, {
      regenerate: parsed.data.regenerate,
    });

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
      actor: `staff:${(req as any).staffProfile.id}`,
      metadata: {
        bookingId: booking.id,
        reference: paymentCheckout.reference,
        amountNgn: paymentCheckout.amountNgn,
        reused: Boolean(paymentCheckout.reused),
        sendToChat: parsed.data.sendToChat,
      },
    });
    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: (req as any).staffProfile.id,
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
      booking: summarizeBooking(booking, packageName),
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
function summarizeBooking(
  b: {
    id: string;
    reference: string | null;
    status: string;
    totalPrice: string;
    amountPaid: string;
    packageId: string;
    isArchived?: boolean;
  },
  packageName: string | null = null,
) {
  const balanceNgn = Math.max(0, Number((packageBalanceKobo(b) / 100).toFixed(2)));
  return {
    id: b.id,
    reference: b.reference || b.id.slice(0, 8),
    status: b.status,
    totalPrice: Number(b.totalPrice || 0),
    amountPaid: Number(b.amountPaid || 0),
    balanceNgn,
    packageId: b.packageId,
    packageName,
    isArchived: Boolean(b.isArchived),
  };
}

async function enqueueChannelPaymentLink(
  session: { channel: "whatsapp" | "telegram"; channelUserId: string; id: string },
  booking: { id: string; reference: string | null; fullName?: string | null },
  paymentCheckout: ChannelPaystackCheckout,
  options: { dedupeKey: string; customMessage?: string; packageName?: string | null },
) {
  const formattedAmt = `₦${paymentCheckout.amountNgn.toLocaleString("en-NG")}`;
  const bookingRef = booking.reference || booking.id.slice(0, 8);
  const pilgrimName = booking.fullName?.trim() || "";
  const regConfig = await getRegistrationConfig().catch(() => null);
  const useTwilioTemplate =
    !options.customMessage &&
    session.channel === "whatsapp" &&
    regConfig &&
    resolveWhatsAppProvider(regConfig) === "twilio" &&
    Boolean(regConfig.twilioPaymentContentSid);
  const twilioContent = useTwilioTemplate && regConfig
    ? {
        contentSid: regConfig.twilioPaymentContentSid,
        variables: {
          "1": bookingRef,
          "2": formattedAmt,
          "3": paymentCheckout.checkoutUrl,
        },
      }
    : undefined;

  const greeting = pilgrimName ? `Assalamu Alaikum ${pilgrimName},` : "Assalamu Alaikum,";
  const detailsLines = [
    `• Booking Ref: ${bookingRef}`,
    ...(options.packageName ? [`• Package: ${options.packageName}`] : []),
    `• Full Amount Due: ${formattedAmt}`,
  ].join("\n");
  const noteBlock = options.customMessage ? `\n\n${options.customMessage}` : "";

  const payText = session.channel === "telegram"
    ? `${greeting}\n\nYour FlyRaudah registration is approved and ready for full payment:\n\n${detailsLines}${noteBlock}\n\nTap the button below to complete your secure Paystack payment. Your confirmed receipt will arrive right here in Telegram immediately.`
    : `${greeting}\n\nYour FlyRaudah registration is approved and ready for full payment:\n\n${detailsLines}${noteBlock}\n\nComplete your secure payment via Paystack:\n${paymentCheckout.checkoutUrl}\n\nYour confirmed receipt will arrive right here automatically once payment is completed.`;

  await enqueueReply(
    session.channel,
    session.channelUserId,
    {
      text: payText,
      buttons: session.channel === "telegram"
        ? [{ id: "paystack_checkout", label: `💳 Pay ${formattedAmt} (Full Payment)`, url: paymentCheckout.checkoutUrl }]
        : undefined,
      ...(twilioContent ? { twilioContent } : {}),
    },
    options.dedupeKey,
    session.id,
  );
}

async function enqueueOutcome(session: { channel: "whatsapp" | "telegram"; channelUserId: string; id: string }, id: string, status: string, reference: string) {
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
      text: `Your registration was ${status}. ${reference}`,
      ...(template ? { template } : {}),
      ...(twilioContent ? { twilioContent } : {}),
    },
    `review:${id}:${status}`,
    session.id,
  );
}
export default router;
