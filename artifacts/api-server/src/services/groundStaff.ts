import { createHash, randomUUID } from "node:crypto";
import {
  bookingsTable as booking, db, packageDatesTable as schedule, packagesTable as pkg,
  visaApplicationsTable as visa, groundChecksTable as checks, profilesTable, userActivityTable,
  packageAccommodationsTable as stays,
} from "@workspace/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { roomConflict, roomGuidance, twoPerson } from "./groundRoom";
import { privateDocumentKey } from "../lib/privateDocuments";
import { parseBookingSpecialRequestSnapshots } from "./specialRequests";

// Older web checkouts kept this inside the passport/contact snapshot.
// Never send the snapshot itself, or use general staff notes as a substitute.
function legacyRequest(snapshot: string | null): string {
  if (!snapshot) return "";
  try {
    const request = JSON.parse(snapshot)?.specialRequests;
    return typeof request === "string" ? request.trim() : "";
  } catch {
    return "";
  }
}

type Reader = Pick<typeof db, "select" | "selectDistinctOn">;
const roomProposal = z.object({
  people: z.number().int().positive().safe(), mixed: z.boolean(), verified: z.boolean(),
}).strict();
const evidence = z.object({ room: roomProposal.optional(), flagged: z.boolean().optional() });
const eligible = and(eq(booking.status, "confirmed"), eq(booking.isArchived, false));
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function latestVisa(reader: Reader, id?: string) {
  return reader.selectDistinctOn([visa.bookingId], {
    bookingId: visa.bookingId, visaId: visa.id, status: visa.status, visaNumber: visa.visaNumber,
    expiry: visa.visaExpiry, visaFile: visa.visaDocumentUrl, ticketFile: visa.ticketDocumentUrl,
  }).from(visa).where(id ? eq(visa.bookingId, id) : undefined)
    .orderBy(visa.bookingId, desc(visa.createdAt), desc(visa.id)).as("latest_visa");
}

const bookingAndLead = (id: string) => sql`(${booking.id} = ${id} OR ${booking.id} = (SELECT parent_booking_id FROM bookings WHERE id = ${id}))`;

