import { registrationDb as db } from "./database";
import { bookingsTable, packagesTable, profilesTable, agentClientsTable, aiRegistrationSubmissionsTable } from "@workspace/db";
import { eq, or, and, ne, desc, sql } from "drizzle-orm";
import {
  normalizePassport,
  normalizePhone,
  normalizeEmail,
  normalizeName,
  normalizeDate,
  similarity,
} from "./normalizers";

export type DuplicateStatus = "no_duplicate_detected" | "possible_duplicate" | "duplicate_confirmed";

export interface DuplicateMatch {
  source: "booking" | "profile" | "agent_client" | "submission";
  id: string;
  reason: string;
  fullName?: string | null;
}

export interface DuplicateCandidate {
  passportNumber?: string | null;
  passportImageHash?: string | null;
  excludeSessionId?: string;
  excludeBatchId?: string;
  phone?: string | null;
  email?: string | null;
  fullName?: string | null;
  dateOfBirth?: string | null;
}

export interface DuplicateDetectionResult {
  status: DuplicateStatus;
  matches: DuplicateMatch[];
}

const NAME_SIMILARITY_THRESHOLD = 0.88;

/**
 * Three-tier duplicate detection, run against the existing booking/profile/
 * agent-client tables (no new index of PII — just normalized comparisons).
 *
 * duplicate_confirmed: exact normalized passport, identical passport image
 * hash, or same email with an active booking.
 * possible_duplicate: fuzzy name match (>= 0.88) + matching DOB, or same
 * phone with a different passport.
 * no_duplicate_detected: nothing matched.
 */
