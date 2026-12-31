import { packageFlightScope } from "../services/registration/departure";
import { enrolled, accountPhone } from "../lib/accountPhone";
import { notifyJourney } from "../services/registration/journeyProgress";
import { canRestoreSeats, departureAvailable, unavailableDeparture } from "../services/registration/departure";
import { childFareNgn } from "../services/registration/pricing";
import { normalizePassport } from "../services/registration/normalizers";
import { passportValidity } from "../services/registration/passportValidity";
import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";
import { Router } from "express";
import { db } from "@workspace/db";
import {
  bookingsTable,
  packagesTable,
  packageDatesTable,
  paymentsTable,
  profilesTable,
  visaApplicationsTable,
  userActivityTable,
  siteSettingsTable,
  commissionsTable,
  commissionRecordsTable,
  walletApprovalsTable,
} from "@workspace/db";
import { createNotification } from "../utils/notify.js";
import { getAuth } from "@clerk/express";
import { eq, and, ne, sql, desc, or, inArray, isNull } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { confirmPaidGroup, confirmTravellerRecords, packageDependants } from "../services/payments/packageConfirmation";
import { retireExpiredPackageCheckouts } from "../services/payments/packagePaystack";
import { buildSummaryFromRecords } from "../services/payments/packageSummary";
import { canAttachTravelDocument, ownsPrivateDocument } from "../lib/privateDocuments";
import {
  normalizeSpecialRequestAddons,
  parseBookingSpecialRequestSnapshots,
  resolveSelectedSpecialRequests,
  SPECIAL_REQUEST_ADDONS_SETTING_KEY,
  specialRequestAddonIdsSchema,
} from "../services/specialRequests";
import { resolveBookingRoom } from "../services/roomUpgradePricing";

const router = Router();

class PackageBookingError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

const VALID_BOOKING_STATUSES = ["pending", "confirmed", "cancelled", "completed"] as const;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function hasTable(tableName: string, tx: Tx): Promise<boolean> {
  const res = await tx.execute(
    sql`SELECT to_regclass(${`public.${tableName}`}) IS NOT NULL AS ok`,
  );
  const rows =
    ((res as unknown as { rows?: { ok: boolean }[] })?.rows) ??
    (Array.isArray(res) ? (res as unknown as { ok: boolean }[]) : []);
  return Boolean(rows[0]?.ok);
}

const optionalDateField = z.preprocess(
  (value) =>
    value === null || (typeof value === "string" && value.trim() === "")
      ? undefined
      : typeof value === "string"
        ? value.trim()
        : value,
  z.string().date().optional(),
);
const requiredDateField = z.preprocess(
  (value) => (typeof value === "string" ? value.trim() : value),
  z.string().date(),
);

const pilgrimFields = [
  "fullName", "civility", "firstName", "lastName", "passportNumber", "passportIssueDate",
  "passportExpiry", "passportIssuingAuthority", "passportCopyUrl", "profilePhotoUrl",
  "dateOfBirth", "gender", "nationality", "placeOfBirth", "ethnicGroup", "maritalStatus",
  "levelOfStudy", "occupation", "observation", "partner", "underCover", "visaNumber",
  "phone", "email", "country", "city", "address", "roomPreference", "departureCity",
  "specialRequests", "emergencyContactName", "emergencyContactPhone", "emergencyContactRelationship",
] as const;
const uploadedDocument = z.string().trim().max(2048).refine((value) => !/^data:/i.test(value)).optional();
const pilgrimSchema = z.object(Object.fromEntries(pilgrimFields.map((field) => [
  field, z.string().trim().max(2048).optional(),
])) as Record<(typeof pilgrimFields)[number], z.ZodOptional<z.ZodString>>).extend({
  passportCopyUrl: uploadedDocument,
  profilePhotoUrl: uploadedDocument,
  dateOfBirth: optionalDateField,
  passportIssueDate: optionalDateField,
  passportExpiry: optionalDateField,
});
const childSchema = pilgrimSchema.extend({
  firstName: z.string().trim().min(1).max(200),
  lastName: z.string().trim().min(1).max(200),
  dateOfBirth: requiredDateField,
});
const packageCheckout = pilgrimSchema.extend({
  packageId: z.string().min(1).max(128),
  packageDateId: z.string().min(1).max(128).optional(),
  pilgrimCount: z.number().int().min(1).max(10).default(1),
  pilgrimDetails: z.string().max(60000).optional(),
  notes: z.string().max(4000).optional(),
  checkoutId: z.string().uuid().optional(),
  expectedTotal: z.number().finite().nonnegative().optional(),
  specialRequestAddonIds: specialRequestAddonIdsSchema,
  children: z.array(childSchema).max(10).default([]),
});

