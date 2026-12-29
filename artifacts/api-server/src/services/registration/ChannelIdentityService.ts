import { journeyProgress } from "./journeyProgress";
import { registrationDb as db } from "./database";
import {
  aiChannelLinksTable,
  aiChannelLinkCodesTable,
  aiRegistrationSessionsTable,
  aiRegistrationSubmissionsTable,
  bookingsTable,
  profilesTable,
  agentsTable,
  staffPermissionsTable,
} from "@workspace/db";
import { and, asc, desc, eq, gt, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { normalizePhone } from "./normalizers";
import type { AiChannel } from "./ConversationService";

export type StaffDepartment =
  | "registration"
  | "passport"
  | "visa"
  | "finance"
  | "operations";

export interface ResolvedChannelActor {
  isLinked: boolean;
  linkId?: string;
  actorRole: "staff" | "agent" | "user";
  profileId?: string;
  profileName?: string;
  profileRole?: string;
  agentId?: string;
  agentName?: string;
  agentCode?: string;
  canDirectBook: boolean;
  canChargeApprovedWallet: boolean;
  permissions?: string[];
  departments?: StaffDepartment[];
}

export interface ActiveAgentSummary {
  id: string;
  userId: string;
  businessName: string;
  companyName: string | null;
  agentCode: string | null;
}

export interface RecentActorSubmission {
  progress?: string;
  submissionId: string;
  fullName: string;
  status: "pending_review" | "approved" | "rejected";
  bookingReference: string | null;
  rejectionReason: string | null;
  createdAt: Date;
}

const UNLINKED_ACTOR: ResolvedChannelActor = {
  isLinked: false,
  actorRole: "user",
  canDirectBook: false,
  canChargeApprovedWallet: false,
};

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars (256 % 32 === 0 -> unbiased)
const CODE_TTL_MS = 10 * 60 * 1000;
const STAFF_CHANNEL_PERMISSIONS = [
  "register_pilgrim",
  "ai_registrations",
  "bookings",
  "pilgrims",
  "payments",
  "passports",
  "visa_management",
  "ground_staff",
] as const;
const ALL_STAFF_DEPARTMENTS: StaffDepartment[] = [
  "registration",
  "passport",
  "visa",
  "finance",
  "operations",
];

function deriveStaffDepartments(permSet: Set<string>): StaffDepartment[] {
  const departments: StaffDepartment[] = [];
  if (
    permSet.has("register_pilgrim") ||
    permSet.has("ai_registrations") ||
    permSet.has("bookings") ||
    permSet.has("pilgrims")
  ) {
    departments.push("registration");
  }
  if (permSet.has("passports")) {
    departments.push("passport");
  }
  if (permSet.has("visa_management")) {
    departments.push("visa");
  }
  if (permSet.has("payments")) {
    departments.push("finance");
  }
  if (permSet.has("ground_staff")) {
    departments.push("operations");
  }
  return departments;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []);
}

async function hasChannelLinksTable(): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'ai_channel_links'
        AND column_name = 'channel'
    ) AS ok
  `);
  return Boolean(rowsOf<{ ok: boolean }>(res)[0]?.ok);
}

async function hasChannelLinkCodesTable(): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'ai_channel_link_codes'
        AND column_name = 'channel'
    ) AS ok
  `);
  return Boolean(rowsOf<{ ok: boolean }>(res)[0]?.ok);
}