export async function detectDuplicate(
  candidate: DuplicateCandidate,
): Promise<DuplicateDetectionResult> {
  const passport = normalizePassport(candidate.passportNumber);
  const phone = normalizePhone(candidate.phone);
  const email = normalizeEmail(candidate.email);
  const name = normalizeName(candidate.fullName);
  const dob = normalizeDate(candidate.dateOfBirth);

  const confirmed: DuplicateMatch[] = [];
  const possible: DuplicateMatch[] = [];

  /* ── Tier: duplicate_confirmed — exact passport number ── */
  if (passport) {
    const bookingMatches = await db
      .select({ id: bookingsTable.id, fullName: bookingsTable.fullName, passportNumber: bookingsTable.passportNumber })
      .from(bookingsTable)
      .where(
        and(
          eq(bookingsTable.isArchived, false),
          ne(bookingsTable.status, "cancelled"),
          sql`UPPER(REGEXP_REPLACE(${bookingsTable.passportNumber}, '[^A-Za-z0-9]', '', 'g')) = ${passport}`,
        ),
      );
    for (const m of bookingMatches) {
      confirmed.push({ source: "booking", id: m.id, reason: "exact_passport_match", fullName: m.fullName });
    }

    const profileMatches = await db
      .select({ id: profilesTable.id, fullName: profilesTable.fullName, passportNumber: profilesTable.passportNumber })
      .from(profilesTable)
      .where(sql`UPPER(REGEXP_REPLACE(${profilesTable.passportNumber}, '[^A-Za-z0-9]', '', 'g')) = ${passport}`);
    for (const m of profileMatches) {
      confirmed.push({ source: "profile", id: m.id, reason: "exact_passport_match", fullName: m.fullName });
    }

    const agentClientMatches = await db
      .select({ id: agentClientsTable.id, fullName: agentClientsTable.fullName, passportNumber: agentClientsTable.passportNumber })
      .from(agentClientsTable)
      .where(sql`UPPER(REGEXP_REPLACE(${agentClientsTable.passportNumber}, '[^A-Za-z0-9]', '', 'g')) = ${passport}`);
    for (const m of agentClientMatches) {
      confirmed.push({ source: "agent_client", id: m.id, reason: "exact_passport_match", fullName: m.fullName });
    }
  }

  /* ── Tier: duplicate_confirmed — identical passport image hash ── */
  if (candidate.passportImageHash) {
    const rows = await db
      .select({
        id: aiRegistrationSubmissionsTable.id,
        bookingId: aiRegistrationSubmissionsTable.bookingId,
        bookingStatus: bookingsTable.status,
        bookingIsArchived: bookingsTable.isArchived,
      })
      .from(aiRegistrationSubmissionsTable)
      .leftJoin(bookingsTable, eq(aiRegistrationSubmissionsTable.bookingId, bookingsTable.id))
      .where(
        and(
          eq(aiRegistrationSubmissionsTable.passportImageHash, candidate.passportImageHash),
          ne(aiRegistrationSubmissionsTable.status, "rejected"),
          candidate.excludeSessionId
            ? sql`${aiRegistrationSubmissionsTable.sessionId} <> ${candidate.excludeSessionId}`
            : undefined,
        ),
      );
    for (const row of rows) {
      if (row.bookingId && (row.bookingStatus === "cancelled" || row.bookingIsArchived === true)) {
        continue;
      }
      confirmed.push({ source: "submission", id: row.id, reason: "identical_passport_image" });
    }
  }

  if (email) {
    const activeBookings = await db
      .select({ id: bookingsTable.id, fullName: bookingsTable.fullName })
      .from(bookingsTable)
      .where(
        and(
          eq(bookingsTable.isArchived, false),
          sql`LOWER(TRIM(${bookingsTable.email})) = ${email}`,
          or(eq(bookingsTable.status, "pending"), eq(bookingsTable.status, "confirmed")),
        ),
      );
    for (const m of activeBookings) {
      confirmed.push({ source: "booking", id: m.id, reason: "same_email_active_booking", fullName: m.fullName });
    }
  }

  if (confirmed.length > 0) {
    return { status: "duplicate_confirmed", matches: dedupe(confirmed) };
  }

  /* ── Tier: possible_duplicate — fuzzy name + matching DOB ── */
  if (name && dob) {
    const dobMatches = await db
      .select({ id: bookingsTable.id, fullName: bookingsTable.fullName, dateOfBirth: bookingsTable.dateOfBirth })
      .from(bookingsTable)
      .where(
        and(
          eq(bookingsTable.isArchived, false),
          ne(bookingsTable.status, "cancelled"),
          eq(bookingsTable.dateOfBirth, dob),
        ),
      );
    for (const m of dobMatches) {
      const score = similarity(name, normalizeName(m.fullName));
      if (score >= NAME_SIMILARITY_THRESHOLD) {
        possible.push({ source: "booking", id: m.id, reason: `fuzzy_name_dob_match (${score.toFixed(2)})`, fullName: m.fullName });
      }
    }
  }

  /* ── Tier: possible_duplicate — same phone, different passport ── */
  if (phone) {
    const phoneMatches = await db
      .select({ id: bookingsTable.id, fullName: bookingsTable.fullName, passportNumber: bookingsTable.passportNumber, phone: bookingsTable.phone, batchId: bookingsTable.batchId })
      .from(bookingsTable)
      .where(
        and(
          eq(bookingsTable.isArchived, false),
          ne(bookingsTable.status, "cancelled"),
          sql`RIGHT(REGEXP_REPLACE(${bookingsTable.phone}, '[^0-9]', '', 'g'), 10) = ${phone}`,
        ),
      );
    for (const m of phoneMatches) {
      if (candidate.excludeBatchId && m.batchId === candidate.excludeBatchId) continue;
      const existingPassport = normalizePassport(m.passportNumber);
      if (!passport || !existingPassport || existingPassport !== passport) {
        possible.push({ source: "booking", id: m.id, reason: "same_phone_different_passport", fullName: m.fullName });
      }
    }
  }

  let batchWalkinProfileIds = new Set<string>();
  if (phone && candidate.excludeBatchId) {
    const batchUsers = await db
      .select({ userId: bookingsTable.userId })
      .from(bookingsTable)
      .where(eq(bookingsTable.batchId, candidate.excludeBatchId));
    batchWalkinProfileIds = new Set(
      batchUsers.map((r) => r.userId).filter((id): id is string => Boolean(id)),
    );
  }

  for (const [source, table] of [["profile", profilesTable], ["agent_client", agentClientsTable]] as const) {
    if (name && dob) {
      const matches = await db.select({ id: table.id, fullName: table.fullName }).from(table).where(eq(table.dateOfBirth, dob));
      for (const match of matches) {
        if (similarity(name, normalizeName(match.fullName)) >= NAME_SIMILARITY_THRESHOLD) possible.push({ source, id: match.id, fullName: match.fullName, reason: "fuzzy_name_dob_match" });
      }
    }
    if (phone) {
      if (source === "profile") {
        const matches = await db
          .select({
            id: profilesTable.id,
            fullName: profilesTable.fullName,
            passportNumber: profilesTable.passportNumber,
            clerkUserId: profilesTable.clerkUserId,
          })
          .from(profilesTable)
          .where(sql`RIGHT(REGEXP_REPLACE(${profilesTable.phone}, '[^0-9]', '', 'g'), 10) = ${phone}`);
        for (const match of matches) {
          if (
            candidate.excludeBatchId &&
            !match.passportNumber &&
            typeof match.clerkUserId === "string" &&
            match.clerkUserId.startsWith("walkin-") &&
            batchWalkinProfileIds.has(match.id)
          ) {
            continue;
          }
          if (!passport || normalizePassport(match.passportNumber) !== passport) {
            possible.push({ source, id: match.id, fullName: match.fullName, reason: "same_phone_different_passport" });
          }
        }
      } else {
        const matches = await db
          .select({ id: agentClientsTable.id, fullName: agentClientsTable.fullName, passportNumber: agentClientsTable.passportNumber })
          .from(agentClientsTable)
          .where(sql`RIGHT(REGEXP_REPLACE(${agentClientsTable.phone}, '[^0-9]', '', 'g'), 10) = ${phone}`);
        for (const match of matches) {
          if (!passport || normalizePassport(match.passportNumber) !== passport) {
            possible.push({ source, id: match.id, fullName: match.fullName, reason: "same_phone_different_passport" });
          }
        }
      }
    }
  }

  if (possible.length > 0) {
    return { status: "possible_duplicate", matches: dedupe(possible) };
  }

  return { status: "no_duplicate_detected", matches: [] };
}

