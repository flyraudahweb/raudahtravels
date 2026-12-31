import { duplicateTransfer, duplicateMessage } from "../payments/financeReview";
import { accountPhone, rolloutStart } from "../../lib/accountPhone";
import { agentCommission } from "../commissions/rates";
import { availableFlight, unavailableDeparture } from "./departure";
import { assistedPrice } from "./pricing";
import { registrationDb as db, registrationTransaction } from "./database";
import {
  bookingsTable, packagesTable, profilesTable, visaApplicationsTable,
  userActivityTable, staffPermissionsTable, paymentsTable, commissionsTable, agentsTable, agentPackageDiscountsTable,
} from "@workspace/db";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { getSpecialRequestAddons, resolveSelectedSpecialRequests } from "../specialRequests";
import { resolveBookingRoom } from "../roomUpgradePricing";
import { formatOrdinal } from "./DuplicateDetectionService";
import { normalizePassport } from "./normalizers";

const nullify = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

// Compare the package, net agency rate and individual upgrades, even if the total is unchanged.
export function channelQuote(packageId: string, base: number, addons: readonly {id:string; name:string; price:number}[]) {
  return JSON.stringify([packageId, Math.round(base * 100), addons.map(a => [a.id, a.name, a.price])]);
}

export interface CreateBookingInput {
  packageId: string;
  packageDateId?: string | null;
  agentId?: string | null;
  paymentMethod?: string;
  markVerified?: boolean;
  totalPrice?: number;
  amountPaid?: number;
  paymentReference?: string;
  paymentProofUrl?: string;
  userId?: string;

  civility?: string; firstName?: string; lastName?: string; fullName?: string;
  passportNumber?: string; passportIssueDate?: string; passportExpiry?: string;
  passportIssuingAuthority?: string; passportCopyUrl?: string; profilePhotoUrl?: string;
  dateOfBirth?: string; placeOfBirth?: string; gender?: string; nationality?: string;
  ethnicGroup?: string; maritalStatus?: string; levelOfStudy?: string; visaNumber?: string;
  observation?: string;
  partner?: string; underCover?: string;
  phone?: string; email?: string; country?: string; city?: string; address?: string;
  departureCity?: string; roomPreference?: string; specialRequests?: string;
  specialRequestAddonIds?: string[];
  expectedChannelQuote?: string;
  emergencyContactName?: string; emergencyContactPhone?: string; emergencyContactRelationship?: string;
  meningitisVaccineDate?: string; fathersName?: string; mothersName?: string;
  mahramName?: string; mahramRelationship?: string; mahramPassport?: string;
  pilgrimType?: "adult" | "child" | "infant";
  parentBookingId?: string | null;
  batchId?: string | null;
  customCommission?: number;
  commissionReason?: string;

  /** Who performed this registration (staff profile id), if any */
  registeredByStaffId?: string;
  requestWalletApproval?: boolean;
  registrationId?: string;
  /** Intake source — defaults to "direct" to preserve existing behavior */
  source?: "direct" | "whatsapp_ai" | "telegram_ai";
  aiSessionId?: string;
  reviewedById?: string;
  duplicateStatus?: string;
  duplicateMatches?: unknown[];
  reusedPreviousProfile?: boolean;
}

export class RegistrationError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

/**
 * Shared booking-creation path used by both staff walk-in registration
 * (routes/admin.ts `/admin/book-pilgrim`) and AI-submission approval
 * (routes/ai-registration.ts). Pricing, capacity locking, agent discount /
 * commission, visa application, and payment record creation are identical
 * for both callers — only the caller-supplied fields and attribution differ.
 */