export async function groundStaffRoster(reader: Reader = db, id?: string) {
  const application = latestVisa(reader, id);
  const rows = await reader.select({
    id: booking.id, reference: booking.reference, tag: booking.idNumber,
    fullName: booking.fullName, firstName: booking.firstName, lastName: booking.lastName,
    kind: booking.pilgrimType, count: booking.pilgrimCount, parentId: booking.parentBookingId,
    packageId: pkg.id, packageName: pkg.name, category: pkg.category, type: pkg.type,
    departure: sql<string>`coalesce(${schedule.outbound}::text, ${pkg.departureDate})`,
    returnDate: sql<string>`coalesce(${schedule.returnDate}::text, ${pkg.returnDate})`,
    city: booking.departureCity, route: schedule.outboundRoute, airline: schedule.airline,
    paid: sql<boolean>`${booking.amountPaid} >= ${booking.totalPrice} AND ${booking.totalPrice} > 0`,
    room: booking.roomPreference, request: booking.specialRequests, addons: booking.specialRequestAddons,
    visaId: application.visaId, visaStatus: application.status, expiry: application.expiry,
    visaNumber: application.visaNumber, fallbackVisaNumber: booking.visaNumber,
    visaFile: application.visaFile, ticketFile: application.ticketFile, bookingTicket: booking.ticketDocumentUrl,
    legacy: sql<string | null>`case when ${booking.specialRequests} is null then ${booking.pilgrimDetails} end`,
  }).from(booking)
    .innerJoin(pkg, eq(booking.packageId, pkg.id))
    .leftJoin(schedule, eq(booking.packageDateId, schedule.id))
    .leftJoin(application, eq(application.bookingId, booking.id))
    .where(and(eligible, id ? bookingAndLead(id) : undefined));

  const history = await reader.select({ check: checks, actor: profilesTable.fullName })
    .from(checks).innerJoin(booking, eq(checks.bookingId, booking.id))
    .leftJoin(profilesTable, eq(profilesTable.id, checks.actorId))
    .where(and(eligible, id ? eq(checks.bookingId, id) : undefined));
  const saved = new Map(history.map(item => [item.check.bookingId + "/" + item.check.task, item]));

  const roster = rows.map(({ fullName, firstName, lastName, legacy, request, addons, paid, ...row }) => {
    const services = parseBookingSpecialRequestSnapshots(addons);
    const upgrade = services.find(twoPerson);
    return {
      ...row,
      name: fullName?.trim() || [firstName, lastName].filter(Boolean).join(" ") || "Name missing",
      request: request?.trim() ?? legacyRequest(legacy),
      addons: services.map(({ id, name, category }) => ({ id, name, category })),
      upgradeStatus: upgrade ? (paid && upgrade.price > 0 ? "paid" as const : "review" as const) : null,
    };
  });
  const byId = new Map(roster.map(row => [row.id, row]));
  return roster.filter(item => !id || item.id === id).map(({ parentId, visaId, visaNumber, fallbackVisaNumber, visaFile, ticketFile, bookingTicket, ...row }) => {
    const parent = parentId && byId.get(parentId);
    const lead = parent && parent.packageId === row.packageId ? parent : null;
    const review = (task: typeof checks.$inferSelect.task, data: unknown, extra?: unknown) => {
      const previous = saved.get(row.id + "/" + task);
      const parts = [row.id, row.packageId, row.name, task, data];
      const source = fingerprint(extra ? [...parts, extra] : parts);
      const audit = task === "arrival" ? evidence.safeParse(previous?.check.roomReview).data : undefined;
      const flagged = !!audit?.flagged && !previous?.check.done;
      // Preserve completed handoffs recorded before room evidence was captured.
      const legacy = extra && previous?.check.roomReview == null && previous?.check.fingerprint === fingerprint(parts);
      const hold = task === "arrival" && (row.upgradeStatus === "review" || lead?.upgradeStatus === "review");
      const done = !hold && (task !== "visa" || row.visaStatus === "approved") && !!previous?.check.done && (previous.check.fingerprint === source || !!legacy);
      return {
        version: source + ":" + (previous?.check.revision ?? ""),
        done,
        by: done || flagged ? previous?.actor || "Staff" : null,
        at: done || flagged ? previous?.check.updatedAt : null,
        ...(task === "arrival" ? { flagged, room: done ? audit?.room ?? null : null } : {}),
      };
    };
    return {
      ...row,
      visaAvailable: !!visaFile,
      ticketAvailable: !!(bookingTicket || ticketFile),
      checks: {
        visa: review("visa", [visaId, row.visaStatus, row.expiry, visaNumber, fallbackVisaNumber, visaFile]),
        ticket: review("ticket", [bookingTicket, ticketFile, row.departure, row.returnDate, row.route, row.airline]),
        arrival: review("arrival", [row.packageName, row.category, row.departure, row.room, row.request, row.addons, parentId,
          ...(lead ? [lead.room, lead.request, lead.addons] : [])],
          [row.type, row.kind, row.returnDate, row.upgradeStatus, lead?.upgradeStatus]),
      },
      lead: lead ? {
        name: lead.name, reference: lead.reference, tag: lead.tag, room: lead.room,
        request: lead.request, addons: lead.addons, upgradeStatus: lead.upgradeStatus,
      } : null,
    };
  });
}

export const groundUpdate = z.object({
  task: z.enum(["arrival", "visa", "ticket"]), done: z.boolean(), version: z.string().regex(/^[a-f0-9]{64}:[a-f0-9-]{0,36}$/),
  room: roomProposal.optional(), flag: z.literal(true).optional(),
}).strict().refine(input => (!input.room || (input.task === "arrival" && input.done)) &&
  (!input.flag || (input.task === "arrival" && !input.done)));