async function buildActorFromProfile(
  profile: typeof profilesTable.$inferSelect | undefined,
  linkId?: string,
): Promise<ResolvedChannelActor> {
  if (!profile || profile.accountStatus !== "active") {
    return UNLINKED_ACTOR;
  }

  if (profile.role === "super_admin" || profile.role === "admin") {
    return {
      isLinked: true,
      linkId,
      actorRole: "staff",
      profileId: profile.id,
      profileName: profile.fullName,
      profileRole: profile.role,
      canDirectBook: true,
      canChargeApprovedWallet: true,
      permissions: [...STAFF_CHANNEL_PERMISSIONS],
      departments: [...ALL_STAFF_DEPARTMENTS],
    };
  }

  if (profile.role === "staff") {
    const grants = await db
      .select({ permission: staffPermissionsTable.permission })
      .from(staffPermissionsTable)
      .where(
        and(
          eq(staffPermissionsTable.userId, profile.id),
          inArray(staffPermissionsTable.permission, [...STAFF_CHANNEL_PERMISSIONS]),
        ),
      );
    const permSet = new Set(grants.map((g) => g.permission));
    return {
      isLinked: true,
      linkId,
      actorRole: "staff",
      profileId: profile.id,
      profileName: profile.fullName,
      profileRole: profile.role,
      canDirectBook: permSet.has("register_pilgrim") || permSet.has("ai_registrations"),
      canChargeApprovedWallet: permSet.has("register_pilgrim") && permSet.has("payments"),
      permissions: Array.from(permSet),
      departments: deriveStaffDepartments(permSet),
    };
  }

  if (profile.role === "agent") {
    const agent = await db.query.agentsTable.findFirst({
      where: and(eq(agentsTable.userId, profile.id), eq(agentsTable.status, "active")),
    });
    if (agent) {
      return {
        isLinked: true,
        linkId,
        actorRole: "agent",
        profileId: profile.id,
        profileName: profile.fullName,
        profileRole: profile.role,
        agentId: agent.id,
        agentName: agent.businessName || agent.companyName || profile.fullName,
        agentCode: agent.agentCode ?? undefined,
        canDirectBook: false,
        canChargeApprovedWallet: false,
      };
    }
  }

  return {
    isLinked: true,
    linkId,
    actorRole: "user",
    profileId: profile.id,
    profileName: profile.fullName,
    profileRole: profile.role,
    canDirectBook: false,
    canChargeApprovedWallet: false,
  };
}

/** Resolve live portal role/permissions for an authenticated portal profile. */
export async function resolvePortalActor(profileId: string): Promise<ResolvedChannelActor> {
  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.id, profileId),
  });
  return buildActorFromProfile(profile);
}

/** Resolve the linked Staff, Agent, or User actor for an inbound WhatsApp/Telegram sender. */
export async function resolveChannelActor(
  channel: AiChannel,
  channelUserId: string,
): Promise<ResolvedChannelActor> {
  if (!(await hasChannelLinksTable())) {
    return UNLINKED_ACTOR;
  }

  const [link] = await db
    .select()
    .from(aiChannelLinksTable)
    .where(
      and(
        eq(aiChannelLinksTable.channel, channel),
        eq(aiChannelLinksTable.channelUserId, channelUserId),
      ),
    )
    .limit(1);

  if (!link) return UNLINKED_ACTOR;

  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.id, link.profileId),
  });
  return buildActorFromProfile(profile, link.id);
}

/** Generate a one-time 10-minute portal link code (LINK-XXXXXX) for WhatsApp or Telegram. */
export async function createPortalLinkCode(
  profileId: string,
  channel?: AiChannel,
): Promise<{ code: string; expiresAt: Date }> {
  if (!(await hasChannelLinkCodesTable())) {
    throw new Error("Channel link codes table is unavailable; run AI registration migrations.");
  }
  const bytes = randomBytes(6);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  const code = `LINK-${suffix}`;
  const codeHash = sha256Hex(code);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS);

  const activeAgent = await db.query.agentsTable.findFirst({
    where: and(eq(agentsTable.userId, profileId), eq(agentsTable.status, "active")),
  });

  await db
    .update(aiChannelLinkCodesTable)
    .set({ usedAt: now })
    .where(
      and(
        eq(aiChannelLinkCodesTable.profileId, profileId),
        isNull(aiChannelLinkCodesTable.usedAt),
      ),
    );

  await db.insert(aiChannelLinkCodesTable).values({
    id: randomUUID(),
    codeHash,
    profileId,
    agentId: activeAgent?.id ?? null,
    channel: channel ?? null,
    expiresAt,
  });

  return { code, expiresAt };
}

