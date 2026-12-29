import { notifyJourney } from "./journeyProgress";
import { canChangeVisa, paidForVisa } from "../visaPolicy";
import { randomUUID } from "node:crypto";
import { and, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import {
  agentsTable,
  aiChannelLinksTable,
  aiRegistrationSessionsTable,
  bookingsTable,
  documentsTable,
  notificationsTable,
  packagesTable,
  profilesTable,
  staffPermissionsTable,
  userActivityTable,
  visaApplicationsTable,
} from "@workspace/db";
import { registrationDb as db, registrationTransaction } from "./database";
import { enqueueReply } from "../channels/ChannelQueue";
import { lookupBinding } from "../channels/bookingDelivery";
import { hasStaffGrant } from "../../lib/bookingAccess";
import { parseBookingSpecialRequestSnapshots, type SpecialRequestAddonSnapshot } from "../specialRequests";
import type { StaffDepartment } from "./ChannelIdentityService";

export type { StaffDepartment };

export type PassportWorkflowStatus =
  | "pending"
  | "received"
  | "verified"
  | "submitted_embassy"
  | "issue_flagged"
  | "returned";

export type VisaWorkflowStatus =
  | "awaiting_payment"
  | "pending"
  | "submitted"
  | "approved"
  | "rejected";

export class DepartmentActionError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "DepartmentActionError";
    this.status = status;
  }
}

export interface DepartmentLogEntry {
  id: string;
  type: "visa" | "passport" | "handoff" | "note";
  actorId: string;
  actorName: string;
  department?: StaffDepartment;
  targetDepartment?: StaffDepartment;
  status?: string;
  note?: string;
  createdAt: string;
}

export interface StaffBookingHubCard {
  bookingId: string;
  reference: string;
  fullName: string;
  phone: string | null;
  passportNumber: string | null;
  passportExpiry: string | null;
  packageName: string | null;
  agentName: string | null;
  agentCode: string | null;
  bookingStatus: string;
  totalPrice: number;
  amountPaid: number;
  balanceNgn: number;
  passportStatus: PassportWorkflowStatus;
  passportStatusNotes: string | null;
  visaStatus: VisaWorkflowStatus;
  visaNumber: string | null;
  visaNotes: string | null;
  activeDepartment: StaffDepartment | null;
  departmentLogs: DepartmentLogEntry[];
  registeredByStaffId: string | null;
  agentId: string | null;
  isArchived: boolean;
  roomPreference: string | null;
  specialRequests: string | null;
  specialRequestAddons: SpecialRequestAddonSnapshot[];
}

const VALID_DEPARTMENTS = new Set<StaffDepartment>([
  "registration",
  "passport",
  "visa",
  "finance",
  "operations",
]);

const VALID_PASSPORT_STATUSES = new Set<PassportWorkflowStatus>([
  "pending",
  "received",
  "verified",
  "submitted_embassy",
  "issue_flagged",
  "returned",
]);

const VALID_VISA_STATUSES = new Set<VisaWorkflowStatus>([
  "awaiting_payment",
  "pending",
  "submitted",
  "approved",
  "rejected",
]);

const DEPARTMENT_LABELS: Record<StaffDepartment, string> = {
  registration: "Registration Desk",
  passport: "Passport Dept",
  visa: "Visa Dept",
  finance: "Finance Dept",
  operations: "Operations / Ground Staff",
};

const DEPARTMENT_PERMISSIONS: Record<StaffDepartment, string[]> = {
  registration: ["register_pilgrim", "ai_registrations", "bookings", "pilgrims"],
  passport: ["passports"],
  visa: ["visa_management"],
  finance: ["payments"],
  operations: ["ground_staff"],
};

const OPERATIONAL_STAFF_PERMISSIONS = [
  "register_pilgrim",
  "ai_registrations",
  "bookings",
  "pilgrims",
  "payments",
  "passports",
  "visa_management",
  "ground_staff",
] as const;

const DEPARTMENT_ADMIN_LINKS: Record<StaffDepartment, string> = {
  registration: "/admin/bookings",
  passport: "/admin/passports",
  visa: "/admin/visa-management",
  finance: "/admin/payments",
  operations: "/admin/ground-staff",
};

const PASSPORT_STATUS_LABELS: Record<PassportWorkflowStatus, string> = {
  pending: "Pending",
  received: "Received",
  verified: "Verified",
  submitted_embassy: "Submitted to Embassy",
  issue_flagged: "Issue Flagged",
  returned: "Returned",
};

const MAX_DEPARTMENT_LOGS = 50;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []);
}