function dedupe(matches: DuplicateMatch[]): DuplicateMatch[] {
  const seen = new Set<string>();
  const out: DuplicateMatch[] = [];
  for (const m of matches) {
    const key = `${m.source}:${m.id}:${m.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(m);
    }
  }
  return out;
}

export function formatOrdinal(n: number): string {
  const abs = Math.max(1, Math.floor(n));
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${abs}th`;
  switch (abs % 10) {
    case 1: return `${abs}st`;
    case 2: return `${abs}nd`;
    case 3: return `${abs}rd`;
    default: return `${abs}th`;
  }
}

export interface PassportHistoryRecord {
  bookingId: string;
  reference: string | null;
  fullName: string | null;
  firstName: string | null;
  lastName: string | null;
  civility: string | null;
  gender: string | null;
  dateOfBirth: string | null;
  placeOfBirth: string | null;
  nationality: string | null;
  ethnicGroup: string | null;
  maritalStatus: string | null;
  levelOfStudy: string | null;
  phone: string | null;
  email: string | null;
  country: string | null;
  city: string | null;
  address: string | null;
  passportNumber: string | null;
  passportIssueDate: string | null;
  passportExpiry: string | null;
  passportIssuingAuthority: string | null;
  passportCopyUrl: string | null;
  profilePhotoUrl: string | null;
  packageName: string | null;
  packageType: string | null;
  status: string;
  createdAt: string;
}

export interface PassportRegistrationHistory {
  found: boolean;
  normalizedPassport: string | null;
  previousCount: number;
  nextRegistrationNumber: number;
  ordinalLabel: string;
  latestRecord: PassportHistoryRecord | null;
  history: Array<{
    bookingId: string;
    reference: string | null;
    fullName: string | null;
    packageName: string | null;
    status: string;
    createdAt: string;
  }>;
}

/**
 * Soft-detection lookup for returning pilgrims by normalized passport number.
 * Never rejects a registration — returns a sneak peek of the latest record plus
 * the ordinal count (e.g. "2nd Registration", "3rd Registration", "5th Registration").
 */
export async function lookupPassportRegistrationHistory(
  rawPassport: string | null | undefined,
): Promise<PassportRegistrationHistory> {
  const normalized = normalizePassport(rawPassport);
  if (!normalized || normalized.length < 5) {
    return {
      found: false,
      normalizedPassport: normalized,
      previousCount: 0,
      nextRegistrationNumber: 1,
      ordinalLabel: "1st Registration",
      latestRecord: null,
      history: [],
    };
  }

  const rows = await db
    .select({
      total: sql<number>`(count(*) over())::int`,
      bookingId: bookingsTable.id,
      reference: bookingsTable.reference,
      fullName: bookingsTable.fullName,
      firstName: bookingsTable.firstName,
      lastName: bookingsTable.lastName,
      civility: bookingsTable.civility,
      gender: bookingsTable.gender,
      dateOfBirth: bookingsTable.dateOfBirth,
      placeOfBirth: bookingsTable.placeOfBirth,
      nationality: bookingsTable.nationality,
      ethnicGroup: bookingsTable.ethnicGroup,
      maritalStatus: bookingsTable.maritalStatus,
      levelOfStudy: bookingsTable.levelOfStudy,
      phone: bookingsTable.phone,
      email: bookingsTable.email,
      country: bookingsTable.country,
      city: bookingsTable.city,
      address: bookingsTable.address,
      passportNumber: bookingsTable.passportNumber,
      passportIssueDate: bookingsTable.passportIssueDate,
      passportExpiry: bookingsTable.passportExpiry,
      passportIssuingAuthority: bookingsTable.passportIssuingAuthority,
      status: bookingsTable.status,
      createdAt: bookingsTable.createdAt,
      packageName: packagesTable.name,
      packageType: packagesTable.type,
    })
    .from(bookingsTable)
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .where(
      and(
        eq(bookingsTable.isArchived, false),
        ne(bookingsTable.status, "cancelled"),
        sql`UPPER(REGEXP_REPLACE(${bookingsTable.passportNumber}, '[^A-Za-z0-9]', '', 'g')) = ${normalized}`,
      ),
    )
    .orderBy(desc(bookingsTable.createdAt))
    .limit(8);

  const previousCount = rows[0]?.total ?? 0;
  const nextRegistrationNumber = previousCount + 1;
  const ordinalLabel = `${formatOrdinal(nextRegistrationNumber)} Registration`;

  const mapped: PassportHistoryRecord[] = rows.map((r) => ({
    bookingId: r.bookingId,
    reference: r.reference ?? null,
    fullName: r.fullName ?? null,
    firstName: r.firstName ?? null,
    lastName: r.lastName ?? null,
    civility: r.civility ?? null,
    gender: r.gender ?? null,
    dateOfBirth: r.dateOfBirth ?? null,
    placeOfBirth: r.placeOfBirth ?? null,
    nationality: r.nationality ?? null,
    ethnicGroup: r.ethnicGroup ?? null,
    maritalStatus: r.maritalStatus ?? null,
    levelOfStudy: r.levelOfStudy ?? null,
    phone: r.phone ?? null,
    email: r.email ?? null,
    country: r.country ?? null,
    city: r.city ?? null,
    address: r.address ?? null,
    passportNumber: r.passportNumber ?? null,
    passportIssueDate: r.passportIssueDate ?? null,
    passportExpiry: r.passportExpiry ?? null,
    passportIssuingAuthority: r.passportIssuingAuthority ?? null,
    passportCopyUrl: null,
    profilePhotoUrl: null,
    packageName: r.packageName ?? null,
    packageType: r.packageType ?? null,
    status: r.status,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  }));

  return {
    found: previousCount > 0,
    normalizedPassport: normalized,
    previousCount,
    nextRegistrationNumber,
    ordinalLabel,
    latestRecord: mapped[0] ?? null,
    history: mapped.slice(0, 8).map((r) => ({
      bookingId: r.bookingId,
      reference: r.reference,
      fullName: r.fullName,
      packageName: r.packageName,
      status: r.status,
      createdAt: r.createdAt,
    })),
  };
}
