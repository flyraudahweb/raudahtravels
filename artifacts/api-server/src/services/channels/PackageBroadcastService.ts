import { createHash, randomUUID } from "node:crypto";
import { workers } from "../workerActivity";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  aiChannelLinksTable,
  aiRegistrationAuditTable,
  aiRegistrationSessionsTable,
  bookingsTable,
  packageDatesTable,
  packagesTable,
  profilesTable,
  userActivityTable,
} from "@workspace/db";
import { registrationDb as db, registrationTransaction } from "../registration/database";
import {
  getRegistrationConfig,
  normalizeWhatsAppDigits,
  resolveWhatsAppProvider,
} from "../registration/config";
import { maskPhone } from "../registration/normalizers";
import {
  buildSummaryFromRecords,
  formatShortTravelDate,
} from "../payments/packageSummary";
import type { AiChannel } from "./ChannelAdapter";

export const MAX_BROADCAST_RECIPIENTS = 500;

export class BroadcastError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
    this.name = "BroadcastError";
  }
}

export type BroadcastCategoryFilter = "all" | "budget" | "standard" | "premium";
export type BroadcastStatusFilter = "active" | "confirmed" | "pending";
export type BroadcastChannelFilter = "all" | "whatsapp" | "telegram";

export interface PackageBroadcastFilter {
  packageId?: string | null;
  packageCategory?: BroadcastCategoryFilter;
  bookingStatus?: BroadcastStatusFilter;
  channel?: BroadcastChannelFilter;
}

export interface BroadcastRecipient {
  channel: AiChannel;
  channelUserId: string;
  sessionId: string | null;
  bookingId: string;
  bookingReference: string;
  bookingStatus: string;
  pilgrimName: string;
  maskedContact: string;
  packageId: string;
  packageName: string;
  packageCategory: string;
  departureDate: string | null;
  returnDate: string | null;
  durationDays: number | null;
  roomType: string | null;
}

export interface BroadcastPreviewResult {
  totalBookingsMatched: number;
  uniqueRecipients: number;
  whatsappCount: number;
  telegramCount: number;
  unreachableCount: number;
  capped: boolean;
  maxRecipients: number;
  channelsAvailable: {
    whatsapp: boolean;
    telegram: boolean;
    workerEnabled: boolean;
  };
  sampleRecipients: Array<{
    channel: AiChannel;
    pilgrimName: string;
    maskedContact: string;
    bookingReference: string;
    bookingStatus: string;
    packageName: string;
    packageCategory: string;
    departureDate: string | null;
    returnDate: string | null;
    durationDays: number | null;
    roomType: string | null;
  }>;
  sampleRenderedMessage: string | null;
}

export interface BroadcastPackageOption {
  id: string;
  name: string;
  category: string;
  type: string;
  departureDate: string;
  returnDate: string;
  durationDays: number;
  confirmedCount: number;
  pendingCount: number;
  activeCount: number;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []);
}