export async function updateGroundCheck(id: string, actorId: string, input: z.infer<typeof groundUpdate>) {
  return db.transaction(async tx => {
    // Group members inherit the lead's room limit. Lock both in a consistent order.
    const targets = await tx.select({ id: booking.id }).from(booking)
      .where(and(input.task === "arrival" ? bookingAndLead(id) : eq(booking.id, id), eligible))
      .orderBy(booking.id).for("update");
    if (!targets.some(target => target.id === id)) return 404;
    const [current] = await groundStaffRoster(tx, id);
    if (!current) return 404;
    const previous = current.checks[input.task];
    if (input.version !== previous.version) return 409;
    if (input.flag) {
      if (!roomGuidance(current).hasRoom) return 422;
      if (current.checks.arrival.flagged) return 200;
    } else if (previous.done === input.done) return 200;
    if (input.done && input.task === "arrival") {
      const rule = roomGuidance(current);
      const room = input.room;
      if (rule.attention && !room) return 422;
      if (room && (roomConflict(rule, room.people, room.mixed) || (rule.review && !room.verified))) return 422;
    }
    if (input.done && ((input.task === "visa" && (!current.visaAvailable || current.visaStatus !== "approved")) ||
        (input.task === "ticket" && !current.ticketAvailable))) return 422;
    const roomReview = input.task === "arrival"
      ? { ...(input.room ? { room: input.room } : {}), flagged: !!input.flag } : null;
    const state = { roomReview, done: input.done, revision: randomUUID(), actorId, updatedAt: new Date(),
      fingerprint: previous.version.split(":")[0] };
    await tx.insert(checks).values({ ...state, bookingId: id, task: input.task })
      .onConflictDoUpdate({ target: [checks.bookingId, checks.task], set: state });
    await tx.insert(userActivityTable).values({ id: randomUUID(), userId: actorId, bookingId: id,
      eventType: "ground_staff_check", metadata: { task: input.task, done: input.done,
        ...roomReview } });
    return 200;
  });
}

export async function groundPilgrim(id: string) {
  const application = latestVisa(db, id);
  const [person] = await db.select({
    fullName: booking.fullName, firstName: booking.firstName, lastName: booking.lastName, title: booking.civility,
    dateOfBirth: booking.dateOfBirth, gender: booking.gender, nationality: booking.nationality,
    placeOfBirth: booking.placeOfBirth, maritalStatus: booking.maritalStatus, occupation: booking.occupation,
    ethnicGroup: booking.ethnicGroup, education: booking.levelOfStudy,
    email: booking.email, phone: booking.phone, city: booking.city, address: booking.address, country: booking.country,
    passportNumber: booking.passportNumber, issueDate: booking.passportIssueDate,
    passportExpiry: booking.passportExpiry, authority: booking.passportIssuingAuthority,
    visaNumber: sql<string | null>`coalesce(${application.visaNumber}, ${booking.visaNumber})`,
    father: booking.fathersName, mother: booking.mothersName, mahram: booking.mahramName,
    relationship: booking.mahramRelationship, mahramPassport: booking.mahramPassport,
    partner: booking.partner, underCover: booking.underCover, vaccination: booking.meningitisVaccineDate,
    previousUmrah: booking.previousUmrah, previousYear: booking.previousUmrahYear,
    emergencyName: booking.emergencyContactName, emergencyPhone: booking.emergencyContactPhone,
    emergencyRelationship: booking.emergencyContactRelationship, observation: booking.observation,
    packageId: booking.packageId, returnRoute: schedule.returnRoute,
    portrait: booking.profilePhotoUrl, scan: booking.passportCopyUrl,
  }).from(booking).leftJoin(application, eq(application.bookingId, booking.id))
    .leftJoin(schedule, eq(schedule.id, booking.packageDateId)).where(and(eligible, eq(booking.id, id)));
  if (!person) return null;
  const hotels = await db.select({ hotel: stays.hotel, city: stays.city }).from(stays).where(eq(stays.packageId, person.packageId));
  const { portrait, scan, ...profile } = person;
  return { ...profile, hotels, hasPortrait: portrait !== scan && !!privateDocumentKey(portrait, "photos") };
}

export async function groundDocument(id: string, kind: "visa" | "ticket" | "portrait") {
  const application = latestVisa(db, id);
  const [files] = await db.select({ portrait: booking.profilePhotoUrl, scan: booking.passportCopyUrl, visa: application.visaFile, ticket: application.ticketFile, direct: booking.ticketDocumentUrl })
    .from(booking).leftJoin(application, eq(application.bookingId, booking.id)).where(and(eligible, eq(booking.id, id)));
  if (kind === "portrait") return files && files.portrait !== files.scan && privateDocumentKey(files.portrait, "photos")
    ? files.portrait : null;
  return kind === "visa" ? files?.visa : files?.direct || files?.ticket;
}
