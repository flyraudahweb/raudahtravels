import { getRegistrationConfig } from "./config";
import { registrationDb as db } from "./database";
import {
  aiRegistrationSessionsTable,
  aiRegistrationMessagesTable,
  aiRegistrationAuditTable,
  type AiRegistrationSession,
} from "@workspace/db";
import { and, eq, gt, lt, lte, isNull, ne, sql, or, desc } from "drizzle-orm";
import { randomUUID } from "crypto";

export type AiChannel = "whatsapp" | "telegram";
export type AiSessionStep =
  | "awaiting_name"
  | "awaiting_contact"
  | "awaiting_package"
  | "awaiting_passport_image"
  | "awaiting_confirmation"
  | "done";


const REQUIRED_FIELDS = ["fullName", "phone", "packageId"] as const;

export const TRANSIENT_UI_KEYS = new Set([
  "passportRetryUntil",
  "quickChoices",
  "lastFeedback",
  "packagePage",
  "awaitingFlightDate",
  "flightDatePage",
  "flightDateMenu",
  "packageDateSkipped",
  "awaitingBulkCount",
  "umrahPartySize",
  "awaitingAgentSelect",
  "agentSearchQuery",
  "agentPage",
  "pendingPaymentBookingId",
  "pendingBatchId",
  "activeBookingId",
  "activeBookingAction",
  "awaitingDeptInput",
  "awaitingSpecialRequest",
  "upgradeMenu",
  "displayedQuote",
]);

async function newExpiry(): Promise<Date> {
  return new Date(Date.now() + (await getRegistrationConfig()).sessionTtlHours * 60 * 60 * 1000);
}

async function lockChat(channel: AiChannel, channelUserId: string) {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${channel}:${channelUserId}`}, 0))`);
}

// Check replays under the same lock as session creation. A late retry of
// /new, /cancel or a confirmation must not open or resume another draft.
export async function beginInboundTurn(channel: AiChannel, channelUserId: string, messageId: string) {
  await lockChat(channel, channelUserId);
  const [existing] = await db.select({ session: aiRegistrationSessionsTable })
    .from(aiRegistrationMessagesTable)
    .innerJoin(aiRegistrationSessionsTable, eq(aiRegistrationSessionsTable.id, aiRegistrationMessagesTable.sessionId))
    .where(and(
      eq(aiRegistrationMessagesTable.channelMessageId, `${channel}:${messageId}`),
      eq(aiRegistrationSessionsTable.channel, channel),
      eq(aiRegistrationSessionsTable.channelUserId, channelUserId),
    )).limit(1);
  if (existing) return { session: existing.session, deduped: true };
  return { session: await findOrCreateLocked(channel, channelUserId, false), deduped: false };
}

/**
 * Find the active (collecting, unexpired) session for a channel user, or
 * create a new one. This is the resume entry point every inbound message
 * goes through.
 */
export async function getOrCreateSession(
  channel: AiChannel,
  channelUserId: string,
  startNextPilgrim = false,
): Promise<AiRegistrationSession> {
  await lockChat(channel, channelUserId);
  return findOrCreateLocked(channel, channelUserId, startNextPilgrim);
}