async function hasJobsTable(): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT to_regclass('public.ai_registration_jobs') IS NOT NULL AS ok`,
  );
  return Boolean(rowsOf<{ ok: boolean }>(res)[0]?.ok);
}

/**
 * Normalizes a Nigerian or international phone string to E.164 digits (without leading `+`)
 * suitable for both Meta Cloud API and Twilio WhatsApp (`whatsapp:+<digits>`).
 */
export function toWhatsAppRecipientDigits(raw: string | null | undefined): string | null {
  let digits = normalizeWhatsAppDigits(raw ?? "");
  if (!digits) return null;
  // Strip international dialing prefix "00" e.g. 002348031234567 -> 2348031234567
  if (digits.startsWith("00") && digits.length >= 12) {
    digits = digits.slice(2);
  }
  // Fix common Nigerian mistake "+234 0803 123 4567" -> 2348031234567
  if (/^2340[789]\d{9}$/.test(digits)) {
    return `234${digits.slice(4)}`;
  }
  // Local Nigerian 11-digit number e.g. 08031234567 -> 2348031234567
  if (digits.length === 11 && digits.startsWith("0")) {
    return `234${digits.slice(1)}`;
  }
  // Bare 10-digit Nigerian mobile e.g. 8031234567 -> 2348031234567
  if (digits.length === 10 && /^[789]/.test(digits)) {
    return `234${digits}`;
  }
  if (digits.length >= 10 && digits.length <= 15 && !digits.startsWith("0")) {
    return digits;
  }
  return null;
}

export function renderBroadcastMessage(
  template: string,
  recipient: Pick<
    BroadcastRecipient,
    | "pilgrimName"
    | "packageName"
    | "bookingReference"
    | "departureDate"
    | "returnDate"
    | "durationDays"
    | "roomType"
  >,
): string {
  const dep = formatShortTravelDate(recipient.departureDate) || "TBA";
  const ret = formatShortTravelDate(recipient.returnDate) || "TBA";
  const days =
    recipient.durationDays && recipient.durationDays > 0
      ? `${recipient.durationDays} ${recipient.durationDays === 1 ? "day" : "days"}`
      : "TBA";
  const replacements: Record<string, string> = {
    name: recipient.pilgrimName || "Pilgrim",
    package: recipient.packageName || "your package",
    reference: recipient.bookingReference || "",
    departure: dep,
    return: ret,
    days,
    room: recipient.roomType || "Not included",
  };
  return template.replace(/\{(name|package|reference|departure|return|days|room)\}/gi, (_, key: string) => {
    return replacements[key.toLowerCase()] ?? "";
  });
}

export async function listBroadcastPackages(): Promise<BroadcastPackageOption[]> {
  const packages = await db
    .select({
      id: packagesTable.id,
      name: packagesTable.name,
      category: packagesTable.category,
      type: packagesTable.type,
      departureDate: packagesTable.departureDate,
      returnDate: packagesTable.returnDate,
      durationDays: packagesTable.durationDays,
    })
    .from(packagesTable)
    .where(ne(packagesTable.status, "archived"))
    .orderBy(desc(packagesTable.createdAt));

  if (packages.length === 0) return [];

  const counts = await db
    .select({
      packageId: bookingsTable.packageId,
      status: bookingsTable.status,
      total: sql<number>`count(*)::int`,
    })
    .from(bookingsTable)
    .where(
      and(
        eq(bookingsTable.isArchived, false),
        isNull(bookingsTable.parentBookingId),
        inArray(bookingsTable.status, ["pending", "confirmed"]),
      ),
    )
    .groupBy(bookingsTable.packageId, bookingsTable.status);

  const countMap = new Map<string, { confirmed: number; pending: number }>();
  for (const row of counts) {
    const entry = countMap.get(row.packageId) ?? { confirmed: 0, pending: 0 };
    if (row.status === "confirmed") entry.confirmed += Number(row.total || 0);
    if (row.status === "pending") entry.pending += Number(row.total || 0);
    countMap.set(row.packageId, entry);
  }

  return packages.map((pkg) => {
    const c = countMap.get(pkg.id) ?? { confirmed: 0, pending: 0 };
    return {
      ...pkg,
      confirmedCount: c.confirmed,
      pendingCount: c.pending,
      activeCount: c.confirmed + c.pending,
    };
  });
}

export async function resolvePackageBroadcastRecipients(
  filter: PackageBroadcastFilter,
): Promise<{
  recipients: BroadcastRecipient[];
  totalBookingsMatched: number;
  unreachableCount: number;
  capped: boolean;
  channelsAvailable: { whatsapp: boolean; telegram: boolean; workerEnabled: boolean };
}> {
  const config = await getRegistrationConfig().catch(() => null);
  const channelsAvailable = {
    whatsapp: Boolean(config && resolveWhatsAppProvider(config) !== null),
    telegram: Boolean(config && config.telegramBotToken),
    workerEnabled: Boolean(config?.enabled),
  };

  const statusList: Array<"pending" | "confirmed"> =
    filter.bookingStatus === "confirmed"
      ? ["confirmed"]
      : filter.bookingStatus === "pending"
        ? ["pending"]
        : ["pending", "confirmed"];

  const conditions = [
    eq(bookingsTable.isArchived, false),
    isNull(bookingsTable.parentBookingId),
    inArray(bookingsTable.status, statusList),
  ];

  const cleanPackageId = filter.packageId && filter.packageId !== "all" ? filter.packageId.trim() : null;
  if (cleanPackageId) {
    conditions.push(eq(bookingsTable.packageId, cleanPackageId));
  } else {
    conditions.push(ne(packagesTable.status, "archived"));
  }
  if (filter.packageCategory && filter.packageCategory !== "all") {
    conditions.push(eq(packagesTable.category, filter.packageCategory));
  }

  const rows = await db
    .select({
      bookingId: bookingsTable.id,
      bookingReference: bookingsTable.reference,
      bookingStatus: bookingsTable.status,
      userId: bookingsTable.userId,
      agentId: bookingsTable.agentId,
      registeredByStaffId: bookingsTable.registeredByStaffId,
      fullName: bookingsTable.fullName,
      phone: bookingsTable.phone,
      aiSessionId: bookingsTable.aiSessionId,
      roomPreference: bookingsTable.roomPreference,
      specialRequestAddons: bookingsTable.specialRequestAddons,
      packageId: packagesTable.id,
      packageName: packagesTable.name,
      packageCategory: packagesTable.category,
      packageType: packagesTable.type,
      departureDate: packagesTable.departureDate,
      returnDate: packagesTable.returnDate,
      durationDays: packagesTable.durationDays,
      inclusions: packagesTable.inclusions,
      dateOutbound: packageDatesTable.outbound,
      dateReturn: packageDatesTable.returnDate,
      profileFullName: profilesTable.fullName,
      profilePhone: profilesTable.phone,
      profileRole: profilesTable.role,
    })
    .from(bookingsTable)
    .innerJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
    .leftJoin(packageDatesTable, eq(packageDatesTable.id, bookingsTable.packageDateId))
    .leftJoin(profilesTable, eq(profilesTable.id, bookingsTable.userId))
    .where(and(...conditions))
    .orderBy(desc(bookingsTable.createdAt))
    .limit(2000);

  if (rows.length === 0) {
    return {
      recipients: [],
      totalBookingsMatched: 0,
      unreachableCount: 0,
      capped: false,
      channelsAvailable,
    };
  }

  // Batch lookup sessions referenced by booking.aiSessionId (inspect actorRole so
  // staff/agent-operated chats are NEVER mistaken for the pilgrim's own chat!)
  const sessionIds = [...new Set(rows.map((r) => r.aiSessionId).filter((id): id is string => Boolean(id)))];
  const sessionById = new Map<
    string,
    { id: string; channel: AiChannel; channelUserId: string; actorRole: string | null }
  >();
  if (sessionIds.length > 0) {
    const sessions = await db
      .select({
        id: aiRegistrationSessionsTable.id,
        channel: aiRegistrationSessionsTable.channel,
        channelUserId: aiRegistrationSessionsTable.channelUserId,
        collectedData: aiRegistrationSessionsTable.collectedData,
      })
      .from(aiRegistrationSessionsTable)
      .where(inArray(aiRegistrationSessionsTable.id, sessionIds));
    for (const s of sessions) {
      const cd =
        s.collectedData && typeof s.collectedData === "object"
          ? (s.collectedData as Record<string, unknown>)
          : {};
      const actorRole = typeof cd.actorRole === "string" ? cd.actorRole : null;
      sessionById.set(s.id, {
        id: s.id,
        channel: s.channel,
        channelUserId: s.channelUserId,
        actorRole,
      });
    }
  }

  // Batch lookup linked channels for booking userIds
  const userIds = [...new Set(rows.map((r) => r.userId).filter((id): id is string => Boolean(id)))];
  const linksByProfile = new Map<string, Array<{ channel: AiChannel; channelUserId: string }>>();
  if (userIds.length > 0) {
    const hasLinksRes = await db.execute(
      sql`SELECT to_regclass('public.ai_channel_links') IS NOT NULL AS ok`,
    );
    if (rowsOf<{ ok: boolean }>(hasLinksRes)[0]?.ok) {
      const links = await db
        .select({
          profileId: aiChannelLinksTable.profileId,
          channel: aiChannelLinksTable.channel,
          channelUserId: aiChannelLinksTable.channelUserId,
        })
        .from(aiChannelLinksTable)
        .where(inArray(aiChannelLinksTable.profileId, userIds));
      for (const l of links) {
        const list = linksByProfile.get(l.profileId) ?? [];
        list.push({ channel: l.channel, channelUserId: l.channelUserId });
        linksByProfile.set(l.profileId, list);
      }
    }
  }

  // Lookup existing WhatsApp & Telegram sessions by exact channel_user_id so broadcasts
  // attach to live threads without ever colliding across country codes.
  const allWaDigits = new Set<string>();
  const allLinkedTgIds = new Set<string>();
  for (const r of rows) {
    const d1 = toWhatsAppRecipientDigits(r.phone);
    const d2 = toWhatsAppRecipientDigits(r.profilePhone);
    if (d1) allWaDigits.add(d1);
    if (d2) allWaDigits.add(d2);
    if (r.userId) {
      for (const l of linksByProfile.get(r.userId) ?? []) {
        if (l.channel === "whatsapp") {
          const ld = toWhatsAppRecipientDigits(l.channelUserId) ?? normalizeWhatsAppDigits(l.channelUserId);
          if (ld) allWaDigits.add(ld);
        } else if (l.channel === "telegram" && l.channelUserId) {
          allLinkedTgIds.add(l.channelUserId);
        }
      }
    }
  }
  const latestWaSessionByDigits = new Map<string, { id: string; channelUserId: string }>();
  if (allWaDigits.size > 0) {
    const waSessions = await db
      .select({
        id: aiRegistrationSessionsTable.id,
        channelUserId: aiRegistrationSessionsTable.channelUserId,
      })
      .from(aiRegistrationSessionsTable)
      .where(
        and(
          eq(aiRegistrationSessionsTable.channel, "whatsapp"),
          inArray(aiRegistrationSessionsTable.channelUserId, [...allWaDigits]),
        ),
      )
      .orderBy(desc(aiRegistrationSessionsTable.createdAt));
    for (const s of waSessions) {
      const exactDigits = normalizeWhatsAppDigits(s.channelUserId);
      if (exactDigits && !latestWaSessionByDigits.has(exactDigits)) {
        latestWaSessionByDigits.set(exactDigits, { id: s.id, channelUserId: s.channelUserId });
      }
    }
  }
  const latestTgSessionById = new Map<string, string>();
  if (allLinkedTgIds.size > 0) {
    const tgSessions = await db
      .select({
        id: aiRegistrationSessionsTable.id,
        channelUserId: aiRegistrationSessionsTable.channelUserId,
      })
      .from(aiRegistrationSessionsTable)
      .where(
        and(
          eq(aiRegistrationSessionsTable.channel, "telegram"),
          inArray(aiRegistrationSessionsTable.channelUserId, [...allLinkedTgIds]),
        ),
      )
      .orderBy(desc(aiRegistrationSessionsTable.createdAt));
    for (const s of tgSessions) {
      if (s.channelUserId && !latestTgSessionById.has(s.channelUserId)) {
        latestTgSessionById.set(s.channelUserId, s.id);
      }
    }
  }

  const channelFilter: BroadcastChannelFilter = filter.channel ?? "all";
  const deduped = new Map<string, BroadcastRecipient>();
  let unreachableCount = 0;

  for (const row of rows) {
    const summary = buildSummaryFromRecords({
      packageId: row.packageId,
      pkg: {
        name: row.packageName,
        category: row.packageCategory,
        type: row.packageType,
        departureDate: row.departureDate,
        returnDate: row.returnDate,
        durationDays: row.durationDays,
        inclusions: row.inclusions,
      },
      packageDate:
        row.dateOutbound || row.dateReturn
          ? { outbound: row.dateOutbound, returnDate: row.dateReturn }
          : null,
      roomPreference: row.roomPreference,
      specialRequestAddons: row.specialRequestAddons,
    });

    const pilgrimName = (row.fullName || row.profileFullName || "Pilgrim").trim();
    const bookingReference = row.bookingReference || row.bookingId.slice(0, 8).toUpperCase();
    const targets: Array<{ channel: AiChannel; channelUserId: string; sessionId: string | null }> = [];

    // 1. Booking's own AI session ONLY when initiated directly by the pilgrim (never staff/agent chat!)
    if (row.aiSessionId) {
      const s = sessionById.get(row.aiSessionId);
      if (s && s.actorRole !== "staff" && s.actorRole !== "agent") {
        targets.push({ channel: s.channel, channelUserId: s.channelUserId, sessionId: s.id });
      }
    }

    // 2. Pilgrim's linked portal channels (only when the profile belongs to the pilgrim, not a staff/agent account)
    const isPilgrimOwnedProfile =
      row.profileRole === "user" || (!row.registeredByStaffId && !row.agentId);
    if (row.userId && isPilgrimOwnedProfile) {
      const profileLinks = linksByProfile.get(row.userId) ?? [];
      for (const l of profileLinks) {
        if (!targets.some((t) => t.channel === l.channel && t.channelUserId === l.channelUserId)) {
          const attachedSessionId =
            l.channel === "whatsapp"
              ? (latestWaSessionByDigits.get(normalizeWhatsAppDigits(l.channelUserId))?.id ?? null)
              : (latestTgSessionById.get(l.channelUserId) ?? null);
          targets.push({
            channel: l.channel,
            channelUserId: l.channelUserId,
            sessionId: attachedSessionId,
          });
        }
      }
    }

    // 3. Fallback to booking/profile WhatsApp phone when no verified channel exists yet
    // (or when staff explicitly filtered to WhatsApp Only), avoiding duplicate sends to
    // Telegram-originated bookings when broadcasting to "All Channels".
    const needsWhatsAppPhoneFallback =
      channelFilter === "whatsapp"
        ? !targets.some((t) => t.channel === "whatsapp")
        : targets.length === 0;
    if (needsWhatsAppPhoneFallback) {
      const waDigits =
        toWhatsAppRecipientDigits(row.phone) ??
        (isPilgrimOwnedProfile ? toWhatsAppRecipientDigits(row.profilePhone) : null);
      if (waDigits) {
        const matchedSession = latestWaSessionByDigits.get(waDigits);
        targets.push({
          channel: "whatsapp",
          channelUserId: matchedSession?.channelUserId ?? waDigits,
          sessionId: matchedSession?.id ?? null,
        });
      }
    }

    const filteredTargets = targets.filter(
      (t) => channelFilter === "all" || t.channel === channelFilter,
    );

    if (filteredTargets.length === 0) {
      unreachableCount++;
      continue;
    }

    for (const target of filteredTargets) {
      const key = `${target.channel}:${target.channelUserId}`;
      if (deduped.has(key)) continue;
      deduped.set(key, {
        channel: target.channel,
        channelUserId: target.channelUserId,
        sessionId: target.sessionId,
        bookingId: row.bookingId,
        bookingReference,
        bookingStatus: row.bookingStatus,
        pilgrimName,
        maskedContact:
          target.channel === "whatsapp"
            ? maskPhone(target.channelUserId) || "WhatsApp"
            : `TG ••••${target.channelUserId.slice(-4)}`,
        packageId: row.packageId,
        packageName: row.packageName,
        packageCategory: row.packageCategory,
        departureDate: summary.departureDate,
        returnDate: summary.returnDate,
        durationDays: summary.durationDays,
        roomType: summary.roomType,
      });
    }
  }

  // Prioritize deliverable (configured-channel) recipients before applying the 500 cap
  // so unconfigured channels never crowd out reachable Telegram/WhatsApp pilgrims.
  const allRecipients = [...deduped.values()];
  const configuredRecipients = allRecipients.filter((r) =>
    r.channel === "whatsapp" ? channelsAvailable.whatsapp : channelsAvailable.telegram,
  );
  const unconfiguredRecipients = allRecipients.filter((r) =>
    r.channel === "whatsapp" ? !channelsAvailable.whatsapp : !channelsAvailable.telegram,
  );
  const orderedRecipients = [...configuredRecipients, ...unconfiguredRecipients];
  const capped = orderedRecipients.length > MAX_BROADCAST_RECIPIENTS;
  const recipients = capped ? orderedRecipients.slice(0, MAX_BROADCAST_RECIPIENTS) : orderedRecipients;

  return {
    recipients,
    totalBookingsMatched: rows.length,
    unreachableCount,
    capped,
    channelsAvailable,
  };
}

export async function previewPackageBroadcast(
  filter: PackageBroadcastFilter,
  sampleMessage?: string,
): Promise<BroadcastPreviewResult> {
  const {
    recipients,
    totalBookingsMatched,
    unreachableCount,
    capped,
    channelsAvailable,
  } = await resolvePackageBroadcastRecipients(filter);

  const whatsappCount = recipients.filter((r) => r.channel === "whatsapp").length;
  const telegramCount = recipients.filter((r) => r.channel === "telegram").length;
  const trimmedMsg = sampleMessage?.trim() || "";

  return {
    totalBookingsMatched,
    uniqueRecipients: recipients.length,
    whatsappCount,
    telegramCount,
    unreachableCount,
    capped,
    maxRecipients: MAX_BROADCAST_RECIPIENTS,
    channelsAvailable,
    sampleRecipients: recipients.slice(0, 25).map((r) => ({
      channel: r.channel,
      pilgrimName: r.pilgrimName,
      maskedContact: r.maskedContact,
      bookingReference: r.bookingReference,
      bookingStatus: r.bookingStatus,
      packageName: r.packageName,
      packageCategory: r.packageCategory,
      departureDate: r.departureDate,
      returnDate: r.returnDate,
      durationDays: r.durationDays,
      roomType: r.roomType,
    })),
    sampleRenderedMessage:
      trimmedMsg && recipients[0] ? renderBroadcastMessage(trimmedMsg, recipients[0]) : null,
  };
}

export async function sendPackageBroadcast(params: {
  filter: PackageBroadcastFilter;
  message: string;
  staffId: string;
  staffName: string;
  idempotencyKey?: string;
}): Promise<{
  broadcastId: string;
  queuedCount: number;
  whatsappCount: number;
  telegramCount: number;
  skippedCount: number;
  capped: boolean;
}> {
  const trimmed = params.message.trim();
  if (trimmed.length < 5 || trimmed.length > 1500) {
    throw new BroadcastError("Broadcast message must be between 5 and 1500 characters.", 400);
  }

  const {
    recipients,
    unreachableCount,
    capped,
    channelsAvailable,
  } = await resolvePackageBroadcastRecipients(params.filter);

  if (!channelsAvailable.workerEnabled) {
    throw new BroadcastError(
      "WhatsApp & Telegram channel automation is currently paused in Admin Settings. Enable it before sending broadcasts.",
      503,
    );
  }

  const deliverable = recipients.filter((r) =>
    r.channel === "whatsapp" ? channelsAvailable.whatsapp : channelsAvailable.telegram,
  );
  const skippedUnconfigured = recipients.length - deliverable.length;

  if (deliverable.length === 0) {
    throw new BroadcastError(
      recipients.length > 0
        ? "Matched recipients exist, but the selected WhatsApp/Telegram channel is not currently configured."
        : "No reachable pilgrims match the selected package and filters.",
      400,
    );
  }

  // Deterministic broadcastId when a client supplies an idempotencyKey (prevents accidental double-blasts on retry)
  const cleanIdempotency = params.idempotencyKey?.trim();
  const broadcastId = cleanIdempotency
    ? createHash("sha256")
        .update(`${params.staffId}:${cleanIdempotency}`)
        .digest("hex")
        .slice(0, 12)
    : randomUUID().slice(0, 12);

  let packageLabel = "All Packages";
  if (params.filter.packageId && params.filter.packageId !== "all") {
    const pkg = await db.query.packagesTable.findFirst({
      where: eq(packagesTable.id, params.filter.packageId),
      columns: { name: true },
    });
    if (pkg?.name) packageLabel = pkg.name;
  } else if (params.filter.packageCategory && params.filter.packageCategory !== "all") {
    const tierNames: Record<string, string> = {
      budget: "Economy (Budget) Packages",
      standard: "Standard Packages",
      premium: "Luxury (Premium) Packages",
    };
    packageLabel = tierNames[params.filter.packageCategory] || params.filter.packageCategory;
  }

  let queuedCount = 0;
  let whatsappCount = 0;
  let telegramCount = 0;

  await registrationTransaction(async () => {
    if (!(await hasJobsTable())) {
      throw new BroadcastError("Outbound messaging queue is unavailable right now.", 503);
    }

    if (cleanIdempotency) {
      await db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`broadcast:${broadcastId}`}, 0))`,
      );
      const existingAudit = await db
        .select({ metadata: aiRegistrationAuditTable.metadata })
        .from(aiRegistrationAuditTable)
        .where(
          and(
            eq(aiRegistrationAuditTable.event, "package_broadcast_sent"),
            sql`${aiRegistrationAuditTable.metadata} ->> 'broadcastId' = ${broadcastId}`,
          ),
        )
        .limit(1);
      if (existingAudit.length > 0) {
        const meta = (existingAudit[0].metadata ?? {}) as Record<string, unknown>;
        queuedCount = Number(meta.queuedCount || 0);
        whatsappCount = Number(meta.whatsappCount || 0);
        telegramCount = Number(meta.telegramCount || 0);
        return;
      }
    }

    // Batch multi-row INSERT in chunks of 100 (at most 5 queries instead of 1,000!)
    const CHUNK_SIZE = 100;
    for (let i = 0; i < deliverable.length; i += CHUNK_SIZE) {
      const slice = deliverable.slice(i, i + CHUNK_SIZE);
      const values = slice.map((recipient) => {
        const rendered = renderBroadcastMessage(trimmed, recipient);
        const dedupeKey = `broadcast:${broadcastId}:${recipient.channel}:${recipient.channelUserId}`;
        const payloadJson = JSON.stringify({ text: rendered, suppressButtonMenu: true });
        return sql`(${dedupeKey}, 'outbound', ${recipient.channel}, ${recipient.channelUserId}, ${payloadJson}::jsonb, ${recipient.sessionId ?? null})`;
      });
      const inserted = rowsOf<{ channel: AiChannel }>(
        await db.execute(sql`
          INSERT INTO ai_registration_jobs (dedupe_key, direction, channel, channel_user_id, payload, session_id)
          VALUES ${sql.join(values, sql`, `)}
          ON CONFLICT (dedupe_key) DO NOTHING
          RETURNING channel
        `),
      );
      for (const row of inserted) {
        queuedCount++;
        if (row.channel === "whatsapp") whatsappCount++;
        else telegramCount++;
      }
    }

    if (queuedCount === 0) {
      throw new BroadcastError("Outbound messaging queue did not accept any new broadcast jobs.", 503);
    }

    await db.insert(aiRegistrationAuditTable).values({
      id: randomUUID(),
      sessionId: null,
      submissionId: null,
      event: "package_broadcast_sent",
      actor: `staff:${params.staffId}`,
      metadata: {
        broadcastId,
        staffId: params.staffId,
        staffName: params.staffName,
        packageLabel,
        filter: params.filter,
        messagePreview: trimmed.slice(0, 300),
        queuedCount,
        whatsappCount,
        telegramCount,
        skippedCount: unreachableCount + skippedUnconfigured,
        capped,
      },
    });

    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: params.staffId,
      eventType: "channel_package_broadcast",
      metadata: {
        broadcastId,
        packageLabel,
        queuedCount,
        whatsappCount,
        telegramCount,
      },
    });
  });

  workers.wakeChat();
  return {
    broadcastId,
    queuedCount,
    whatsappCount,
    telegramCount,
    skippedCount: unreachableCount + skippedUnconfigured,
    capped,
  };
}

