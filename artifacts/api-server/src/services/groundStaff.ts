import { bookingsTable as booking, db, packageDatesTable as schedule, packagesTable as pkg } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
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

export async function groundStaffRoster() {
  const rows = await db.select({
    id: booking.id, reference: booking.reference, tag: booking.idNumber,
    fullName: booking.fullName, firstName: booking.firstName, lastName: booking.lastName,
    kind: booking.pilgrimType, count: booking.pilgrimCount, parentId: booking.parentBookingId,
    packageId: pkg.id, packageName: pkg.name, category: pkg.category, type: pkg.type,
    departure: sql<string>`coalesce(${schedule.outbound}::text, ${pkg.departureDate})`,
    returnDate: sql<string>`coalesce(${schedule.returnDate}::text, ${pkg.returnDate})`,
    city: booking.departureCity, route: schedule.outboundRoute, airline: schedule.airline,
    room: booking.roomPreference, request: booking.specialRequests, addons: booking.specialRequestAddons,
    legacy: sql<string | null>`case when ${booking.specialRequests} is null then ${booking.pilgrimDetails} end`,
  }).from(booking)
    .innerJoin(pkg, eq(booking.packageId, pkg.id))
    .leftJoin(schedule, eq(booking.packageDateId, schedule.id))
    .where(and(eq(booking.status, "confirmed"), eq(booking.isArchived, false)));

  const roster = rows.map(({ fullName, firstName, lastName, legacy, request, addons, ...row }) => ({
    ...row,
    name: fullName?.trim() || [firstName, lastName].filter(Boolean).join(" ") || "Name missing",
    request: request?.trim() ?? legacyRequest(legacy),
    addons: parseBookingSpecialRequestSnapshots(addons).map(({ id, name, category }) => ({ id, name, category })),
  }));
  const byId = new Map(roster.map(row => [row.id, row]));
  return roster.map(({ parentId, ...row }) => {
    const lead = parentId && byId.get(parentId);
    return {
      ...row,
      lead: lead && lead.packageId === row.packageId ? {
        name: lead.name, reference: lead.reference, tag: lead.tag, room: lead.room,
        request: lead.request, addons: lead.addons,
      } : null,
    };
  });
}