async function findOrCreateLocked(channel: AiChannel, channelUserId: string, startNextPilgrim: boolean) {
  if (!startNextPilgrim) {
    const activeTakeover = await db.query.aiRegistrationSessionsTable.findFirst({
      where: and(
        eq(aiRegistrationSessionsTable.channel, channel),
        eq(aiRegistrationSessionsTable.channelUserId, channelUserId),
        eq(aiRegistrationSessionsTable.humanTakeover, true),
      ),
      orderBy: desc(aiRegistrationSessionsTable.createdAt),
    });
    if (activeTakeover) return activeTakeover;
  }
  // Serialize status/data edits with expiry and staff writes. Wallet audit
  // inserts use a second connection and must still be able to take KEY SHARE
  // on the session for their foreign key while this turn awaits them.
  const [previous] = await db.select().from(aiRegistrationSessionsTable)
    .where(and(eq(aiRegistrationSessionsTable.channel, channel), eq(aiRegistrationSessionsTable.channelUserId, channelUserId)))
    .orderBy(desc(aiRegistrationSessionsTable.createdAt)).limit(1).for("no key update");
  if (!startNextPilgrim && previous) {
    if (previous.humanTakeover) return previous;
    if (previous.status === "pending_review") return previous;
    if (previous.status === "collecting" && previous.expiresAt && previous.expiresAt > new Date()) return previous;
    if (previous.status === "expired") return previous;
    if (previous.status === "collecting") {
      const [expired] = await db.update(aiRegistrationSessionsTable).set({ status: "expired" })
        .where(and(eq(aiRegistrationSessionsTable.id, previous.id), eq(aiRegistrationSessionsTable.status, "collecting"),
          or(isNull(aiRegistrationSessionsTable.expiresAt), lte(aiRegistrationSessionsTable.expiresAt, new Date())))).returning();
      if (!expired) throw new Error("Registration changed during expiry");
      return expired;
    }
  }
  if (startNextPilgrim && previous?.status !== "pending_review" && previous?.status !== "approved") throw new Error("The previous pilgrim must be submitted before continuing a group");

  // Guarantee strictly monotonic createdAt per chat even when two sessions are
  // created inside the same PostgreSQL transaction (where DB DEFAULT now() is identical).
  const createdAt = new Date(Math.max(Date.now(), (previous?.createdAt?.getTime() ?? 0) + 1));
  const [created] = await db
    .insert(aiRegistrationSessionsTable)
    .values({
      id: randomUUID(),
      channel,
      channelUserId,
      status: "collecting",
      currentStep: "awaiting_name",
      collectedData: {},
      ...(previous?.needsAssistance && previous.assistanceReason === "payment_review" ? {
        needsAssistance: true,
        assistanceReason: "payment_review",
        assistanceRequestedAt: previous.assistanceRequestedAt,
      } : {}),
      missingFields: [...REQUIRED_FIELDS],
      expiresAt: await newExpiry(),
      createdAt,
      updatedAt: createdAt,
    })
    .returning();

  await recordAudit(created.id, undefined, "session_created", "system");
  return created;
}

/** Record an inbound/outbound message. Idempotent on channelMessageId. */
export async function recordMessage(params: {
  sessionId: string;
  direction: "inbound" | "outbound";
  type?: "text" | "image" | "document" | "button" | "system";
  channelMessageId: string;
  body?: string;
  mediaR2Key?: string;
  mediaMimeType?: string;
  metadata?: unknown;
}): Promise<{ created: boolean }> {
  const inserted = await db.insert(aiRegistrationMessagesTable).values({
    id: randomUUID(),
    sessionId: params.sessionId,
    direction: params.direction,
    type: params.type ?? "text",
    channelMessageId: params.channelMessageId,
    // Link codes are bearer credentials, even in misspelled commands and staff chat.
    body: params.body?.replace(/LINK-[A-Z0-9]+/gi, "[private link code]"),
    mediaR2Key: params.mediaR2Key,
    mediaMimeType: params.mediaMimeType,
    metadata: params.metadata as any,
  }).onConflictDoNothing({ target: aiRegistrationMessagesTable.channelMessageId }).returning({ id: aiRegistrationMessagesTable.id });
  if (!inserted.length) return { created: false };

  const [sessionRow] = await db
    .select({ status: aiRegistrationSessionsTable.status })
    .from(aiRegistrationSessionsTable)
    .where(eq(aiRegistrationSessionsTable.id, params.sessionId))
    .limit(1);
  const preserveExpiry = Boolean(
    sessionRow && ["expired", "approved", "rejected", "cancelled"].includes(sessionRow.status),
  );

  await db
    .update(aiRegistrationSessionsTable)
    .set(
      preserveExpiry
        ? { lastMessageAt: new Date(), updatedAt: new Date() }
        : { lastMessageAt: new Date(), expiresAt: await newExpiry(), updatedAt: new Date() },
    )
    .where(eq(aiRegistrationSessionsTable.id, params.sessionId));

  return { created: true };
}

/**
 * Merge new fields into collectedData, recompute missingFields and the
 * resulting currentStep. Used both for normal data gathering and for
 * corrections ("actually my name is X").
 */