async function hasTable(tableName: string): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT to_regclass(${`public.${tableName}`}) IS NOT NULL AS ok`,
  );
  return Boolean(rowsOf<{ ok: boolean }>(res)[0]?.ok);
}

function escapeIlikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function readCustomData(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  return {};
}

function parseDepartmentLogs(raw: unknown): DepartmentLogEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: DepartmentLogEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const type = rec.type;
    if (type !== "visa" && type !== "passport" && type !== "handoff" && type !== "note") {
      continue;
    }
    const id = typeof rec.id === "string" && rec.id ? rec.id : randomUUID();
    const actorId = typeof rec.actorId === "string" ? rec.actorId : "";
    const actorName = typeof rec.actorName === "string" && rec.actorName ? rec.actorName : "Staff";
    const createdAt =
      typeof rec.createdAt === "string" && rec.createdAt
        ? rec.createdAt
        : new Date().toISOString();

    const entry: DepartmentLogEntry = {
      id,
      type,
      actorId,
      actorName,
      createdAt,
    };
    if (typeof rec.department === "string" && VALID_DEPARTMENTS.has(rec.department as StaffDepartment)) {
      entry.department = rec.department as StaffDepartment;
    }
    if (
      typeof rec.targetDepartment === "string" &&
      VALID_DEPARTMENTS.has(rec.targetDepartment as StaffDepartment)
    ) {
      entry.targetDepartment = rec.targetDepartment as StaffDepartment;
    }
    if (typeof rec.status === "string" && rec.status) {
      entry.status = rec.status;
    }
    if (typeof rec.note === "string" && rec.note) {
      entry.note = rec.note;
    }
    entries.push(entry);
  }
  return entries;
}

function appendDepartmentLog(
  rawCustomData: unknown,
  entry: DepartmentLogEntry,
  extra?: { activeDepartment?: StaffDepartment },
): Record<string, unknown> {
  const next = readCustomData(rawCustomData);
  const existing = parseDepartmentLogs(next.departmentLogs);
  const combined = [...existing, entry];
  next.departmentLogs =
    combined.length > MAX_DEPARTMENT_LOGS
      ? combined.slice(combined.length - MAX_DEPARTMENT_LOGS)
      : combined;
  if (extra?.activeDepartment) {
    next.activeDepartment = extra.activeDepartment;
  }
  return next;
}

function normalizePassportStatus(raw: string | null | undefined): PassportWorkflowStatus {
  if (raw && VALID_PASSPORT_STATUSES.has(raw as PassportWorkflowStatus)) {
    return raw as PassportWorkflowStatus;
  }
  return "pending";
}

function normalizeVisaStatus(raw: string | null | undefined): VisaWorkflowStatus {
  if (raw && VALID_VISA_STATUSES.has(raw as VisaWorkflowStatus)) {
    return raw as VisaWorkflowStatus;
  }
  if (raw === "processing") return "submitted";
  return "pending";
}

function resolveFullName(booking: typeof bookingsTable.$inferSelect): string {
  const explicit = booking.fullName?.trim();
  if (explicit) return explicit;
  const combined = [booking.firstName, booking.lastName].filter(Boolean).join(" ").trim();
  return combined || "Pilgrim";
}

function validateIsoDate(value: string | undefined, fieldLabel: string): string | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new DepartmentActionError(`${fieldLabel} must use YYYY-MM-DD format.`, 400);
  }
  return trimmed;
}

function toHubCard(
  booking: typeof bookingsTable.$inferSelect,
  pkgName: string | null,
  agent: { businessName: string; companyName: string | null; agentCode: string | null } | null,
  visaApp: typeof visaApplicationsTable.$inferSelect | null,
): StaffBookingHubCard {
  const totalPrice = Number(booking.totalPrice || 0);
  const amountPaid = Number(booking.amountPaid || 0);
  const balanceNgn = Math.max(0, Number((totalPrice - amountPaid).toFixed(2)));
  const customData = readCustomData(booking.customData);
  const rawActiveDept = customData.activeDepartment;
  const activeDepartment =
    typeof rawActiveDept === "string" && VALID_DEPARTMENTS.has(rawActiveDept as StaffDepartment)
      ? (rawActiveDept as StaffDepartment)
      : null;

  return {
    bookingId: booking.id,
    reference: booking.reference || booking.id,
    fullName: resolveFullName(booking),
    phone: booking.phone ?? null,
    passportNumber: booking.passportNumber ?? null,
    passportExpiry: booking.passportExpiry ? String(booking.passportExpiry) : null,
    packageName: pkgName,
    agentName: agent ? agent.businessName || agent.companyName || null : null,
    agentCode: agent?.agentCode ?? null,
    bookingStatus: booking.status,
    totalPrice,
    amountPaid,
    balanceNgn,
    passportStatus: normalizePassportStatus(booking.passportStatus),
    passportStatusNotes: booking.passportStatusNotes ?? null,
    visaStatus: normalizeVisaStatus(visaApp?.status),
    visaNumber: visaApp?.visaNumber ?? booking.visaNumber ?? null,
    visaNotes: visaApp?.notes ?? visaApp?.rejectionReason ?? null,
    activeDepartment,
    departmentLogs: parseDepartmentLogs(customData.departmentLogs),
    registeredByStaffId: booking.registeredByStaffId ?? null,
    agentId: booking.agentId ?? null,
    isArchived: Boolean(booking.isArchived),
    roomPreference: booking.roomPreference ?? null,
    specialRequests: booking.specialRequests ?? null,
    specialRequestAddons: parseBookingSpecialRequestSnapshots(booking.specialRequestAddons),
  };
}

async function hydrateHubCards(
  bookings: Array<typeof bookingsTable.$inferSelect>,
): Promise<StaffBookingHubCard[]> {
  if (bookings.length === 0) return [];

  const packageIds = [...new Set(bookings.map((b) => b.packageId).filter(Boolean))];
  const agentIds = [
    ...new Set(bookings.map((b) => b.agentId).filter((v): v is string => Boolean(v))),
  ];
  const bookingIds = bookings.map((b) => b.id);

  const packages = packageIds.length
    ? await db
        .select({ id: packagesTable.id, name: packagesTable.name })
        .from(packagesTable)
        .where(inArray(packagesTable.id, packageIds))
    : [];
  const agents = agentIds.length
    ? await db
        .select({
          id: agentsTable.id,
          businessName: agentsTable.businessName,
          companyName: agentsTable.companyName,
          agentCode: agentsTable.agentCode,
        })
        .from(agentsTable)
        .where(inArray(agentsTable.id, agentIds))
    : [];
  const visas = await db
    .select()
    .from(visaApplicationsTable)
    .where(inArray(visaApplicationsTable.bookingId, bookingIds))
    .orderBy(desc(visaApplicationsTable.updatedAt), desc(visaApplicationsTable.createdAt));

  const packageMap = new Map(packages.map((p) => [p.id, p.name]));
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const visaMap = new Map<string, typeof visaApplicationsTable.$inferSelect>();
  for (const v of visas) {
    if (!visaMap.has(v.bookingId)) {
      visaMap.set(v.bookingId, v);
    }
  }

  return bookings.map((booking) =>
    toHubCard(
      booking,
      packageMap.get(booking.packageId) ?? null,
      booking.agentId ? agentMap.get(booking.agentId) ?? null : null,
      visaMap.get(booking.id) ?? null,
    ),
  );
}

/**
 * Live transactional FOR SHARE authorization check against `profiles` and
 * `staff_permissions`. Always invoke AFTER locking the target `bookings` row
 * FOR UPDATE to preserve lock ordering across the codebase.
 */
async function verifyLiveStaffPermission(
  staffProfileId: string,
  requiredPermissions?: string[],
  deniedMessage = "You do not have department permission to perform this action.",
): Promise<{ id: string; fullName: string; role: string }> {
  const [profile] = await db
    .select({
      id: profilesTable.id,
      fullName: profilesTable.fullName,
      role: profilesTable.role,
      accountStatus: profilesTable.accountStatus,
    })
    .from(profilesTable)
    .where(eq(profilesTable.id, staffProfileId))
    .for("share");

  if (!profile || profile.accountStatus !== "active") {
    throw new DepartmentActionError("Your staff account is not active.", 403);
  }
  if (profile.role !== "super_admin" && profile.role !== "admin" && profile.role !== "staff") {
    throw new DepartmentActionError("Only active FlyRaudah staff can perform this action.", 403);
  }

  if (profile.role === "staff") {
    const permsToCheck =
      requiredPermissions && requiredPermissions.length > 0
        ? requiredPermissions
        : [...OPERATIONAL_STAFF_PERMISSIONS];
    const grants = await db
      .select({ permission: staffPermissionsTable.permission })
      .from(staffPermissionsTable)
      .where(
        and(
          eq(staffPermissionsTable.userId, profile.id),
          inArray(staffPermissionsTable.permission, permsToCheck),
        ),
      )
      .for("share");
    if (grants.length === 0) {
      throw new DepartmentActionError(deniedMessage, 403);
    }
  }

  return {
    id: profile.id,
    fullName: profile.fullName,
    role: profile.role,
  };
}

async function lockBookingForUpdate(
  bookingId: string,
): Promise<typeof bookingsTable.$inferSelect> {
  await db.execute(sql`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`);
  const booking = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, bookingId),
  });
  if (!booking) {
    throw new DepartmentActionError("Booking not found.", 404);
  }
  if (booking.isArchived) {
    throw new DepartmentActionError("Cannot update an archived booking.", 400);
  }
  return booking;
}

/** Look up a single booking for staff by reference (case-insensitive) or booking ID. */
export async function lookupBookingForStaff(
  refOrId: string,
): Promise<StaffBookingHubCard | null> {
  const trimmed = refOrId.trim();
  if (!trimmed) return null;

  const [booking] = await db
    .select()
    .from(bookingsTable)
    .where(
      or(
        eq(bookingsTable.id, trimmed),
        sql`UPPER(${bookingsTable.reference}) = UPPER(${trimmed})`,
      ),
    )
    .limit(1);

  if (!booking) return null;
  const [card] = await hydrateHubCards([booking]);
  return card ?? null;
}

/** Search non-archived bookings by reference or name without exposing document or phone lookups. */
export async function searchBookingsForStaff(
  query: string,
  limit = 5,
): Promise<StaffBookingHubCard[]> {
  const trimmed = query.trim();
  if (trimmed.length < 3) return [];

  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit) || 5));
  const pattern = `%${escapeIlikePattern(trimmed)}%`;

  const bookings = await db
    .select()
    .from(bookingsTable)
    .where(
      and(
        eq(bookingsTable.isArchived, false),
        or(
          ilike(bookingsTable.reference, pattern),
          ilike(bookingsTable.fullName, pattern),
          ilike(bookingsTable.firstName, pattern),
          ilike(bookingsTable.lastName, pattern),
        ),
      ),
    )
    .orderBy(
      sql`CASE WHEN UPPER(${bookingsTable.reference}) = UPPER(${trimmed}) THEN 0 ELSE 1 END`,
      desc(bookingsTable.createdAt),
    )
    .limit(safeLimit);

  return hydrateHubCards(bookings);
}

/**
 * Update a pilgrim's visa status from WhatsApp/Telegram (or shared staff desk),
 * syncing `visa_applications`, `bookings`, `user_activity`, `notifications`, and
 * proactively notifying the pilgrim on chat when approved.
 */
export async function updateVisaFromChannel(params: {
  bookingId: string;
  staffProfileId: string;
  staffRole: string;
  staffName: string;
  status: VisaWorkflowStatus;
  visaNumber?: string;
  visaExpiry?: string;
  notes?: string;
  rejectionReason?: string;
  notifyPilgrim?: boolean;
}): Promise<StaffBookingHubCard> {
  if (!VALID_VISA_STATUSES.has(params.status)) {
    throw new DepartmentActionError(
      "Invalid visa status. Use awaiting_payment, pending, submitted, approved, or rejected.",
      400,
    );
  }
  const cleanExpiry = validateIsoDate(params.visaExpiry, "Visa expiry date");
  const cleanVisaNumber =
    params.visaNumber !== undefined ? params.visaNumber.trim() || null : undefined;
  const cleanNotes =
    params.notes !== undefined ? params.notes.trim().slice(0, 600) || null : undefined;
  const cleanRejection =
    params.rejectionReason !== undefined
      ? params.rejectionReason.trim().slice(0, 600) || null
      : params.status === "rejected" && cleanNotes
        ? cleanNotes
        : undefined;

  return registrationTransaction(async () => {
    const booking = await lockBookingForUpdate(params.bookingId);
    const liveStaff = await verifyLiveStaffPermission(
      params.staffProfileId,
      ["visa_management"],
      "Visa department permission (visa_management) is required to update visa status.",
    );

    const actorName = params.staffName.trim() || liveStaff.fullName || "Staff";
    const fullName = resolveFullName(booking);
    const ref = booking.reference || booking.id;
    const now = new Date();

    const [existingVisa] = await db
      .select()
      .from(visaApplicationsTable)
      .where(eq(visaApplicationsTable.bookingId, booking.id))
      .orderBy(desc(visaApplicationsTable.updatedAt), desc(visaApplicationsTable.createdAt))
      .limit(1);

    if (!canChangeVisa(booking, existingVisa?.status ?? (paidForVisa(booking) ? "pending" : "awaiting_payment"), params.status))
      throw new DepartmentActionError("Check payment and the current visa status before updating this booking.", 409);
    if (params.notifyPilgrim === false) await db.execute(sql`SELECT set_config('flyraudah.skip_visa_notice', 'yes', true)`);
    let savedVisa: typeof visaApplicationsTable.$inferSelect;
    if (existingVisa) {
      const visaUpdate: Partial<typeof visaApplicationsTable.$inferInsert> = {
        status: params.status,
        processedBy: liveStaff.id,
        updatedAt: now,
      };
      if (cleanVisaNumber !== undefined) visaUpdate.visaNumber = cleanVisaNumber;
      if (cleanExpiry !== undefined) visaUpdate.visaExpiry = cleanExpiry;
      if (cleanNotes !== undefined) visaUpdate.notes = cleanNotes;
      if (params.status !== "rejected") {
        visaUpdate.rejectionReason = null;
      } else if (cleanRejection !== undefined) {
        visaUpdate.rejectionReason = cleanRejection;
      }
      if (params.status === "submitted") visaUpdate.submittedAt = now;
      if (params.status === "approved" || params.status === "rejected") {
        visaUpdate.processedAt = now;
      }

      [savedVisa] = await db
        .update(visaApplicationsTable)
        .set(visaUpdate)
        .where(eq(visaApplicationsTable.id, existingVisa.id))
        .returning();
    } else {
      [savedVisa] = await db
        .insert(visaApplicationsTable)
        .values({
          id: randomUUID(),
          bookingId: booking.id,
          pilgrimName: fullName,
          passportNumber: booking.passportNumber ?? null,
          status: params.status,
          visaNumber: cleanVisaNumber ?? booking.visaNumber ?? null,
          visaExpiry: cleanExpiry ?? null,
          notes: cleanNotes ?? null,
          rejectionReason: params.status === "rejected" ? (cleanRejection ?? null) : null,
          submittedAt: params.status === "submitted" ? now : null,
          processedAt:
            params.status === "approved" || params.status === "rejected" ? now : null,
          processedBy: liveStaff.id,
          updatedAt: now,
        })
        .returning();
    }

    const effectiveVisaNumber = savedVisa.visaNumber ?? booking.visaNumber ?? null;
    const logNoteParts = [
      effectiveVisaNumber && params.status === "approved"
        ? `Visa #${effectiveVisaNumber}`
        : cleanVisaNumber
          ? `Visa #${cleanVisaNumber}`
          : null,
      cleanNotes || cleanRejection || null,
    ].filter(Boolean);

    const logEntry: DepartmentLogEntry = {
      id: randomUUID(),
      type: "visa",
      actorId: liveStaff.id,
      actorName,
      department: "visa",
      status: params.status,
      note: logNoteParts.length ? logNoteParts.join(" · ") : undefined,
      createdAt: now.toISOString(),
    };

    const nextCustomData = appendDepartmentLog(booking.customData, logEntry);
    const bookingUpdate: Partial<typeof bookingsTable.$inferInsert> = {
      customData: nextCustomData,
      updatedAt: now,
    };
    if (cleanVisaNumber !== undefined) {
      bookingUpdate.visaNumber = cleanVisaNumber;
    }
    if (params.status === "approved") {
      bookingUpdate.visaDeliveryMessage = [
        `Visa approved${effectiveVisaNumber ? ` (Visa No: ${effectiveVisaNumber})` : ""}`,
        cleanNotes ? `— ${cleanNotes}` : null,
      ]
        .filter(Boolean)
        .join(" ");
    }

    const [updatedBooking] = await db
      .update(bookingsTable)
      .set(bookingUpdate)
      .where(eq(bookingsTable.id, booking.id))
      .returning();

    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: liveStaff.id,
      eventType: "visa_status_changed",
      packageId: booking.packageId,
      bookingId: booking.id,
      metadata: {
        source: "channel",
        actorName,
        actorRole: liveStaff.role,
        newStatus: params.status,
        visaId: savedVisa.id,
        visaNumber: effectiveVisaNumber,
        notes: cleanNotes ?? cleanRejection ?? null,
      },
    });

    const notificationRows: Array<typeof notificationsTable.$inferInsert> = [];
    if (booking.userId) {
      const pilgrimCopy: Record<VisaWorkflowStatus, { title: string; message: string } | null> = {
        approved: {
          title: "Visa Approved ✓",
          message: `Your visa for booking ${ref} has been approved.${effectiveVisaNumber ? ` Visa No: ${effectiveVisaNumber}.` : ""}`,
        },
        rejected: {
          title: "Visa Update Required",
          message: `Your visa application for ${ref} was not approved.${cleanRejection ? ` Reason: ${cleanRejection}` : " Please contact our team."}`,
        },
        submitted: {
          title: "Visa Submitted",
          message: `Your visa application for ${ref} has been submitted for embassy processing.`,
        },
        pending: {
          title: "Visa Processing Queued",
          message: `Your visa application for ${ref} is queued with our Visa Department.`,
        },
        awaiting_payment: null,
      };
      const copy = pilgrimCopy[params.status];
      if (copy) {
        notificationRows.push({
          id: randomUUID(),
          userId: booking.userId,
          title: copy.title,
          message: copy.message,
          type: "document",
          link: "/dashboard",
        });
      }
    }

    if (booking.registeredByStaffId && booking.registeredByStaffId !== liveStaff.id) {
      notificationRows.push({
        id: randomUUID(),
        userId: booking.registeredByStaffId,
        title: `Visa ${params.status.replace(/_/g, " ")} (${ref})`,
        message: `${actorName} updated visa status for ${fullName} (${ref}) to ${params.status}.${effectiveVisaNumber ? ` Visa #${effectiveVisaNumber}.` : ""}`,
        type: "booking",
        link: "/admin/visa-management",
      });
    }

    if (notificationRows.length > 0) {
      await db.insert(notificationsTable).values(notificationRows);
    }

    const tracked = booking.aiSessionId && params.notifyPilgrim !== false && existingVisa?.status !== savedVisa.status
      && await notifyJourney(db, booking.id);
    if (
      !tracked && existingVisa?.status !== savedVisa.status &&
      params.status === "approved" &&
      params.notifyPilgrim !== false &&
      booking.aiSessionId &&
      (await hasTable("ai_registration_sessions")) &&
      (await hasTable("ai_registration_jobs"))
    ) {
      const session = await db.query.aiRegistrationSessionsTable.findFirst({
        where: eq(aiRegistrationSessionsTable.id, booking.aiSessionId),
      });
      if (session) {
        const binding = (await hasTable("ai_channel_links"))
          ? await lookupBinding(db, session.channel, session.channelUserId)
          : null;
        const sessionData = readCustomData(session.collectedData);
        const sessionActorRole =
          sessionData.actorRole === "staff" ||
          sessionData.actorRole === "agent" ||
          sessionData.actorRole === "user"
            ? sessionData.actorRole
            : null;
        const sessionActorProfileId =
          typeof sessionData.actorProfileId === "string" && sessionData.actorProfileId.trim()
            ? sessionData.actorProfileId.trim()
            : null;
        const liveRole = binding?.role ?? "user";

        let canDeliver =
          (!sessionActorRole || sessionActorRole === liveRole) &&
          (!sessionActorProfileId || sessionActorProfileId === binding?.profileId);

        if (canDeliver) {
          if (!binding) {
            if (booking.agentId) {
              canDeliver = false;
            } else if (booking.userId) {
              const owner = await db.query.profilesTable.findFirst({
                where: eq(profilesTable.id, booking.userId),
                columns: { accountStatus: true, role: true },
              });
              canDeliver = Boolean(owner && owner.accountStatus === "active" && owner.role === "user");
            }
          } else {
            const recipientProfile = await db.query.profilesTable.findFirst({
              where: eq(profilesTable.id, binding.profileId),
            });
            if (!recipientProfile || recipientProfile.accountStatus !== "active") {
              canDeliver = false;
            } else if (liveRole === "staff") {
              canDeliver =
                recipientProfile.id === booking.registeredByStaffId &&
                (await hasStaffGrant(recipientProfile, "register_pilgrim", "ai_registrations"));
            } else if (liveRole === "agent") {
              if (recipientProfile.role !== "agent" || !booking.agentId) {
                canDeliver = false;
              } else {
                const activeAgent = await db.query.agentsTable.findFirst({
                  where: and(
                    eq(agentsTable.id, booking.agentId),
                    eq(agentsTable.userId, recipientProfile.id),
                    eq(agentsTable.status, "active"),
                  ),
                  columns: { id: true },
                });
                canDeliver = Boolean(activeAgent);
              }
            } else if (liveRole === "user") {
              if (recipientProfile.role !== "user") {
                canDeliver = false;
              } else if (booking.userId && booking.userId !== recipientProfile.id) {
                const owner = await db.query.profilesTable.findFirst({
                  where: eq(profilesTable.id, booking.userId),
                  columns: { clerkUserId: true },
                });
                canDeliver = Boolean(owner?.clerkUserId?.startsWith("walkin-"));
              }
            } else {
              canDeliver = false;
            }
          }
        }

        if (canDeliver) {
          const isVerifiedStaff = Boolean(binding && liveRole === "staff");
          const isVerifiedAgent = Boolean(binding && liveRole === "agent");
          const alertLines = isVerifiedStaff
            ? [
                `✅ Visa Approved · ${ref}`,
                ``,
                `Pilgrim: ${fullName}`,
                `Visa No: ${effectiveVisaNumber || "Issued"}`,
                ...(savedVisa.visaExpiry ? [`Visa Expiry: ${savedVisa.visaExpiry}`] : []),
                ...(cleanNotes ? [`Note: ${cleanNotes}`] : []),
                ``,
                `Staff Update: Visa approved by ${actorName}. Open /booking ${ref} to continue coordination.`,
              ]
            : [
                `✅ Visa Approved · ${ref}`,
                ``,
                `Pilgrim: ${fullName}`,
                `Visa No: ${effectiveVisaNumber || "Issued"}`,
                ...(savedVisa.visaExpiry ? [`Visa Expiry: ${savedVisa.visaExpiry}`] : []),
                ``,
                isVerifiedAgent
                  ? `Your client's Saudi visa has been approved by Raudah Travels & Tours (FlyRaudah). Travel documents and departure updates will follow shortly.`
                  : `Your Saudi visa has been approved by Raudah Travels & Tours (FlyRaudah). Our team will share your travel documents and departure updates shortly!`,
              ];
          const bindingSig = binding ? `${binding.id}:${binding.profileId}:${binding.role}` : "";
          await enqueueReply(
            session.channel,
            session.channelUserId,
            {
              text: alertLines.join("\n"),
              suppressButtonMenu: true,
              packageEvent: { id: booking.id, binding: bindingSig },
            },
            `visa-approved:${booking.id}:${logEntry.id}`,
            session.id,
          );
        }
      }
    }

    const [card] = await hydrateHubCards([updatedBooking]);
    return card;
  });
}