export async function createBooking(input: CreateBookingInput): Promise<{ booking: any; reference: string; replayed?: boolean }> {
  const agentIdValue = nullify(input.agentId) as string | undefined;
  const reference = `RDH-${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
  const resolvedFullName = (nullify(input.fullName) as string | undefined)
    || [nullify(input.firstName), nullify(input.lastName)].filter(Boolean).join(" ")
    || undefined;

  let booking: any;
  let replayed = false;
  const checkoutKey = input.registrationId && input.registeredByStaffId
    ? createHash("sha256").update(JSON.stringify(["staff", input.registeredByStaffId, input.registrationId])).digest("hex")
    : undefined;
  const fingerprint = checkoutKey ? createHash("sha256").update(JSON.stringify(input)).digest("hex") : undefined;

  await registrationTransaction(async () => {
    const tx = db;
    if (checkoutKey) {
      // Serialize retries before creating a profile or taking a package place.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${checkoutKey}, 0))`);
      const saved = await tx.query.bookingsTable.findFirst({ where: eq(bookingsTable.checkoutKey, checkoutKey) });
      if (saved) {
        const stored = (saved.customData as { registrationFingerprint?: string } | null)?.registrationFingerprint;
        // Older staff checkouts omitted the optional profile-reuse flag.
        const legacyMatch = !input.reusedPreviousProfile && stored !== fingerprint &&
          stored === createHash("sha256").update(JSON.stringify({ ...input, reusedPreviousProfile: undefined })).digest("hex");
        if (saved.isArchived || saved.status === "cancelled" || saved.registeredByStaffId !== input.registeredByStaffId ||
            (stored !== fingerprint && !legacyMatch))
          throw new RegistrationError("This registration has already been saved. Check the existing booking before starting another.", 409);
        booking = saved;
        replayed = true;
        return;
      }
    }
    const contactPhone = accountPhone(input.phone);
    if (rolloutStart() !== null && !input.parentBookingId && !input.userId && !contactPhone && (input.source ?? "direct") === "direct") {
      throw new RegistrationError("Enter the pilgrim’s phone number with country code.", 400);
    }
    let parentRoom: string | null = null;
    if (input.parentBookingId) {
      const [parent] = await tx.select({ room: bookingsTable.roomPreference, flight: bookingsTable.packageDateId }).from(bookingsTable)
        .where(and(eq(bookingsTable.id, input.parentBookingId), eq(bookingsTable.packageId, input.packageId),
          agentIdValue ? eq(bookingsTable.agentId, agentIdValue) : isNull(bookingsTable.agentId),
          input.registeredByStaffId ? eq(bookingsTable.registeredByStaffId, input.registeredByStaffId)
            : input.userId ? eq(bookingsTable.userId, input.userId) : sql`false`,
          isNull(bookingsTable.parentBookingId), eq(bookingsTable.isArchived, false), sql`${bookingsTable.status} <> 'cancelled'`))
        .for("update");
      if (!parent) throw new RegistrationError("Select an active main booking for the same package and registrant", 400);
      if (input.pilgrimType === "child" || input.pilgrimType === "infant") {
        if (parent.flight !== (input.packageDateId || null)) throw new RegistrationError("Select the main traveller's flight for this child.",409);
        parentRoom = parent.room;
      }
    }
    let agentRecord: typeof agentsTable.$inferSelect | undefined;
    if (agentIdValue) {
      // Lock agent FOR SHARE before packages (global lock order: bookings -> agents -> packages)
      const [lockedAgent] = await tx
        .select()
        .from(agentsTable)
        .where(eq(agentsTable.id, agentIdValue))
        .for("share");
      agentRecord = lockedAgent;
      if (agentRecord?.status !== "active") {
        throw new RegistrationError("Select an active agency before registering.", 400);
      }
    }
    // Row-level lock on the package to prevent overbooking race condition
    const lockResult = await tx.execute(sql`SELECT * FROM packages WHERE id = ${input.packageId} FOR UPDATE`);
    const pkgRow = (lockResult as any).rows?.[0] ?? (Array.isArray(lockResult) ? lockResult[0] : null);
    if (!pkgRow) throw new RegistrationError("Package not found", 400);

    if (pkgRow.status !== "active" || !pkgRow.is_active) {
      throw new RegistrationError("Package is not available", 400);
    }
    if (pkgRow.countdown_enabled && pkgRow.countdown_expiry && new Date(pkgRow.countdown_expiry) <= new Date()) {
      throw new RegistrationError("Package registration is closed", 400);
    }
    if (pkgRow.capacity && (pkgRow.current_bookings || 0) >= pkgRow.capacity) {
      throw new RegistrationError("Package is fully booked — no more capacity available", 409);
    }

    if (pkgRow.flight_required && !input.packageDateId)
      throw new RegistrationError("Choose a confirmed flight before booking.", 409);
    const flight = input.packageDateId ? await availableFlight(tx, input.packageId, pkgRow.type, input.packageDateId) : undefined;
    if (flight === false)
      throw new RegistrationError(unavailableDeparture, 400);
    let price = await assistedPrice(tx, pkgRow.price, pkgRow.pricing_overrides, input.pilgrimType);
    let commissionAmount = 0;
    if (input.customCommission != null) {
      if (!agentIdValue || !input.registeredByStaffId)
        throw new RegistrationError("A commission override requires an agent and authorized staff.", 403);
      const actor = await tx.query.profilesTable.findFirst({
        where: and(eq(profilesTable.id, input.registeredByStaffId), eq(profilesTable.accountStatus, "active")),
      });
      const permitted = actor && (["admin", "super_admin"].includes(actor.role) ||
        (actor.role === "staff" && await tx.query.staffPermissionsTable.findFirst({
          where: and(eq(staffPermissionsTable.userId, actor.id), eq(staffPermissionsTable.permission, "commission_approve")),
        })));
      if (!permitted) throw new RegistrationError("Commission approval permission required.", 403);
      if (typeof input.customCommission !== "number" || !/^\d+(\.\d{1,2})?$/.test(String(input.customCommission)) ||
          typeof input.commissionReason !== "string" || !input.commissionReason.trim() || input.commissionReason.length > 300)
        throw new RegistrationError("Enter a valid commission and a reason of up to 300 characters.", 400);
    }
    let hasAgentDiscount = false;

    if (agentIdValue && agentRecord) {
      const agentDiscount = await tx.query.agentPackageDiscountsTable.findFirst({
        where: sql`${agentPackageDiscountsTable.agentId} = ${agentIdValue} AND ${agentPackageDiscountsTable.packageId} = ${input.packageId}`,
      });
      if (agentDiscount) {
        hasAgentDiscount = true;
        if (agentDiscount.discountType === "percentage") {
          price = Math.round((price - (price * Number(agentDiscount.discountValue) / 100)) * 100) / 100;
        } else {
          price = Math.max(0, price - Number(agentDiscount.discountValue));
        }
      }

      if (agentRecord) {
        if (input.customCommission != null && Number(input.customCommission) >= 0) {
          commissionAmount = Number(input.customCommission);
          if (!Number.isFinite(commissionAmount) || commissionAmount >= price && commissionAmount > 0)
            throw new RegistrationError("A commission override must leave a positive package balance.", 400);
          price = Math.max(0, price - commissionAmount);
        } else if (!hasAgentDiscount) {
          const commRate = Number(agentRecord.commissionRate);
          if (commRate > 0) {
            commissionAmount = agentCommission(price, agentRecord.commissionType, commRate);
            price = Math.max(0, price - commissionAmount);
          }
        }
      }
    }

    const specialRequestCatalog = await getSpecialRequestAddons(tx);
    const resolvedSpecialRequests = resolveSelectedSpecialRequests(
      specialRequestCatalog,
      input.specialRequestAddonIds,
      pkgRow.name,
    );
    if (input.expectedChannelQuote !== undefined &&
        input.expectedChannelQuote !== channelQuote(input.packageId, price, resolvedSpecialRequests.addons)) {
      throw new RegistrationError("The booking price or selected services changed. Review the latest total before booking.", 409);
    }
    const assignedRoom = resolveBookingRoom(parentRoom ? undefined : input.roomPreference, input.specialRequestAddonIds, resolvedSpecialRequests.addons, pkgRow.type);
    if (assignedRoom === null) throw new RegistrationError("Please review the room and transport options before booking.", 400);
    const specialRequestTotal = resolvedSpecialRequests.perPilgrimTotalNgn;
    price = Math.round((price + specialRequestTotal) * 100) / 100;

    let userId = input.userId;
    if (!userId) {
      const walkinUuid = randomUUID();
      const [newProfile] = await tx.insert(profilesTable).values({
        id: randomUUID(),
        clerkUserId: `walkin-${walkinUuid}`,
        email: `walkin-${walkinUuid}@raudah.internal`,
        fullName: input.fullName || "Walk-in Pilgrim",
        phone: contactPhone,
        role: "user",
      }).returning();
      userId = newProfile.id;
    }

    const paymentMethod = input.paymentMethod || "cash";
    if (!["cash", "bank_transfer", "ussd", "paystack"].includes(paymentMethod))
      throw new RegistrationError("Choose a supported payment method", 400);
    const amountPaidInput = Number(input.amountPaid ?? 0);
    if (!Number.isFinite(amountPaidInput) || amountPaidInput < 0 || amountPaidInput > price)
      throw new RegistrationError("The recorded payment amount is outside the booking balance", 400);
    const markVerified = input.markVerified === true;
    if (paymentMethod === "paystack" && amountPaidInput !== 0)
      throw new RegistrationError("Paystack payments must be collected in full after registration.", 400);
    if (markVerified && (paymentMethod === "paystack" || amountPaidInput <= 0))
      throw new RegistrationError("Only explicitly recorded offline payments can be verified during registration", 400);

    // Soft-flag repeat passport registrations with ordinal count (2nd, 3rd, 5th...) without rejecting
    const normalizedPassport = normalizePassport(input.passportNumber);
    let repeatMeta: Record<string, unknown> | undefined;
    let resolvedDuplicateStatus = input.duplicateStatus;
    let resolvedDuplicateMatches = input.duplicateMatches;
    if (normalizedPassport && normalizedPassport.length >= 5) {
      // The same traveller can register concurrently on different packages.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"passport:" + normalizedPassport}, 0))`);
      const priorBookings = await tx
        .select({
          id: bookingsTable.id,
          reference: bookingsTable.reference,
          total: sql<number>`(count(*) over())::int`,
          fullName: bookingsTable.fullName,
        })
        .from(bookingsTable)
        .where(
          and(
            eq(bookingsTable.isArchived, false),
            ne(bookingsTable.status, "cancelled"),
            sql`UPPER(REGEXP_REPLACE(${bookingsTable.passportNumber}, '[^A-Za-z0-9]', '', 'g')) = ${normalizedPassport}`,
          ),
        )
        .orderBy(desc(bookingsTable.createdAt))
        .limit(5);

      if (priorBookings.length > 0) {
        const registrationNumber = priorBookings[0].total + 1;
        const registrationOrdinal = `${formatOrdinal(registrationNumber)} Registration`;
        repeatMeta = {
          repeatRegistration: true,
          registrationNumber,
          registrationOrdinal,
          previousRegistrationCount: registrationNumber - 1,
          previousBookingRefs: priorBookings.slice(0, 5).map((b) => b.reference).filter(Boolean),
          reusedPreviousProfile: input.reusedPreviousProfile === true,
        };
        if (!resolvedDuplicateStatus || resolvedDuplicateStatus === "no_duplicate_detected") {
          resolvedDuplicateStatus = "duplicate_confirmed";
        }
        if (!resolvedDuplicateMatches || (Array.isArray(resolvedDuplicateMatches) && resolvedDuplicateMatches.length === 0)) {
          resolvedDuplicateMatches = priorBookings.slice(0, 5).map((b) => ({
            source: "booking",
            id: b.id,
            reason: `repeat_passport (${registrationOrdinal})`,
            fullName: b.fullName,
          }));
        }
      }
    }

    const mergedCustomData =
      checkoutKey || input.requestWalletApproval || repeatMeta
        ? {
            ...(checkoutKey || input.requestWalletApproval
              ? { registrationFingerprint: fingerprint, walletRequested: input.requestWalletApproval === true }
              : {}),
            ...(repeatMeta || {}),
          }
        : undefined;

    const isChannelUnpaidHold =
      (input.source === "whatsapp_ai" || input.source === "telegram_ai") &&
      !nullify(input.parentBookingId) &&
      price > 0 &&
      !(markVerified && amountPaidInput >= price) &&
      amountPaidInput <= 0;

    [booking] = await tx.insert(bookingsTable).values({
      id: randomUUID(),
      reference,
      userId,
      packageId: input.packageId,
      packageDateId: nullify(input.packageDateId) as string | undefined,
      agentId: nullify(input.agentId) as string | undefined,
      registeredByStaffId: input.registeredByStaffId || undefined,
      checkoutKey,
      capacityHoldExpiresAt: isChannelUnpaidHold
        ? new Date(Date.now() + 24 * 60 * 60 * 1000)
        : undefined,
      customData: mergedCustomData,
      status: markVerified && amountPaidInput >= price ? "confirmed" : "pending",
      totalPrice: String(price),
      amountPaid: markVerified ? String(amountPaidInput) : "0",
      pilgrimCount: 1,
      civility: nullify(input.civility) as string | undefined,
      firstName: nullify(input.firstName) as string | undefined,
      lastName: nullify(input.lastName) as string | undefined,
      fullName: resolvedFullName,
      passportNumber: nullify(input.passportNumber) as string | undefined,
      passportIssueDate: nullify(input.passportIssueDate) as string | undefined,
      passportExpiry: nullify(input.passportExpiry) as string | undefined,
      passportIssuingAuthority: nullify(input.passportIssuingAuthority) as string | undefined,
      passportCopyUrl: nullify(input.passportCopyUrl) as string | undefined,
      profilePhotoUrl: nullify(input.profilePhotoUrl) as string | undefined,
      dateOfBirth: nullify(input.dateOfBirth) as string | undefined,
      placeOfBirth: nullify(input.placeOfBirth) as string | undefined,
      gender: nullify(input.gender) as string | undefined,
      nationality: nullify(input.nationality) as string | undefined,
      ethnicGroup: nullify(input.ethnicGroup) as string | undefined,
      maritalStatus: nullify(input.maritalStatus) as string | undefined,
      levelOfStudy: nullify(input.levelOfStudy) as string | undefined,
      visaNumber: nullify(input.visaNumber) as string | undefined,
      observation: nullify(input.observation) as string | undefined,
      partner: nullify(input.partner) as string | undefined,
      underCover: nullify(input.underCover) as string | undefined,
      phone: nullify(input.phone) as string | undefined,
      email: nullify(input.email) as string | undefined,
      country: nullify(input.country) as string | undefined,
      city: nullify(input.city) as string | undefined,
      address: nullify(input.address) as string | undefined,
      departureCity: flight?.city ?? nullify(input.departureCity) as string | undefined,
      roomPreference: assignedRoom && parentRoom && !input.specialRequestAddonIds?.length ? parentRoom : assignedRoom,
      specialRequests: nullify(input.specialRequests) as string | undefined,
      specialRequestAddons: resolvedSpecialRequests.addons,
      specialRequestTotal: (resolvedSpecialRequests.perPilgrimTotalKobo / 100).toFixed(2),
      emergencyContactName: nullify(input.emergencyContactName) as string | undefined,
      emergencyContactPhone: nullify(input.emergencyContactPhone) as string | undefined,
      emergencyContactRelationship: nullify(input.emergencyContactRelationship) as string | undefined,
      meningitisVaccineDate: nullify(input.meningitisVaccineDate) as string | undefined,
      fathersName: nullify(input.fathersName) as string | undefined,
      mothersName: nullify(input.mothersName) as string | undefined,
      mahramName: nullify(input.mahramName) as string | undefined,
      mahramRelationship: nullify(input.mahramRelationship) as string | undefined,
      mahramPassport: nullify(input.mahramPassport) as string | undefined,
      roomSurcharge: "0",
      pilgrimType: input.pilgrimType || "adult",
      parentBookingId: nullify(input.parentBookingId) as string | undefined,
      batchId: nullify(input.batchId) as string | undefined,
      source: input.source || "direct",
      aiSessionId: nullify(input.aiSessionId) as string | undefined,
      reviewStatus: input.aiSessionId ? "approved" : undefined,
      reviewedById: input.reviewedById,
      reviewedAt: input.aiSessionId ? new Date() : undefined,
      duplicateStatus: resolvedDuplicateStatus,
      duplicateMatches: resolvedDuplicateMatches,
    }).returning();

    await tx.update(packagesTable)
      .set({ currentBookings: sql`${packagesTable.currentBookings} + 1` })
      .where(eq(packagesTable.id, input.packageId));

    const isFullyPaid = Number(booking.amountPaid) >= price;
    if (markVerified && isFullyPaid) {
      await tx.execute(sql`
        UPDATE bookings
        SET id_number = nextval('bookings_id_number_seq')
        WHERE id = ${booking.id} AND id_number IS NULL
      `);
    }

    const existingVisa = await tx.query.visaApplicationsTable.findFirst({
      where: eq(visaApplicationsTable.bookingId, booking.id),
    });
    if (!existingVisa) {
      await tx.insert(visaApplicationsTable).values({
        id: randomUUID(),
        bookingId: booking.id,
        pilgrimName: booking.fullName ?? null,
        passportNumber: booking.passportNumber ?? null,
        status: (markVerified && isFullyPaid) ? "pending" : "awaiting_payment",
      });
    }

    const initialAmountPaid = paymentMethod === "paystack" ? 0 : amountPaidInput;
    if (initialAmountPaid > 0) {
      if (markVerified && await duplicateTransfer(tx, paymentMethod, input.paymentReference))
        throw new RegistrationError(duplicateMessage, 409);
      await tx.insert(paymentsTable).values({
        id: randomUUID(),
        bookingId: booking.id,
        userId: booking.userId,
        amount: String(initialAmountPaid),
        method: paymentMethod as "bank_transfer" | "ussd" | "cash",
        status: markVerified ? "verified" : "pending",
        reference: input.paymentReference || `INIT-${booking.reference}`,
        proofUrl: input.paymentProofUrl || null,
        notes: agentIdValue ? "Initial payment during admin-agent registration" : "Initial payment during registration",
      });
    }

    if (agentIdValue && agentRecord && input.customCommission != null) {
      await tx.insert(userActivityTable).values({
        id: randomUUID(), userId: input.registeredByStaffId!, bookingId: booking.id,
        eventType: "commission_override",
        metadata: { agentId: agentIdValue, amount: commissionAmount, reason: input.commissionReason!.trim(),
          defaultType: agentRecord.commissionType, defaultRate: agentRecord.commissionRate },
      });
    }
    if (agentIdValue && commissionAmount > 0) {
      await tx.insert(commissionsTable).values({
        id: randomUUID(),
        agentId: agentIdValue,
        bookingId: booking.id,
        amount: String(commissionAmount),
        status: "pending",
      });
    }
  });

  return { booking, reference: booking.reference, replayed };
}