/** Redeem a portal-generated LINK-XXXXXX code from WhatsApp or Telegram. */
export async function redeemLinkCode(
  channel: AiChannel,
  channelUserId: string,
  rawCode: string,
  displayLabel?: string,
): Promise<{ ok: true; actor: ResolvedChannelActor } | { ok: false; error: string }> {
  if (!(await hasChannelLinksTable()) || !(await hasChannelLinkCodesTable())) {
    return {
      ok: false,
      error: "Account linking is being finalized on the server. Please try again shortly.",
    };
  }

  const normalized = rawCode.trim().toUpperCase();
  const codeHash = sha256Hex(normalized);
  const now = new Date();

  const [claimed] = await db
    .update(aiChannelLinkCodesTable)
    .set({ usedAt: now })
    .where(
      and(
        eq(aiChannelLinkCodesTable.codeHash, codeHash),
        isNull(aiChannelLinkCodesTable.usedAt),
        gt(aiChannelLinkCodesTable.expiresAt, now),
        or(isNull(aiChannelLinkCodesTable.channel), eq(aiChannelLinkCodesTable.channel, channel)),
      ),
    )
    .returning();

  if (!claimed) {
    return {
      ok: false,
      error: "That link code is invalid, expired, or has already been used. Please generate a fresh code from your portal.",
    };
  }

  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.id, claimed.profileId),
  });
  const actor = await buildActorFromProfile(profile);
  if (!actor.isLinked || !actor.profileId) {
    return { ok: false, error: "This account is not active and cannot be linked." };
  }

  const cleanLabel = displayLabel?.trim().slice(0, 120) || null;
  const [link] = await db
    .insert(aiChannelLinksTable)
    .values({
      id: randomUUID(),
      channel,
      channelUserId,
      profileId: actor.profileId,
      agentId: actor.agentId ?? null,
      role: actor.actorRole,
      linkedVia: "portal_code",
      displayLabel: cleanLabel,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [aiChannelLinksTable.channel, aiChannelLinksTable.channelUserId],
      set: {
        profileId: actor.profileId,
        agentId: actor.agentId ?? null,
        role: actor.actorRole,
        linkedVia: "portal_code",
        displayLabel: cleanLabel,
        updatedAt: now,
      },
    })
    .returning();

  return { ok: true, actor: { ...actor, linkId: link.id } };
}

/** Link an active Travel Agent via their Agent Code on WhatsApp when sender phone matches. */
export async function linkByAgentCode(
  channel: AiChannel,
  channelUserId: string,
  agentCode: string,
  senderPhone?: string,
  displayLabel?: string,
): Promise<
  | { ok: true; actor: ResolvedChannelActor }
  | { ok: false; needsPortalCode?: boolean; error: string }