function bookingPricing(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function moneyKobo(value: unknown) {
  const amount = Number(value);
  if (value == null || !String(value).trim() || !Number.isFinite(amount) || amount < 0)
    throw new PackageBookingError("Package pricing is unavailable. Please contact staff.");
  return Math.round(amount * 100);
}

const getProfileByClerkId = activeBookingProfile;

function toBookingResponse(b: typeof bookingsTable.$inferSelect, pkg?: any, user?: any, assignedFlight?: any) {
  const flightReviewRequired = !!pkg?.flightRequired && (!assignedFlight?.airline?.trim() ||
    (assignedFlight.packageId != null && assignedFlight.packageId !== pkg.id) ||
    assignedFlight.outbound !== pkg.departureDate || assignedFlight.returnDate !== pkg.returnDate);
  // Keep the assignment ID for staff, but never replace package dates with an unrelated flight.
  const packageDate = flightReviewRequired ? null : assignedFlight;
  const cd = (b.customData && typeof b.customData === "object" ? b.customData : null) as Record<string, unknown> | null;
  const registrationNumber = typeof cd?.registrationNumber === "number" ? cd.registrationNumber : null;
  const registrationOrdinal = typeof cd?.registrationOrdinal === "string" ? cd.registrationOrdinal : null;
  const rawChildrenExtra = Number(cd?.childrenExtra ?? 0);
  const childrenExtra = Number.isFinite(rawChildrenExtra) ? rawChildrenExtra : 0;
  const pkgSummary = pkg
    ? buildSummaryFromRecords({
        packageId: b.packageId,
        pkg,
        packageDate:
          packageDate?.outbound || packageDate?.returnDate
            ? { outbound: packageDate.outbound, returnDate: packageDate.returnDate }
            : null,
        roomPreference: b.roomPreference,
        specialRequestAddons: b.specialRequestAddons,
      })
    : null;
  return {
    id: b.id,
    reference: b.reference,
    registrationNumber,
    registrationOrdinal,
    flightReviewRequired,
    repeatRegistration: Boolean(cd?.repeatRegistration || (registrationNumber && registrationNumber >= 2)),
    userId: b.userId,
    packageId: b.packageId,
    packageDateId: b.packageDateId,
    agentId: b.agentId,
    status: b.status,
    totalPrice: Number(b.totalPrice),
    amountPaid: Number(b.amountPaid),
    pilgrimCount: b.pilgrimCount,
    fullName: b.fullName,
    passportNumber: b.passportNumber,
    passportExpiry: b.passportExpiry,
    dateOfBirth: b.dateOfBirth,
    gender: b.gender,
    nationality: b.nationality,
    phone: b.phone,
    address: b.address,
    departureCity: b.departureCity,
    roomPreference: b.roomPreference,
    roomType: pkgSummary ? pkgSummary.roomType : undefined,
    specialRequests: b.specialRequests,
    specialRequestAddons: parseBookingSpecialRequestSnapshots(b.specialRequestAddons),
    specialRequestTotal: Number(b.specialRequestTotal || 0),
    emergencyContactName: b.emergencyContactName,
    emergencyContactPhone: b.emergencyContactPhone,
    emergencyContactRelationship: b.emergencyContactRelationship,
    meningitisVaccineDate: b.meningitisVaccineDate,
    pilgrimDetails: b.pilgrimDetails,
    notes: b.notes,
    visaDeliveryMessage: b.visaDeliveryMessage,
    ticketDocumentUrl: b.ticketDocumentUrl,
    roomSurcharge: Number(b.roomSurcharge || 0),
    childrenExtra,
    pilgrimType: b.pilgrimType,
    parentBookingId: b.parentBookingId,
    batchId: b.batchId,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    package: pkg ? {
      id: pkg.id,
      name: pkg.name,
      type: pkg.type,
      category: pkg.category,
      price: Number(pkg.price),
      imageUrl: pkg.imageUrl,
      departureDate: pkgSummary?.departureDate ?? pkg.departureDate,
      returnDate: pkgSummary?.returnDate ?? pkg.returnDate,
      durationDays: pkgSummary?.durationDays ?? pkg.durationDays,
      inclusions: pkg.inclusions ?? [], flightRequired: pkg.flightRequired,
      compactInclusions: pkgSummary?.compactInclusions ?? null,
    } : null,
    packageDate: packageDate ? {
      id: packageDate.id,
      outbound: packageDate.outbound,
      outboundRoute: packageDate.outboundRoute,
      returnDate: packageDate.returnDate,
      returnRoute: packageDate.returnRoute,
      airline: packageDate.airline, flightNumber: packageDate.flightNumber,
      islamicDate: packageDate.islamicDate,
      islamicReturnDate: packageDate.islamicReturnDate,
    } : null,
    user: user ? {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      avatarUrl: user.avatarUrl,
    } : null,
  };
}

router.get("/bookings", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const { status, packageId, archived, limit, offset } = req.query as Record<string, string>;
  const conditions: any[] = [];

  if (status !== undefined && status !== "") {
    if (!(VALID_BOOKING_STATUSES as readonly string[]).includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_BOOKING_STATUSES.join(", ")}` });
    }
    conditions.push(eq(bookingsTable.status, status as (typeof VALID_BOOKING_STATUSES)[number]));
  }

  const parsedLimit = Number.parseInt(limit ?? "", 10);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 500)
    : 20;
  const parsedOffset = Number.parseInt(offset ?? "", 10);
  const safeOffset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  const isAdmin = (await hasStaffGrant(profile, "bookings"));
  if (!isAdmin) conditions.push(eq(bookingsTable.userId, profile.id));
  if (packageId) conditions.push(eq(bookingsTable.packageId, packageId));
  
  if (archived === "true") {
    conditions.push(eq(bookingsTable.isArchived, true));
  } else {
    conditions.push(eq(bookingsTable.isArchived, false));
  }

  const bookings = await db.select()
    .from(bookingsTable)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(bookingsTable.createdAt))
    .limit(safeLimit)
    .offset(safeOffset);

  const total = await db.select({ count: sql<number>`count(*)` }).from(bookingsTable)
    .where(conditions.length ? and(...conditions) : undefined);

  const packageIds = [...new Set(bookings.map(b => b.packageId).filter(Boolean))];
  const userIds = [...new Set(bookings.map(b => b.userId).filter(Boolean))];
  const packageDateIds = [...new Set(bookings.map(b => b.packageDateId).filter(Boolean))];

  const [packages, users, packageDates] = await Promise.all([
    packageIds.length ? db.select().from(packagesTable).where(sql`id = ANY(ARRAY[${sql.join(packageIds.map(id => sql`${id}`), sql`, `)}]::text[])`) : [],
    userIds.length ? db.select().from(profilesTable).where(sql`id = ANY(ARRAY[${sql.join(userIds.map(id => sql`${id}`), sql`, `)}]::text[])`) : [],
    packageDateIds.length ? db.select().from(packageDatesTable).where(sql`id = ANY(ARRAY[${sql.join(packageDateIds.map(id => sql`${id}`), sql`, `)}]::text[])`) : [],
  ]);

  const pkgMap = Object.fromEntries(packages.map(p => [p.id, p]));
  const userMap = Object.fromEntries(users.map(u => [u.id, u]));
  const dateMap = Object.fromEntries(packageDates.map(d => [d.id, d]));

  // Status counts (independent of pagination — always reflect full non-archived dataset for admin)
  let statusCounts: Record<string, number> | undefined;
  if (isAdmin) {
    const archiveCondition = archived === "true" ? eq(bookingsTable.isArchived, true) : eq(bookingsTable.isArchived, false);
    const [pendingC, confirmedC, cancelledC, completedC] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(bookingsTable).where(and(archiveCondition, eq(bookingsTable.status, "pending"))),
      db.select({ count: sql<number>`count(*)::int` }).from(bookingsTable).where(and(archiveCondition, eq(bookingsTable.status, "confirmed"))),
      db.select({ count: sql<number>`count(*)::int` }).from(bookingsTable).where(and(archiveCondition, eq(bookingsTable.status, "cancelled"))),
      db.select({ count: sql<number>`count(*)::int` }).from(bookingsTable).where(and(archiveCondition, eq(bookingsTable.status, "completed"))),
    ]);
    statusCounts = {
      pending: pendingC[0]?.count ?? 0,
      confirmed: confirmedC[0]?.count ?? 0,
      cancelled: cancelledC[0]?.count ?? 0,
      completed: completedC[0]?.count ?? 0,
    };
  }

  return res.json({
    bookings: bookings.map(b => toBookingResponse(
      b,
      b.packageId ? pkgMap[b.packageId] : undefined,
      b.userId ? userMap[b.userId] : undefined,
      b.packageDateId ? dateMap[b.packageDateId] : undefined
    )),
    total: Number(total[0].count),
    ...(statusCounts ? { statusCounts } : {}),
  });
});

router.post("/bookings", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (profile?.accountStatus !== "active")
    return res.status(403).json({ error: "Account access is unavailable" });

  if (enrolled(profile) && !accountPhone(profile.phone)) {
    return res.status(400).json({ error: "Add your phone number to complete your profile before booking." });
  }
  const parsed = packageCheckout.safeParse(req.body);
  if (!parsed.success) {
    const uploadIssue = parsed.error.issues.find(({ path }) =>
      path.at(-1) === "passportCopyUrl" || path.at(-1) === "profilePhotoUrl");
    if (uploadIssue) {
      const field = uploadIssue.path.at(-1) === "passportCopyUrl" ? "passport copy" : "profile photo";
      return res.status(400).json({ error: `Upload the ${field} again using the file upload field.` });
    }
    return res.status(400).json({ error: "Review the package and traveller details." });
  }
  const { packageId, packageDateId, pilgrimCount, pilgrimDetails, notes, children, checkoutId, expectedTotal, specialRequestAddonIds, ...person } = parsed.data;
  const normalizedAddonIds = specialRequestAddonIds ? [...new Set(specialRequestAddonIds)].sort() : [];
  const passports = [person, ...children].map(p => normalizePassport(p.passportNumber)).filter(Boolean);
  if (new Set(passports).size !== passports.length)
    return res.status(400).json({ error: "Each traveller needs a different passport. Check the passport numbers before continuing." });
  const files = await Promise.all([person, ...children].flatMap((traveller) => [
    ownsPrivateDocument(traveller.passportCopyUrl, "passports", profile.id),
    ownsPrivateDocument(traveller.profilePhotoUrl, "photos", profile.id),
  ]));
  if (files.some((valid) => !valid))
    return res.status(400).json({ error: "Upload traveller documents using your own private file upload." });
  const checkoutKey = checkoutId
    ? createHash("sha256").update(JSON.stringify([profile.id, packageId, checkoutId])).digest("hex")
    : undefined;
  const checkoutFingerprint = createHash("sha256")
    .update(JSON.stringify({ packageId, packageDateId, pilgrimCount, person, children, expectedTotal, specialRequestAddonIds: normalizedAddonIds }))
    .digest("hex");
  try {
    const result = await db.transaction(async (tx) => {
      // Customer, agent and staff bookings serialize on the same package row.
      const [pkg] = await tx.select().from(packagesTable).where(eq(packagesTable.id, packageId)).for("update");
      if (!pkg) throw new PackageBookingError("Package not found", 404);
      if (checkoutKey) {
        const existing = await tx.query.bookingsTable.findFirst({ where: eq(bookingsTable.checkoutKey, checkoutKey) });
        if (existing) {
          const saved = bookingPricing(existing.customData);
          if (
            existing.status === "cancelled" ||
            existing.isArchived ||
            saved.checkoutFingerprint !== checkoutFingerprint
          )
            throw new PackageBookingError("A checkout was already saved. Open My Bookings to review it before paying", 409);
          return existing;
        }
      }
      // Different tabs/devices generate different checkout IDs. The package lock
      // above serializes these reads with the entire family insert and seat count.
      // Never merge a changed family or disclose another account's booking.
      if (passports.length || (person.fullName && person.dateOfBirth)) {
        const active = await tx.select({
          passport: bookingsTable.passportNumber,
          customData: bookingsTable.customData,
        }).from(bookingsTable).where(and(
          eq(bookingsTable.userId, profile.id),
          eq(bookingsTable.packageId, packageId),
          packageDateId ? eq(bookingsTable.packageDateId, packageDateId) : isNull(bookingsTable.packageDateId),
          eq(bookingsTable.isArchived, false),
          inArray(bookingsTable.status, ["pending", "confirmed"]),
        ));
        if (active.some(row =>
          passports.includes(normalizePassport(row.passport)) ||
          bookingPricing(row.customData).checkoutFingerprint === checkoutFingerprint
        )) {
          throw new PackageBookingError("You already have a booking for this traveller on this departure. Open My Bookings to check the balance before paying.");
        }
      }
      if (pkg.status !== "active" || !pkg.isActive ||
          (pkg.countdownEnabled && pkg.countdownExpiry && new Date(pkg.countdownExpiry) <= new Date()))
        throw new PackageBookingError("Package registration is closed");

      const travelToday = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" }).format(new Date());
      let departure = pkg.departureDate;
      if (packageDateId) {
        if (!await departureAvailable(tx, packageId, pkg.type, packageDateId, pilgrimCount + children.length))
          throw new PackageBookingError(unavailableDeparture);
        const [flight] = await tx.select({ outbound: packageDatesTable.outbound })
          .from(packageDatesTable).where(eq(packageDatesTable.id, packageDateId));
        departure = flight.outbound;
      } else {
        if (pkg.flightRequired) throw new PackageBookingError("Choose a confirmed flight before booking.");
        // Match the public package catalogue, including shared Umrah flights
        // and sold-out schedules. A missing date must never bypass seat limits.
        const dates = packageDatesTable;
        const [scheduled] = await tx.select({ id: dates.id }).from(dates).where(and(
          eq(dates.status, "open"), sql`${dates.outbound} >= ${travelToday}`,
          sql`${dates.returnDate} >= ${dates.outbound}`,
          packageFlightScope(pkg),
        )).limit(1);
        if (scheduled) throw new PackageBookingError("Select a flight departure before booking.");
      }
      for (const [index, traveller] of [person, ...children].entries()) {
        const issue = passportValidity(traveller.passportExpiry, travelToday, departure);
        if (issue) throw new PackageBookingError(
          (index ? "Child " + index + ": " : "") + issue.message +
          (issue.blocked ? "" : " Please contact staff to review your passport before booking."), 400);
      }

      const seats = pilgrimCount + children.length;
      if (pkg.capacity > 0 && pkg.currentBookings + seats > pkg.capacity)
        throw new PackageBookingError("There is insufficient capacity for this group");

      const rows = await tx.query.siteSettingsTable.findMany({
        where: inArray(siteSettingsTable.key, ["child_infant_pricing", SPECIAL_REQUEST_ADDONS_SETTING_KEY]),
      });
      const rawSettings = new Map(rows.map((row) => [row.key, row.value]));
      const childInfantSetting = bookingPricing(rawSettings.get("child_infant_pricing"));
      const specialRequestCatalog = normalizeSpecialRequestAddons(rawSettings.get(SPECIAL_REQUEST_ADDONS_SETTING_KEY));
      const resolvedSpecialRequests = resolveSelectedSpecialRequests(specialRequestCatalog, specialRequestAddonIds, pkg.name);
      const specialRequestTotalKobo = resolvedSpecialRequests.perPilgrimTotalKobo * pilgrimCount;

      const assignedRoom = resolveBookingRoom(person.roomPreference, specialRequestAddonIds, resolvedSpecialRequests.addons, pkg.type);
      if (assignedRoom === null) throw new PackageBookingError("Please review the room and transport options before booking.");
      const overrides = bookingPricing(pkg.pricingOverrides);
      const today = new Date().toISOString().slice(0, 10);
      const childRecords = children.map(({ dateOfBirth, ...child }) => {
        const age = Number(today.slice(0, 4)) - Number(dateOfBirth.slice(0, 4)) -
          (today.slice(5) < dateOfBirth.slice(5) ? 1 : 0);
        if (age < 0 || age >= 12)
          throw new PackageBookingError("A child or infant date of birth is invalid", 400);
        const type = age < 2 ? "infant" as const : "child" as const;
        return {
          person: { ...child, dateOfBirth, fullName: child.firstName + " " + child.lastName },
          type,
          price: Math.round(childFareNgn(overrides, childInfantSetting, type) * 100),
        };
      });
      const childrenTotal = childRecords.reduce((total, child) => total + child.price, 0);
      const total = (moneyKobo(pkg.price) + resolvedSpecialRequests.perPilgrimTotalKobo) * pilgrimCount + childrenTotal;
      if (!Number.isSafeInteger(total) || total < 0 || (total === 0 && Number(pkg.price) !== 0))
        throw new PackageBookingError("Please contact staff to verify package pricing.");
      if (expectedTotal !== undefined && Math.round(expectedTotal * 100) !== total)
        throw new PackageBookingError("Package pricing changed. Refresh and review the total before paying");

      const reference = () => "RDH-" + randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
      const status = total === 0 ? "confirmed" : "pending";
      const common = { roomPreference: assignedRoom, userId: profile.id, packageId, packageDateId, status, amountPaid: "0" } as const;
      const [booking] = await tx.insert(bookingsTable).values({
        ...person, ...common, id: randomUUID(), reference: reference(), checkoutKey,
        capacityHoldExpiresAt: total > 0 ? new Date(Date.now() + 24 * 60 * 60 * 1000) : null,
        pilgrimCount, pilgrimDetails, notes, totalPrice: (total / 100).toFixed(2),
        roomSurcharge: "0",
        specialRequestAddons: resolvedSpecialRequests.addons,
        specialRequestTotal: (specialRequestTotalKobo / 100).toFixed(2),
        pilgrimType: "adult",
        customData: { childrenCount: children.length, childrenExtra: childrenTotal / 100, checkoutFingerprint },
      }).returning();
      const linked = childRecords.length ? await tx.insert(bookingsTable).values(childRecords.map((child) => ({
        ...child.person, ...common, id: randomUUID(), reference: reference(), parentBookingId: booking.id,
        pilgrimCount: 1, pilgrimType: child.type, totalPrice: "0", batchId: booking.id,
      }))).returning() : [];
      await tx.update(packagesTable).set({ currentBookings: sql`${packagesTable.currentBookings} + ${seats}` })
        .where(eq(packagesTable.id, packageId));
      if (total === 0) {
        // Fulfil a genuinely free reservation without fabricating a payment.
        await confirmTravellerRecords(tx, [booking, ...linked]);
        return (await tx.select().from(bookingsTable).where(eq(bookingsTable.id, booking.id)))[0];
      }
      await tx.insert(visaApplicationsTable).values([booking, ...linked].map((traveller) => ({
        id: randomUUID(), bookingId: traveller.id, pilgrimName: traveller.fullName,
        passportNumber: traveller.passportNumber, status: "awaiting_payment",
      })));
      return booking;
    });
    return res.status(201).json(toBookingResponse(result));
  } catch (error) {
    if (error instanceof PackageBookingError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});


router.get("/bookings/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const booking = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, req.params.id),
  });
  if (!booking) return res.status(404).json({ error: "Booking not found" });

  const isAdmin = (await hasStaffGrant(profile, "bookings"));
  if (!isAdmin && booking.userId !== profile.id) return res.status(403).json({ error: "Forbidden" });

  const [pkg, user, packageDate] = await Promise.all([
    booking.packageId ? db.query.packagesTable.findFirst({ where: eq(packagesTable.id, booking.packageId) }) : null,
    booking.userId ? db.query.profilesTable.findFirst({ where: eq(profilesTable.id, booking.userId) }) : null,
    booking.packageDateId ? db.query.packageDatesTable.findFirst({ where: eq(packageDatesTable.id, booking.packageDateId) }) : null,
  ]);

  return res.json(toBookingResponse(booking, pkg, user, packageDate));
});

router.put("/bookings/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (actorProfile?.accountStatus !== "active") return res.status(403).json({ error: "Account access is unavailable" });
  const isAdmin = (await hasStaffGrant(actorProfile, "bookings"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { status, notes, amountPaid, visaDeliveryMessage, ticketDocumentUrl, ...rest } = req.body;

  // SECURITY FIX #11: Validate status against the booking_status enum
  if (status !== undefined && !(VALID_BOOKING_STATUSES as readonly string[]).includes(status)) {
    return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_BOOKING_STATUSES.join(", ")}` });
  }

  const updateData: any = { updatedAt: new Date() };
  if (status !== undefined) updateData.status = status;
  if (notes !== undefined) updateData.notes = notes;
  // amountPaid is now derived from SUM(verified payments) — direct override removed
  // to maintain data integrity. Use the payment recording flow instead.
  if (visaDeliveryMessage !== undefined) updateData.visaDeliveryMessage = visaDeliveryMessage;
  if (ticketDocumentUrl !== undefined) {
    if (!await canAttachTravelDocument(ticketDocumentUrl, "tickets", actorProfile.id))
      return res.status(400).json({ error: "Upload the ticket using the document uploader." });
    updateData.ticketDocumentUrl = ticketDocumentUrl || null;
  }

  const booking = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(bookingsTable)
      .where(eq(bookingsTable.id, req.params.id)).for("update");
    if (!current) return;
    if (status && status !== current.status && current.isArchived)
      throw new PackageBookingError("Restore the booking before changing its status.", 409);
    if (status && status !== current.status && current.parentBookingId)
      throw new PackageBookingError("Manage the group status from the main booking");
    const linked = status && (status !== current.status || status === "confirmed" || status === "completed")
      ? await tx.select().from(bookingsTable)
        .where(and(packageDependants(current),
          eq(bookingsTable.isArchived, false))).for("update")
      : [];
    if (status === "confirmed" || status === "completed") {
      if (current.isArchived) throw new PackageBookingError("Restore the booking before changing its status.");
      const members = [current, ...linked];
      const totals = await tx.select({
        id: paymentsTable.bookingId, amount: sql<string>`SUM(${paymentsTable.amount})`,
      }).from(paymentsTable).where(and(
        inArray(paymentsTable.bookingId, members.map(({ id }) => id)),
        eq(paymentsTable.status, "verified"), eq(paymentsTable.isArchived, false),
      )).groupBy(paymentsTable.bookingId);
      const paid = new Map(totals.map(({ id, amount }) => [id, Number(amount)]));
      if (members.some(({ id, totalPrice }) => (paid.get(id) ?? 0) < Number(totalPrice)))
        throw new PackageBookingError("Verify the full payment for this booking before confirming or completing it.");
    }
    if (status && status !== current.status) {
      const memberIds = [current.id, ...linked.map((item) => item.id)];
      if (status === "cancelled") {
        if (!(await retireExpiredPackageCheckouts(tx, memberIds))) {
          throw new PackageBookingError(
            "This booking has an open or unresolved Paystack payment. Resolve it before cancelling.",
          );
        }
      }
      if (status === "cancelled" || current.status === "cancelled") {
        const [pkg] = await tx.select().from(packagesTable)
          .where(eq(packagesTable.id, current.packageId)).for("update");
        const seats = [current, ...linked]
          .filter((item) => (item.status === "cancelled") !== (status === "cancelled"))
          .reduce((sum, item) => sum + item.pilgrimCount, 0);
        if (current.status === "cancelled" &&
            !await canRestoreSeats(tx, [current, ...linked].filter(row => row.status === "cancelled" && !row.isArchived)))
          throw new PackageBookingError("Insufficient departure seats to restore this group.");
        const next = pkg.currentBookings + (status === "cancelled" ? -seats : seats);
        if (status !== "cancelled" && pkg.capacity > 0 && next > pkg.capacity)
          throw new PackageBookingError("There is insufficient capacity to restore this booking");
        await tx.update(packagesTable).set({ currentBookings: Math.max(0, next) })
          .where(eq(packagesTable.id, pkg.id));
      }
      if (status === "cancelled") {
        const cancelNow = new Date();
        await tx.delete(visaApplicationsTable).where(
          and(
            inArray(visaApplicationsTable.bookingId, memberIds),
            eq(visaApplicationsTable.status, "awaiting_payment"),
          ),
        );
        if (await hasTable("wallet_approvals", tx)) {
          await tx.update(walletApprovalsTable).set({ revokedAt: cancelNow }).where(
            and(
              inArray(walletApprovalsTable.bookingId, memberIds),
              isNull(walletApprovalsTable.spentAt),
              isNull(walletApprovalsTable.revokedAt),
            ),
          );
        }
        if (await hasTable("commissions", tx)) {
          await tx.update(commissionsTable).set({ status: "cancelled" }).where(
            and(
              inArray(commissionsTable.bookingId, memberIds),
              eq(commissionsTable.status, "pending"),
            ),
          );
        }
        if (await hasTable("commission_records", tx)) {
          await tx.update(commissionRecordsTable).set({
            status: "cancelled",
            cancelledReason: "Booking cancelled",
            updatedAt: cancelNow,
          }).where(
            and(
              inArray(commissionRecordsTable.bookingId, memberIds),
              eq(commissionRecordsTable.status, "unpaid"),
              sql`${commissionRecordsTable.amountPaid}::numeric = 0`,
              sql`${commissionRecordsTable.pendingVerificationAmount}::numeric = 0`,
            ),
          );
        }
      } else if (current.status === "cancelled") {
        const reopenNow = new Date();
        if (status === "pending") {
          // Refresh an expired 24h hold when reopening a cancelled booking so payment is allowed
          // and the hold worker does not immediately re-cancel it within 60 seconds.
          if (current.capacityHoldExpiresAt && current.capacityHoldExpiresAt.getTime() <= reopenNow.getTime()) {
            updateData.capacityHoldExpiresAt = new Date(reopenNow.getTime() + 24 * 60 * 60 * 1000);
          }
        }
        const existingCd =
          current.customData && typeof current.customData === "object" && !Array.isArray(current.customData)
            ? { ...(current.customData as Record<string, unknown>) }
            : null;
        if (existingCd) {
          delete existingCd.unpaidReminderSentAt;
          delete existingCd.autoCancelledAt;
          delete existingCd.cancelReason;
          updateData.customData = existingCd;
        }
        if (await hasTable("commissions", tx)) {
          await tx.update(commissionsTable).set({ status: "pending" }).where(
            and(
              inArray(commissionsTable.bookingId, memberIds),
              eq(commissionsTable.status, "cancelled"),
            ),
          );
        }
        if (await hasTable("commission_records", tx)) {
          await tx.update(commissionRecordsTable).set({
            status: "unpaid",
            cancelledReason: null,
            updatedAt: reopenNow,
          }).where(
            and(
              inArray(commissionRecordsTable.bookingId, memberIds),
              eq(commissionRecordsTable.bookingType, "online"),
              eq(commissionRecordsTable.status, "cancelled"),
              sql`${commissionRecordsTable.amountPaid}::numeric = 0`,
              sql`${commissionRecordsTable.pendingVerificationAmount}::numeric = 0`,
            ),
          );
        }
      }
      if (linked.length) await tx.update(bookingsTable).set({ status, updatedAt: new Date() })
        .where(inArray(bookingsTable.id, linked.map((item) => item.id)));
    }
    const [saved] = await tx.update(bookingsTable).set(updateData)
      .where(eq(bookingsTable.id, req.params.id)).returning();
    if (status === "confirmed") {
      const children = await tx.select().from(bookingsTable)
        .where(and(
          packageDependants(saved),
          eq(bookingsTable.status, "confirmed"),
          eq(bookingsTable.isArchived, false),
        )).for("update");
      await confirmTravellerRecords(tx, [saved, ...children]);
    }
    let ticketChanged = (saved.ticketDocumentUrl || null) !== (current.ticketDocumentUrl || null);
    if (ticketDocumentUrl !== undefined) {
      // Both desks lock the booking first. Advance the visa version so a stale
      // open edit cannot restore an earlier ticket after a replacement.
      const [application] = await tx.select({
        id: visaApplicationsTable.id, ticket: visaApplicationsTable.ticketDocumentUrl,
      }).from(visaApplicationsTable).where(eq(visaApplicationsTable.bookingId, saved.id))
        .orderBy(desc(visaApplicationsTable.updatedAt), desc(visaApplicationsTable.createdAt)).limit(1).for("update");
      if (application && (application.ticket || null) !== (saved.ticketDocumentUrl || null)) {
        await tx.update(visaApplicationsTable).set({
          ticketDocumentUrl: saved.ticketDocumentUrl,
          updatedAt: sql`greatest(clock_timestamp() at time zone 'UTC', ${visaApplicationsTable.updatedAt} + interval '1 millisecond')`,
        }).where(eq(visaApplicationsTable.id, application.id));
        ticketChanged = true;
      }
    }
    if (saved.aiSessionId && (saved.status !== current.status || ticketChanged)) {
      await notifyJourney(tx, saved.id, ticketChanged ? "ticket" : "status");
    }
    return saved;
  }).catch((error: unknown) => {
    if (error instanceof PackageBookingError) return error;
    throw error;
  });
  if (booking instanceof PackageBookingError)
    return res.status(booking.status).json({ error: booking.message });
  if (!booking) return res.status(404).json({ error: "Booking not found" });

  // Notify pilgrim when admin changes booking status
  if (updateData.status && booking.userId) {
    const statusMessages: Record<string, { title: string; msg: string }> = {
      confirmed:  { title: "Booking Confirmed ✓", msg: `Your booking (Ref: ${booking.reference ?? booking.id.slice(0, 8).toUpperCase()}) has been confirmed.` },
      cancelled:  { title: "Booking Cancelled",   msg: `Your booking (Ref: ${booking.reference ?? booking.id.slice(0, 8).toUpperCase()}) has been cancelled. Please contact support for assistance.` },
      completed:  { title: "Journey Completed",   msg: `Your pilgrimage booking has been marked as completed. Jazakallahu khairan!` },
    };
    const n = statusMessages[updateData.status];
    if (n) setImmediate(() => createNotification(booking.userId!, n.title, n.msg, "booking"));
  }

  // Log staff action when status changes
  if (updateData.status) {
    try {
      const { userId: clerkUserId } = getAuth(req);
      if (clerkUserId) {
        const actor = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
        if (actor) {
          await db.insert(userActivityTable).values({
            id: randomUUID(),
            userId: actor.id,
            eventType: `booking_${updateData.status}`,
            bookingId: booking.id,
            metadata: {
              actorName: actor.fullName,
              actorRole: actor.role,
              targetName: booking.fullName,
              targetPhone: booking.phone,
              reference: booking.reference,
              newStatus: updateData.status,
            },
          });
        }
      }
    } catch (_) { /* non-blocking */ }
  }

  return res.json(toBookingResponse(booking));
});