/**
 * Update a pilgrim's passport processing status from WhatsApp/Telegram, syncing
 * `bookings`, `documents` (`type = 'passport'`), `user_activity`, and `notifications`.
 */
export async function updatePassportFromChannel(params: {
  bookingId: string;
  staffProfileId: string;
  staffRole: string;
  staffName: string;
  passportStatus: PassportWorkflowStatus;
  notes?: string;
  passportNumber?: string;
  passportExpiry?: string;
}): Promise<StaffBookingHubCard> {
  if (!VALID_PASSPORT_STATUSES.has(params.passportStatus)) {
    throw new DepartmentActionError(
      "Invalid passport status. Use pending, received, verified, submitted_embassy, issue_flagged, or returned.",
      400,
    );
  }
  const cleanExpiry = validateIsoDate(params.passportExpiry, "Passport expiry date");
  const cleanPassportNumber =
    params.passportNumber !== undefined
      ? params.passportNumber.trim().toUpperCase() || null
      : undefined;
  const cleanNotes =
    params.notes !== undefined ? params.notes.trim().slice(0, 600) || null : undefined;

  return registrationTransaction(async () => {
    const booking = await lockBookingForUpdate(params.bookingId);
    const liveStaff = await verifyLiveStaffPermission(
      params.staffProfileId,
      ["passports", "bookings"],
      "Passport or Bookings department permission is required to update passport status.",
    );

    const actorName = params.staffName.trim() || liveStaff.fullName || "Staff";
    const fullName = resolveFullName(booking);
    const ref = booking.reference || booking.id;
    const now = new Date();

    const logEntry: DepartmentLogEntry = {
      id: randomUUID(),
      type: "passport",
      actorId: liveStaff.id,
      actorName,
      department: "passport",
      status: params.passportStatus,
      note: cleanNotes ?? undefined,
      createdAt: now.toISOString(),
    };

    const nextCustomData = appendDepartmentLog(booking.customData, logEntry);
    const bookingUpdate: Partial<typeof bookingsTable.$inferInsert> = {
      passportStatus: params.passportStatus,
      passportStatusUpdatedAt: now,
      passportStatusUpdatedBy: liveStaff.id,
      customData: nextCustomData,
      updatedAt: now,
    };
    if (cleanNotes !== undefined) {
      bookingUpdate.passportStatusNotes = cleanNotes;
    } else if (
      booking.passportStatus === "issue_flagged" &&
      (params.passportStatus === "verified" || params.passportStatus === "returned")
    ) {
      bookingUpdate.passportStatusNotes = null;
    }
    if (cleanPassportNumber !== undefined) {
      bookingUpdate.passportNumber = cleanPassportNumber;
    }
    if (cleanExpiry !== undefined) {
      bookingUpdate.passportExpiry = cleanExpiry;
    }

    const [updatedBooking] = await db
      .update(bookingsTable)
      .set(bookingUpdate)
      .where(eq(bookingsTable.id, booking.id))
      .returning();

    // Sync any uploaded passport documents for this booking
    const syncedDocStatus: "approved" | "rejected" | "pending" =
      params.passportStatus === "verified" || params.passportStatus === "returned"
        ? "approved"
        : params.passportStatus === "issue_flagged"
          ? "rejected"
          : "pending";

    await db
      .update(documentsTable)
      .set({ status: syncedDocStatus })
      .where(
        and(
          eq(documentsTable.bookingId, booking.id),
          eq(documentsTable.type, "passport"),
        ),
      );

    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: liveStaff.id,
      eventType: "passport_status_changed",
      packageId: booking.packageId,
      bookingId: booking.id,
      metadata: {
        source: "channel",
        actorName,
        actorRole: liveStaff.role,
        passportStatus: params.passportStatus,
        notes: cleanNotes ?? null,
        passportNumber: cleanPassportNumber ?? booking.passportNumber ?? null,
      },
    });

    const statusLabel = PASSPORT_STATUS_LABELS[params.passportStatus];
    const notificationRows: Array<typeof notificationsTable.$inferInsert> = [];
    if (booking.userId) {
      notificationRows.push({
        id: randomUUID(),
        userId: booking.userId,
        title: `Passport Status: ${statusLabel}`,
        message: `Your passport for booking ${ref} is now marked as ${statusLabel}.${cleanNotes ? ` Note: ${cleanNotes}` : ""}`,
        type: "document",
        link: "/dashboard",
      });
    }
    if (booking.registeredByStaffId && booking.registeredByStaffId !== liveStaff.id) {
      notificationRows.push({
        id: randomUUID(),
        userId: booking.registeredByStaffId,
        title: `Passport ${statusLabel} (${ref})`,
        message: `${actorName} updated passport status for ${fullName} (${ref}) to ${statusLabel}.${cleanNotes ? ` Note: ${cleanNotes}` : ""}`,
        type: "document",
        link: "/admin/passports",
      });
    }
    if (notificationRows.length > 0) {
      await db.insert(notificationsTable).values(notificationRows);
    }

    const [card] = await hydrateHubCards([updatedBooking]);
    return card;
  });
}