export async function mergeCollectedData(
  sessionId: string,
  patch: Record<string, unknown>,
  actor: string = "user",
): Promise<AiRegistrationSession> {
  const [session] = await db
    .select()
    .from(aiRegistrationSessionsTable)
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .limit(1);
  if (!session) throw new Error(`Session ${sessionId} not found`);

  const collectedData: Record<string, unknown> = { ...(session.collectedData as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete collectedData[key];
    } else {
      collectedData[key] = value;
    }
  }
  const missingFields = REQUIRED_FIELDS.filter((f) => !collectedData[f]);
  const currentStep = nextStep(missingFields, collectedData);

  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({ collectedData, missingFields, currentStep, updatedAt: new Date() })
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .returning();

  for (const field of Object.keys(patch)) {
    if (!TRANSIENT_UI_KEYS.has(field)) {
      await recordAudit(sessionId, undefined, "field_corrected", actor, { field });
    }
  }

  return updated;
}

function nextStep(missingFields: string[], data: Record<string, unknown>): AiSessionStep {
  if (data.umrahPartySize && missingFields.includes("packageId")) return "awaiting_package";
  if (missingFields.includes("fullName")) return "awaiting_name";
  if (missingFields.includes("phone")) return "awaiting_contact";
  if (missingFields.includes("packageId")) return "awaiting_package";
  if (!data.passportExtracted && !data.manualReview) return "awaiting_passport_image";
  return "awaiting_confirmation";
}