export async function listPackageBroadcastHistory(limit = 20) {
  const safeLimit = Math.min(Math.max(limit, 1), 50);
  const audits = await db
    .select({
      id: aiRegistrationAuditTable.id,
      actor: aiRegistrationAuditTable.actor,
      metadata: aiRegistrationAuditTable.metadata,
      createdAt: aiRegistrationAuditTable.createdAt,
    })
    .from(aiRegistrationAuditTable)
    .where(eq(aiRegistrationAuditTable.event, "package_broadcast_sent"))
    .orderBy(desc(aiRegistrationAuditTable.createdAt))
    .limit(safeLimit);

  const broadcastIds = audits
    .map((row) => {
      const meta = row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
      return typeof meta.broadcastId === "string" ? meta.broadcastId : null;
    })
    .filter((id): id is string => Boolean(id));

  const deliveryByBroadcast = new Map<
    string,
    { completed: number; pending: number; failed: number; skipped?: number }
  >();

  if (broadcastIds.length > 0 && (await hasJobsTable())) {
    const stats = rowsOf<{ broadcast_id: string; status: string; count: string }>(
      await db.execute(sql`
        SELECT split_part(dedupe_key, ':', 2) AS broadcast_id,
          CASE WHEN status='completed' AND last_error='Skipped by recipient preference' THEN 'skipped' ELSE status END AS status,
          count(*)::text AS count
        FROM ai_registration_jobs
        WHERE dedupe_key >= 'broadcast:'
          AND dedupe_key < 'broadcast;'
          AND split_part(dedupe_key, ':', 2) IN (${sql.join(
            broadcastIds.map((id) => sql`${id}`),
            sql`, `,
          )})
        GROUP BY 1, 2
      `),
    );
    for (const s of stats) {
      const entry = deliveryByBroadcast.get(s.broadcast_id) ?? {
        completed: 0,
        pending: 0,
        failed: 0,
      };
      const n = Number(s.count || 0);
      if (s.status === "skipped") entry.skipped = n;
      else if (s.status === "completed") entry.completed = n;
      else if (s.status === "pending") entry.pending = n;
      else if (s.status === "failed") entry.failed = n;
      deliveryByBroadcast.set(s.broadcast_id, entry);
    }
  }

  return audits.map((row) => {
    const meta = (row.metadata && typeof row.metadata === "object"
      ? (row.metadata as Record<string, any>)
      : {}) as Record<string, any>;
    const broadcastId = typeof meta.broadcastId === "string" ? meta.broadcastId : null;
    const delivery =
      (broadcastId ? deliveryByBroadcast.get(broadcastId) : undefined) ?? {
        completed: 0,
        pending: 0,
        failed: 0,
      };

    return {
      id: row.id,
      broadcastId,
      staffName: typeof meta.staffName === "string" ? meta.staffName : row.actor || "Staff",
      packageLabel: typeof meta.packageLabel === "string" ? meta.packageLabel : "Package Group",
      filter: meta.filter ?? {},
      messagePreview: typeof meta.messagePreview === "string" ? meta.messagePreview : "",
      queuedCount: Number(meta.queuedCount || 0),
      whatsappCount: Number(meta.whatsappCount || 0),
      telegramCount: Number(meta.telegramCount || 0),
      skippedCount: Number(meta.skippedCount || 0),
      delivery,
      createdAt: row.createdAt,
    };
  });
}