> {
  if (!(await hasChannelLinksTable())) {
    return {
      ok: false,
      error: "Agent account linking is being finalized on the server. Please try again shortly.",
    };
  }

  const code = agentCode.trim();
  if (!code) {
    return { ok: false, error: "Please include your Agent Code, e.g. /agent AGT-001." };
  }

  const [agent] = await db
    .select()
    .from(agentsTable)
    .where(
      and(
        sql`UPPER(${agentsTable.agentCode}) = UPPER(${code})`,
        eq(agentsTable.status, "active"),
      ),
    )
    .limit(1);

  if (!agent) {
    return {
      ok: false,
      error: "We couldn't find an active agent with that code. Check your code or open your Agent Portal and tap 'Connect WhatsApp / Telegram'.",
    };
  }

  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.id, agent.userId),
  });
  if (!profile || profile.accountStatus !== "active" || profile.role !== "agent") {
    return { ok: false, error: "This agent account is not currently active." };
  }

  const senderNorm = normalizePhone(senderPhone || channelUserId);
  const agentPhoneNorm = normalizePhone(agent.phone);
  const profilePhoneNorm = normalizePhone(profile.phone);
  const phoneVerified =
    channel === "whatsapp" &&
    senderNorm.length >= 7 &&
    (senderNorm === agentPhoneNorm || senderNorm === profilePhoneNorm);

  if (!phoneVerified) {
    return {
      ok: false,
      needsPortalCode: true,
      error:
        "For security, please open your Agent Portal and tap 'Connect WhatsApp / Telegram' to generate a 1-tap Link Code.",
    };
  }

  const now = new Date();
  const cleanLabel = displayLabel?.trim().slice(0, 120) || null;
  const [link] = await db
    .insert(aiChannelLinksTable)
    .values({
      id: randomUUID(),
      channel,
      channelUserId,
      profileId: profile.id,
      agentId: agent.id,
      role: "agent",
      linkedVia: "agent_code",
      displayLabel: cleanLabel,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [aiChannelLinksTable.channel, aiChannelLinksTable.channelUserId],
      set: {
        profileId: profile.id,
        agentId: agent.id,
        role: "agent",
        linkedVia: "agent_code",
        displayLabel: cleanLabel,
        updatedAt: now,
      },
    })
    .returning();

  const actor: ResolvedChannelActor = {
    isLinked: true,
    linkId: link.id,
    actorRole: "agent",
    profileId: profile.id,
    profileName: profile.fullName,
    profileRole: profile.role,
    agentId: agent.id,
    agentName: agent.businessName || agent.companyName || profile.fullName,
    agentCode: agent.agentCode ?? undefined,
    canDirectBook: false,
    canChargeApprovedWallet: false,
  };

  return { ok: true, actor };
}

/** Unlink the current WhatsApp or Telegram chat from its portal account. */
export async function unlinkChannel(
  channel: AiChannel,
  channelUserId: string,
): Promise<boolean> {
  if (!(await hasChannelLinksTable())) return false;
  const deleted = await db
    .delete(aiChannelLinksTable)
    .where(
      and(
        eq(aiChannelLinksTable.channel, channel),
        eq(aiChannelLinksTable.channelUserId, channelUserId),
      ),
    )
    .returning({ id: aiChannelLinksTable.id });
  return deleted.length > 0;
}

/** List all WhatsApp/Telegram links owned by a portal profile. */
export async function listUserChannelLinks(profileId: string) {
  if (!(await hasChannelLinksTable())) return [];
  return db
    .select({
      id: aiChannelLinksTable.id,
      channel: aiChannelLinksTable.channel,
      channelUserId: aiChannelLinksTable.channelUserId,
      displayLabel: aiChannelLinksTable.displayLabel,
      linkedVia: aiChannelLinksTable.linkedVia,
      createdAt: aiChannelLinksTable.createdAt,
    })
    .from(aiChannelLinksTable)
    .where(eq(aiChannelLinksTable.profileId, profileId))
    .orderBy(desc(aiChannelLinksTable.createdAt));
}

/** Remove a specific channel link owned by a portal profile. */
export async function unlinkUserChannelById(
  profileId: string,
  linkId: string,
): Promise<boolean> {
  if (!(await hasChannelLinksTable())) return false;
  const deleted = await db
    .delete(aiChannelLinksTable)
    .where(
      and(
        eq(aiChannelLinksTable.id, linkId),
        eq(aiChannelLinksTable.profileId, profileId),
      ),
    )
    .returning({ id: aiChannelLinksTable.id });
  return deleted.length > 0;
}