router.delete("/bookings/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (profile?.accountStatus !== "active")
    return res.status(403).json({ error: "Account access is unavailable" });

  try {
    await db.transaction(async (tx) => {
      const [booking] = await tx.select().from(bookingsTable)
        .where(eq(bookingsTable.id, req.params.id)).for("update");
      if (!booking) throw new PackageBookingError("Booking not found", 404);
      if (!(await hasStaffGrant(profile, "bookings")) && booking.userId !== profile.id)
        throw new PackageBookingError("Forbidden", 403);
      if (booking.isArchived)
        throw new PackageBookingError("Archived bookings cannot be cancelled. Restore the booking first.", 409);
      if (booking.status === "cancelled") return;
      if (booking.parentBookingId) throw new PackageBookingError("Manage the travellers from the main booking");
      const group = [booking, ...await tx.select().from(bookingsTable)
        .where(packageDependants(booking)).for("update")];
      const pending = group.filter((traveller) => traveller.status !== "cancelled");
      if (pending.some((traveller) => traveller.status !== "pending" || Number(traveller.amountPaid) > 0))
        throw new PackageBookingError("Only unpaid pending bookings can be cancelled here");
      const ids = pending.map((traveller) => traveller.id);
      const paidPayment = await tx.query.paymentsTable.findFirst({
        where: and(
          inArray(paymentsTable.bookingId, ids),
          eq(paymentsTable.status, "verified"),
          eq(paymentsTable.isArchived, false),
        ),
      });
      if (paidPayment)
        throw new PackageBookingError("A payment has been recorded. Contact support to cancel.");
      if (!await retireExpiredPackageCheckouts(tx, ids))
        throw new PackageBookingError("This booking has an open or unresolved payment. Check its payment status before cancelling.");
      const seats = pending.reduce((total, traveller) => total + traveller.pilgrimCount, 0);
      const cancelNow = new Date();
      await tx.update(bookingsTable).set({ status: "cancelled", updatedAt: cancelNow })
        .where(inArray(bookingsTable.id, ids));
      await tx.delete(visaApplicationsTable).where(
        and(
          inArray(visaApplicationsTable.bookingId, ids),
          eq(visaApplicationsTable.status, "awaiting_payment"),
        ),
      );
      if (await hasTable("wallet_approvals", tx)) {
        await tx.update(walletApprovalsTable).set({ revokedAt: cancelNow }).where(
          and(
            inArray(walletApprovalsTable.bookingId, ids),
            isNull(walletApprovalsTable.spentAt),
            isNull(walletApprovalsTable.revokedAt),
          ),
        );
      }
      if (await hasTable("commissions", tx)) {
        await tx.update(commissionsTable).set({ status: "cancelled" }).where(
          and(
            inArray(commissionsTable.bookingId, ids),
            eq(commissionsTable.status, "pending"),
          ),
        );
      }
      if (await hasTable("commission_records", tx)) {
        await tx.update(commissionRecordsTable).set({
          status: "cancelled",
          cancelledReason: "Booking cancelled by user",
          updatedAt: cancelNow,
        }).where(
          and(
            inArray(commissionRecordsTable.bookingId, ids),
            eq(commissionRecordsTable.status, "unpaid"),
            sql`${commissionRecordsTable.amountPaid}::numeric = 0`,
            sql`${commissionRecordsTable.pendingVerificationAmount}::numeric = 0`,
          ),
        );
      }
      await tx.update(packagesTable)
        .set({ currentBookings: sql`greatest(0, ${packagesTable.currentBookings} - ${seats})` })
        .where(eq(packagesTable.id, booking.packageId));
    });
    return res.json({ success: true });
  } catch (error) {
    if (error instanceof PackageBookingError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});


router.put("/bookings/:id/archive", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(actorProfile, "bookings"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { archiveReason } = req.body;

  try {
    const booking = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(bookingsTable)
        .where(eq(bookingsTable.id, req.params.id)).for("update");
      if (!existing) return;
      if (existing.parentBookingId) {
        throw new PackageBookingError("Archive the main booking to archive linked travellers", 400);
      }
      const dependants = await tx.select().from(bookingsTable)
        .where(packageDependants(existing)).for("update");
      const allMembers = [existing, ...dependants];
      const allIds = allMembers.map((d) => d.id);
      if (!(await retireExpiredPackageCheckouts(tx, allIds))) {
        throw new PackageBookingError(
          "This booking has an open or unresolved Paystack payment. Resolve it before archiving.",
          409,
        );
      }
      const now = new Date();
      const seatRelease = new Map<string, number>();
      for (const member of allMembers) {
        if (!member.isArchived && member.status !== "cancelled") {
          seatRelease.set(member.packageId, (seatRelease.get(member.packageId) ?? 0) + member.pilgrimCount);
        }
      }
      if (seatRelease.size > 0) {
        const packageIds = [...seatRelease.keys()].sort();
        await tx.select({ id: packagesTable.id }).from(packagesTable)
          .where(inArray(packagesTable.id, packageIds))
          .orderBy(packagesTable.id)
          .for("update");
        for (const [pkgId, seats] of seatRelease) {
          await tx.update(packagesTable)
            .set({ currentBookings: sql`greatest(0, ${packagesTable.currentBookings} - ${seats})` })
            .where(eq(packagesTable.id, pkgId));
        }
      }
      if (await hasTable("wallet_approvals", tx)) {
        await tx.update(walletApprovalsTable).set({ revokedAt: now }).where(
          and(
            inArray(walletApprovalsTable.bookingId, allIds),
            isNull(walletApprovalsTable.spentAt),
            isNull(walletApprovalsTable.revokedAt),
          ),
        );
      }
      await tx.update(bookingsTable)
        .set({ isArchived: true, archiveReason: archiveReason || null, updatedAt: now })
        .where(inArray(bookingsTable.id, allIds));
      await tx.update(paymentsTable)
        .set({ isArchived: true, archivedWithBooking: true, archiveReason: archiveReason || "Archived with booking" })
        .where(and(inArray(paymentsTable.bookingId, allIds), eq(paymentsTable.isArchived, false)));
      return { ...existing, isArchived: true, archiveReason: archiveReason || null, updatedAt: now };
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });

    return res.json(toBookingResponse(booking));
  } catch (error) {
    if (error instanceof PackageBookingError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

router.put("/bookings/:id/restore", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(actorProfile, "bookings"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  try {
    const booking = await db.transaction(async (tx) => {
      // Package settlement serializes on this booking row, including late payments on archived bookings.
      const [existing] = await tx.select().from(bookingsTable)
        .where(eq(bookingsTable.id, req.params.id)).for("update");
      if (!existing) return;
      if (existing.parentBookingId) {
        throw new PackageBookingError("Restore the main booking to restore linked travellers", 400);
      }
      const dependants = await tx.select().from(bookingsTable)
        .where(packageDependants(existing)).for("update");
      const restoringActive = [existing, ...dependants].filter(row => row.isArchived && row.status !== "cancelled");
      if (!await canRestoreSeats(tx, restoringActive))
        throw new PackageBookingError("Insufficient departure seats to restore this group.");
      const seatRestore = new Map<string, number>();
      for (const member of restoringActive) {
        seatRestore.set(member.packageId, (seatRestore.get(member.packageId) ?? 0) + member.pilgrimCount);
      }
      if (seatRestore.size > 0) {
        const packageIds = [...seatRestore.keys()].sort();
        const pkgs = await tx.select().from(packagesTable)
          .where(inArray(packagesTable.id, packageIds))
          .orderBy(packagesTable.id)
          .for("update");
        for (const pkg of pkgs) {
          const seats = seatRestore.get(pkg.id) ?? 0;
          if (pkg.capacity > 0 && pkg.currentBookings + seats > pkg.capacity) {
            throw new PackageBookingError("There is insufficient capacity to restore this booking.", 409);
          }
        }
        for (const [pkgId, seats] of seatRestore) {
          await tx.update(packagesTable)
            .set({ currentBookings: sql`${packagesTable.currentBookings} + ${seats}` })
            .where(eq(packagesTable.id, pkgId));
        }
      }
      const allIds = [existing.id, ...dependants.map((d) => d.id)];
      const now = new Date();
      await tx.update(bookingsTable)
        .set({ isArchived: false, archiveReason: null, updatedAt: now })
        .where(inArray(bookingsTable.id, allIds));
      await tx.update(paymentsTable)
        .set({ isArchived: false, archivedWithBooking: false, archiveReason: null })
        .where(and(inArray(paymentsTable.bookingId, allIds), eq(paymentsTable.archivedWithBooking, true)));
      const paid = sql`COALESCE((SELECT SUM(amount) FROM payments WHERE booking_id = ${existing.id} AND status = 'verified' AND is_archived = false), 0)`;
      const canAutoConfirm = !existing.parentBookingId && Number(existing.totalPrice) > 0;
      const shouldRefreshHold =
        existing.status === "pending" &&
        existing.capacityHoldExpiresAt !== null &&
        existing.capacityHoldExpiresAt.getTime() <= now.getTime();
      const restoredCustomData = (() => {
        if (!shouldRefreshHold) return undefined;
        const base =
          existing.customData && typeof existing.customData === "object" && !Array.isArray(existing.customData)
            ? { ...(existing.customData as Record<string, unknown>) }
            : null;
        if (!base) return undefined;
        delete base.unpaidReminderSentAt;
        delete base.autoCancelledAt;
        delete base.cancelReason;
        return base;
      })();
      const [updated] = await tx.update(bookingsTable).set({
        amountPaid: paid,
        ...(shouldRefreshHold
          ? { capacityHoldExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) }
          : {}),
        ...(restoredCustomData !== undefined ? { customData: restoredCustomData } : {}),
        ...(canAutoConfirm
          ? {
              status: sql`CASE WHEN ${bookingsTable.status} = 'pending' AND ${paid} >= ${bookingsTable.totalPrice}
                THEN 'confirmed' ELSE ${bookingsTable.status} END`,
            }
          : {}),
      }).where(eq(bookingsTable.id, existing.id)).returning();
      if (updated && canAutoConfirm && existing.status === "pending" && updated.status === "confirmed")
        await confirmPaidGroup(tx, updated);
      return updated;
    });

    if (!booking) return res.status(404).json({ error: "Booking not found" });

    return res.json(toBookingResponse(booking));
  } catch (error) {
    if (error instanceof PackageBookingError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
});

export default router;