/**
 * Hand off a booking to another FlyRaudah department, notifying active staff in
 * that department via portal notifications AND proactive WhatsApp/Telegram alerts.
 */
export async function handoffBookingToDepartment(params: {
  bookingId: string;
  staffProfileId: string;
  staffRole: string;
  staffName: string;
  targetDepartment: StaffDepartment;
  note?: string;
}): Promise<{
  card: StaffBookingHubCard;
  notifiedStaffCount: number;
  notifiedChannels: number;
}> {
  if (!VALID_DEPARTMENTS.has(params.targetDepartment)) {
    throw new DepartmentActionError(
      "Invalid department. Use registration, passport, visa, finance, or operations.",
      400,
    );
  }
  const cleanNote = params.note?.trim().slice(0, 600) || undefined;

  return registrationTransaction(async () => {
    const booking = await lockBookingForUpdate(params.bookingId);
    const liveStaff = await verifyLiveStaffPermission(params.staffProfileId);

    const actorName = params.staffName.trim() || liveStaff.fullName || "Staff";
    const fullName = resolveFullName(booking);
    const ref = booking.reference || booking.id;
    const deptLabel = DEPARTMENT_LABELS[params.targetDepartment];
    const now = new Date();

    const logEntry: DepartmentLogEntry = {
      id: randomUUID(),
      type: "handoff",
      actorId: liveStaff.id,
      actorName,
      targetDepartment: params.targetDepartment,
      note: cleanNote,
      createdAt: now.toISOString(),
    };

    const nextCustomData = appendDepartmentLog(booking.customData, logEntry, {
      activeDepartment: params.targetDepartment,
    });

    const [updatedBooking] = await db
      .update(bookingsTable)
      .set({
        customData: nextCustomData,
        updatedAt: now,
      })
      .where(eq(bookingsTable.id, booking.id))
      .returning();

    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: liveStaff.id,
      eventType: "booking_department_handoff",
      packageId: booking.packageId,
      bookingId: booking.id,
      metadata: {
        source: "channel",
        actorName,
        actorRole: liveStaff.role,
        targetDepartment: params.targetDepartment,
        note: cleanNote ?? null,
      },
    });

    // Resolve all active staff/admins in targetDepartment (excluding sender)
    const targetPerms = DEPARTMENT_PERMISSIONS[params.targetDepartment];
    const adminRecipients = await db
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.accountStatus, "active"),
          inArray(profilesTable.role, ["super_admin", "admin"]),
          ne(profilesTable.id, liveStaff.id),
        ),
      );
    const staffPermRecipients = await db
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .innerJoin(
        staffPermissionsTable,
        eq(staffPermissionsTable.userId, profilesTable.id),
      )
      .where(
        and(
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "staff"),
          inArray(staffPermissionsTable.permission, targetPerms),
          ne(profilesTable.id, liveStaff.id),
        ),
      );

    const recipientIds = [
      ...new Set([
        ...adminRecipients.map((r) => r.id),
        ...staffPermRecipients.map((r) => r.id),
      ]),
    ];

    if (recipientIds.length > 0) {
      await db.insert(notificationsTable).values(
        recipientIds.map((userId) => ({
          id: randomUUID(),
          userId,
          title: `Booking Handoff → ${deptLabel} (${ref})`,
          message: `${actorName} handed off ${fullName} (${ref}) to ${deptLabel}.${cleanNote ? ` Note: ${cleanNote}` : ""}`,
          type: "booking" as const,
          link: DEPARTMENT_ADMIN_LINKS[params.targetDepartment],
        })),
      );
    }

    let notifiedChannels = 0;
    if (
      recipientIds.length > 0 &&
      (await hasTable("ai_channel_links")) &&
      (await hasTable("ai_registration_jobs"))
    ) {
      const links = await db
        .select({
          channel: aiChannelLinksTable.channel,
          channelUserId: aiChannelLinksTable.channelUserId,
        })
        .from(aiChannelLinksTable)
        .where(inArray(aiChannelLinksTable.profileId, recipientIds));

      const seenTargets = new Set<string>();
      for (const link of links) {
        const targetKey = `${link.channel}:${link.channelUserId}`;
        if (seenTargets.has(targetKey)) continue;
        seenTargets.add(targetKey);

        const baseLines = [
          `📨 Department Handoff → ${deptLabel}`,
          `Booking: ${ref} · ${fullName}`,
          `From: ${actorName}`,
          ...(cleanNote ? [`Note: ${cleanNote}`] : []),
        ];

        const reply =
          link.channel === "telegram"
            ? {
                text: [...baseLines, ``, `Tap below to open the Booking Hub:`].join("\n"),
                buttons: [{ id: `bk_open:${booking.id}`, label: `📋 Open ${ref}` }],
              }
            : {
                text: [
                  ...baseLines,
                  ``,
                  `Reply /booking ${ref} to open the Booking Hub and take action.`,
                ].join("\n"),
                suppressButtonMenu: true,
              };

        await enqueueReply(
          link.channel,
          link.channelUserId,
          reply,
          `handoff:${booking.id}:${logEntry.id}:${link.channel}:${link.channelUserId}`,
        );
        notifiedChannels++;
      }
    }

    const [card] = await hydrateHubCards([updatedBooking]);
    return {
      card,
      notifiedStaffCount: recipientIds.length,
      notifiedChannels,
    };
  });
}