/** Fetch the latest submissions/bookings for this Staff member, Agent, or channel user. */
export async function getRecentActorSubmissions(
  actor: ResolvedChannelActor,
  channel: AiChannel,
  channelUserId: string,
  limit = 5,
): Promise<RecentActorSubmission[]> {
  const safeLimit = Math.max(1, Math.min(20, limit));
  const matchConditions: Array<ReturnType<typeof and> | ReturnType<typeof eq> | ReturnType<typeof sql>> = [];

  if (actor.isLinked) {
    if (actor.actorRole === "agent" && actor.agentId) {
      matchConditions.push(
        sql`${aiRegistrationSubmissionsTable.snapshot}->>'agentId' = ${actor.agentId}`,
      );
      matchConditions.push(eq(bookingsTable.agentId, actor.agentId));
    } else if (actor.actorRole === "staff" && actor.profileId) {
      matchConditions.push(
        sql`${aiRegistrationSubmissionsTable.snapshot}->>'actorProfileId' = ${actor.profileId}`,
      );
    } else if (actor.profileId) {
      matchConditions.push(
        sql`${aiRegistrationSubmissionsTable.snapshot}->>'actorProfileId' = ${actor.profileId}`,
      );
      matchConditions.push(eq(bookingsTable.userId, actor.profileId));
    }
  } else {
    // If a deactivated/suspended account still has a channel link row, never leak
    // prior submissions under unlinked fallback mode.
    if (await hasChannelLinksTable()) {
      const [staleLink] = await db
        .select({ id: aiChannelLinksTable.id })
        .from(aiChannelLinksTable)
        .where(
          and(
            eq(aiChannelLinksTable.channel, channel),
            eq(aiChannelLinksTable.channelUserId, channelUserId),
          ),
        )
        .limit(1);
      if (staleLink) return [];
    }
    // Only return unlinked self-service submissions for this chat (never prior
    // linked Staff/Agent/User submissions after /unlink or on shared devices).
    matchConditions.push(
      and(
        eq(aiRegistrationSessionsTable.channel, channel),
        eq(aiRegistrationSessionsTable.channelUserId, channelUserId),
        sql`(${aiRegistrationSubmissionsTable.snapshot}->>'actorProfileId') IS NULL`,
        sql`(${aiRegistrationSubmissionsTable.snapshot}->>'agentId') IS NULL`,
        sql`COALESCE(${aiRegistrationSubmissionsTable.snapshot}->>'actorRole', 'user') = 'user'`,
        isNull(bookingsTable.agentId),
      ),
    );
  }

  if (matchConditions.length === 0) return [];

  const rows = await db
    .select({
      submission: aiRegistrationSubmissionsTable,
      session: aiRegistrationSessionsTable,
      bookingRef: bookingsTable.reference,
    })
    .from(aiRegistrationSubmissionsTable)
    .innerJoin(
      aiRegistrationSessionsTable,
      eq(aiRegistrationSubmissionsTable.sessionId, aiRegistrationSessionsTable.id),
    )
    .leftJoin(
      bookingsTable,
      eq(aiRegistrationSubmissionsTable.bookingId, bookingsTable.id),
    )
    .where(matchConditions.length === 1 ? matchConditions[0] : or(...matchConditions))
    .orderBy(desc(aiRegistrationSubmissionsTable.createdAt))
    .limit(safeLimit);

  const results: RecentActorSubmission[] = [];
  for (const row of rows) {
    const review = (row.submission.reviewData as Record<string, unknown> | null) || {};
    const snap = (row.submission.snapshot as Record<string, unknown> | null) || {};
    const name =
      (typeof review.fullName === "string" && review.fullName.trim()) ||
      (typeof snap.fullName === "string" && snap.fullName.trim()) ||
      row.session.displayName ||
      "Pilgrim";
    const progress =
      channel === "whatsapp" && actor.actorRole === "user" && row.submission.bookingId
        ? (await journeyProgress(db, row.submission.bookingId, channelUserId))?.text
        : undefined;
    results.push({
      progress,
      submissionId: row.submission.id,
      fullName: name,
      status: row.submission.status,
      bookingReference: row.bookingRef ?? null,
      rejectionReason: row.submission.rejectionReason ?? null,
      createdAt: row.submission.createdAt,
    });
  }
  return results;
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * List active Travel Agents (joined with active agent profiles) for Staff
 * selection in WhatsApp/Telegram. Supports optional case-insensitive search
 * and 0-indexed pagination.
 */
export async function findActiveAgents(
  options: {
    query?: string;
    page?: number;
    pageSize?: number;
    excludeProfileId?: string;
  } = {},
): Promise<{
  agents: ActiveAgentSummary[];
  total: number;
  page: number;
  totalPages: number;
}> {
  const pageSize = Math.max(1, Math.min(20, Number.isInteger(options.pageSize) ? options.pageSize! : 5));
  const conditions = [
    eq(agentsTable.status, "active"),
    eq(profilesTable.accountStatus, "active"),
    eq(profilesTable.role, "agent"),
  ];

  if (options.excludeProfileId) {
    conditions.push(ne(agentsTable.userId, options.excludeProfileId));
  }

  const trimmedQuery = options.query?.trim();
  if (trimmedQuery) {
    const pattern = `%${escapeIlikePattern(trimmedQuery)}%`;
    conditions.push(
      or(
        ilike(agentsTable.agentCode, pattern),
        ilike(agentsTable.businessName, pattern),
        ilike(agentsTable.companyName, pattern),
      )!,
    );
  }

  const whereClause = and(...conditions);

  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(agentsTable)
    .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
    .where(whereClause);

  const total = Number(countRow?.count ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const requestedPage = Number.isInteger(options.page) ? options.page! : 0;
  const page = Math.max(0, Math.min(totalPages - 1, requestedPage));

  if (total === 0) {
    return { agents: [], total: 0, page: 0, totalPages: 1 };
  }

  const rows = await db
    .select({
      id: agentsTable.id,
      userId: agentsTable.userId,
      businessName: agentsTable.businessName,
      companyName: agentsTable.companyName,
      agentCode: agentsTable.agentCode,
    })
    .from(agentsTable)
    .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
    .where(whereClause)
    .orderBy(asc(agentsTable.businessName), asc(agentsTable.agentCode))
    .limit(pageSize)
    .offset(page * pageSize);

  return {
    agents: rows,
    total,
    page,
    totalPages,
  };
}

/**
 * Look up an active Travel Agent by exact Agent Code (case-insensitive) first,
 * falling back to a case-insensitive ILIKE search across code/business/company name.
 */
export async function findActiveAgentByQuery(
  query: string,
  excludeProfileId?: string,
): Promise<{ match?: ActiveAgentSummary; matches: ActiveAgentSummary[] }> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { matches: [] };
  }

  const baseConditions = [
    eq(agentsTable.status, "active"),
    eq(profilesTable.accountStatus, "active"),
    eq(profilesTable.role, "agent"),
    ...(excludeProfileId ? [ne(agentsTable.userId, excludeProfileId)] : []),
  ];

  const [exact] = await db
    .select({
      id: agentsTable.id,
      userId: agentsTable.userId,
      businessName: agentsTable.businessName,
      companyName: agentsTable.companyName,
      agentCode: agentsTable.agentCode,
    })
    .from(agentsTable)
    .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
    .where(and(...baseConditions, sql`UPPER(${agentsTable.agentCode}) = UPPER(${trimmed})`))
    .limit(1);

  if (exact) {
    return { match: exact, matches: [exact] };
  }

  const pattern = `%${escapeIlikePattern(trimmed)}%`;
  const matches = await db
    .select({
      id: agentsTable.id,
      userId: agentsTable.userId,
      businessName: agentsTable.businessName,
      companyName: agentsTable.companyName,
      agentCode: agentsTable.agentCode,
    })
    .from(agentsTable)
    .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
    .where(
      and(
        ...baseConditions,
        or(
          ilike(agentsTable.agentCode, pattern),
          ilike(agentsTable.businessName, pattern),
          ilike(agentsTable.companyName, pattern),
        )!,
      ),
    )
    .orderBy(asc(agentsTable.businessName), asc(agentsTable.agentCode))
    .limit(5);

  if (matches.length === 1) {
    return { match: matches[0], matches };
  }
  return { matches };
}