export async function attachPassportImage(
  sessionId: string,
  params: { r2Key: string; hash: string },
): Promise<AiRegistrationSession> {
  const [session] = await db
    .select()
    .from(aiRegistrationSessionsTable)
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .limit(1);
  if (!session) throw new Error(`Session ${sessionId} not found`);

  const attachments = [...((session.attachments as unknown[]) ?? []), { r2Key: params.r2Key, hash: params.hash, at: new Date().toISOString() }];

  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({
      mediaPurgedAt: null,
      passportImageR2Key: params.r2Key,
      passportImageHash: params.hash,
      attachments,
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .returning();

  await recordAudit(sessionId, undefined, "passport_image_received", "user", { r2Key: params.r2Key });
  return updated;
}

export async function recordExtractionResult(
  sessionId: string,
  params: {
    result: unknown;
    provider: "gemini" | "mistral" | "manual";
    fallbackTriggered: boolean;
    fallbackReason?: string;
  },
): Promise<AiRegistrationSession> {
  const [session] = await db
    .select()
    .from(aiRegistrationSessionsTable)
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .limit(1);
  if (!session) throw new Error(`Session ${sessionId} not found`);

  const collectedData: Record<string, unknown> = {
    ...(session.collectedData as Record<string, unknown>),
    passportExtracted: true,
  };
  const missingFields = REQUIRED_FIELDS.filter((f) => !collectedData[f]);
  const currentStep = nextStep(missingFields, collectedData);

  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({
      extractionResult: params.result as any,
      extractionProvider: params.provider,
      fallbackTriggered: params.fallbackTriggered,
      fallbackReason: params.fallbackReason,
      extractionAttempts: session.extractionAttempts + 1,
      collectedData,
      missingFields,
      currentStep,
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .returning();

  await recordAudit(sessionId, undefined, "extraction_completed", `ai:${params.provider}`, {
    fallbackTriggered: params.fallbackTriggered,
  });
  return updated;
}

export async function transitionStatus(
  sessionId: string,
  status: AiRegistrationSession["status"],
  actor: string = "system",
): Promise<AiRegistrationSession> {
  const current = await db.query.aiRegistrationSessionsTable.findFirst({ where: eq(aiRegistrationSessionsTable.id, sessionId) });
  if (!current) throw new Error("Registration session not found");
  const transitions: Record<string, string[]> = {
    collecting: ["ready_for_review", "pending_review", "expired", "cancelled"],
    ready_for_review: ["pending_review", "approved", "cancelled"], pending_review: ["approved", "rejected"],
    expired: ["collecting", "cancelled"], approved: [], rejected: [], cancelled: [],
  };
  if (!transitions[current.status]?.includes(status)) throw new Error("Invalid registration state transition");
  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(aiRegistrationSessionsTable.id, sessionId), eq(aiRegistrationSessionsTable.status, current.status)))
    .returning();
  if (!updated) throw new Error("Registration changed during status transition");

  await recordAudit(sessionId, undefined, `status_changed:${status}`, actor);
  return updated;
}

export async function recordAudit(
  sessionId: string | undefined,
  submissionId: string | undefined,
  event: string,
  actor: string,
  metadata?: Record<string, unknown>,
): Promise<void> {
  await db.insert(aiRegistrationAuditTable).values({
    id: randomUUID(),
    sessionId,
    submissionId,
    event,
    actor,
    metadata: metadata as any,
  });
}

/** Mark a session as needing human assistance (and optionally pause automated bot replies). */
export async function flagSessionAssistance(
  sessionId: string,
  reason: string,
  options?: { humanTakeover?: boolean },
): Promise<AiRegistrationSession> {
  const now = new Date();
  const cleanReason = reason.trim().slice(0, 120) || "assistance_requested";
  const patch: Record<string, unknown> = {
    needsAssistance: true,
    assistanceReason: sql`CASE WHEN assistance_reason = 'payment_review' THEN assistance_reason ELSE ${cleanReason} END`,
    assistanceRequestedAt: sql`COALESCE(${aiRegistrationSessionsTable.assistanceRequestedAt}, ${now})`,
    updatedAt: now,
  };
  if (options?.humanTakeover !== undefined) {
    patch.humanTakeover = options.humanTakeover;
  }

  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set(patch)
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .returning();
  if (!updated) throw new Error(`Session ${sessionId} not found`);

  await recordAudit(sessionId, undefined, "assistance_flagged", "system", {
    reason: cleanReason,
    humanTakeover: updated.humanTakeover,
  });
  return updated;
}

/** Clear assistance flags on a session (and optionally resume automated bot replies). */
export async function clearSessionAssistance(
  sessionId: string,
  options?: { resumeBot?: boolean },
): Promise<AiRegistrationSession> {
  const now = new Date();
  const patch: Record<string, unknown> = {
    // User handback and successful OCR must never resolve a finance case.
    needsAssistance: sql`coalesce(assistance_reason = 'payment_review', false)`,
    assistanceReason: sql`CASE WHEN assistance_reason = 'payment_review' THEN assistance_reason END`,
    assistanceRequestedAt: sql`CASE WHEN assistance_reason = 'payment_review' THEN assistance_requested_at END`,
    updatedAt: now,
  };
  if (options?.resumeBot) {
    patch.humanTakeover = false;
    patch.assignedStaffId = sql`CASE WHEN assistance_reason = 'payment_review' THEN assigned_staff_id END`;
  }

  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set(patch)
    .where(eq(aiRegistrationSessionsTable.id, sessionId))
    .returning();
  if (!updated) throw new Error(`Session ${sessionId} not found`);

  const siblingConditions = [
    eq(aiRegistrationSessionsTable.needsAssistance, true),
    sql`${aiRegistrationSessionsTable.assistanceReason} IS NOT NULL`,
    sql`${aiRegistrationSessionsTable.assistanceRequestedAt} IS NOT NULL`,
  ];
  if (options?.resumeBot) {
    siblingConditions.push(eq(aiRegistrationSessionsTable.humanTakeover, true));
  }
  await db
    .update(aiRegistrationSessionsTable)
    .set(patch)
    .where(
      and(
        eq(aiRegistrationSessionsTable.channel, updated.channel),
        eq(aiRegistrationSessionsTable.channelUserId, updated.channelUserId),
        ne(aiRegistrationSessionsTable.id, updated.id),
        or(...siblingConditions),
      ),
    );

  await recordAudit(sessionId, undefined, updated.needsAssistance ? "payment_review_preserved" : "assistance_cleared", "system", {
    resumeBot: Boolean(options?.resumeBot),
  });
  return updated;
}

/** Mark all collecting sessions past their expiry as expired. Intended for a cron job. */
export async function expireStaleSessions(): Promise<number> {
  const expired = await db
    .update(aiRegistrationSessionsTable)
    .set({ status: "expired", updatedAt: new Date() })
    .where(
      and(
        eq(aiRegistrationSessionsTable.status, "collecting"),
        lt(aiRegistrationSessionsTable.expiresAt, new Date()),
      ),
    )
    .returning({ id: aiRegistrationSessionsTable.id });

  for (const row of expired) {
    await recordAudit(row.id, undefined, "status_changed:expired", "system");
  }
  return expired.length;
}