/**
 * Append a timestamped internal department note to `bookings.customData.departmentLogs`
 * and `bookings.observation`, writing an audit record in `user_activity`.
 */
export async function addDepartmentNoteFromChannel(params: {
  bookingId: string;
  staffProfileId: string;
  staffRole: string;
  staffName: string;
  note: string;
}): Promise<StaffBookingHubCard> {
  const cleanNote = params.note.trim().slice(0, 600);
  if (!cleanNote) {
    throw new DepartmentActionError("Please enter a note before saving.", 400);
  }

  return registrationTransaction(async () => {
    const booking = await lockBookingForUpdate(params.bookingId);
    const liveStaff = await verifyLiveStaffPermission(params.staffProfileId);

    const actorName = params.staffName.trim() || liveStaff.fullName || "Staff";
    const now = new Date();
    const dateStamp = now.toISOString().slice(0, 10);

    const logEntry: DepartmentLogEntry = {
      id: randomUUID(),
      type: "note",
      actorId: liveStaff.id,
      actorName,
      note: cleanNote,
      createdAt: now.toISOString(),
    };

    const nextCustomData = appendDepartmentLog(booking.customData, logEntry);
    const observationLine = `[${dateStamp} · ${actorName}] ${cleanNote}`;
    const existingObservation = booking.observation?.trim();
    const nextObservation = existingObservation
      ? `${existingObservation}\n${observationLine}`
      : observationLine;

    const [updatedBooking] = await db
      .update(bookingsTable)
      .set({
        customData: nextCustomData,
        observation: nextObservation,
        updatedAt: now,
      })
      .where(eq(bookingsTable.id, booking.id))
      .returning();

    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: liveStaff.id,
      eventType: "booking_department_note_added",
      packageId: booking.packageId,
      bookingId: booking.id,
      metadata: {
        source: "channel",
        actorName,
        actorRole: liveStaff.role,
        note: cleanNote,
      },
    });

    const [card] = await hydrateHubCards([updatedBooking]);
    return card;
  });
}
