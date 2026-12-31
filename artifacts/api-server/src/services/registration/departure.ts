import { extractDepartureCity } from "./flightCity";
import { type db, packagesTable, packageDatesTable, bookingsTable as bookings } from "@workspace/db";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";

// Package departures are date-only values for the Nigerian departure city.
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });

type Trip = {
  name: string; departureDate: string; returnDate: string;
  flightRequired?: boolean; flightScheduleIds?: string[] | null;
};
export function explicitFlights(pkg: Trip) {
  return pkg.flightRequired || pkg.flightScheduleIds != null;
}

export function completeFlight(d: {
  outboundRoute?: string | null; returnRoute?: string | null; airline?: string | null; capacity?: number | null;
}) {
  return !!d.airline?.trim();
}

export function allowsFlight(pkg: Trip, flight: typeof packageDatesTable.$inferSelect) {
  return matchesTripWindow(pkg, flight) && (!explicitFlights(pkg) ||
    (pkg.flightRequired && !!pkg.flightScheduleIds?.includes(flight.id) && completeFlight(flight)));
}

// Flexible Umrah offers share the flight pool. A dated title such as
// "19th January Economy" promises a particular trip when it matches the
// structured departure. Never infer a date or a year from a title alone.
function fixedWindow(pkg: Trip) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pkg.departureDate) || !/^\d{4}-\d{2}-\d{2}$/.test(pkg.returnDate)) return false;
  const [, month, day] = pkg.departureDate.split("-").map(Number);
  const monthName = "january february march april may june july august september october november december".split(" ")[month - 1];
  return Array.from(pkg.name.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\b/gi))
    .some(([, d, m]) => Number(d) === day && m.toLowerCase() === monthName);
}

// The same window applies to explicitly linked flights and the shared pool.
// Undated offers retain the existing flexible choice of departures.
export function matchesTripWindow(pkg: Trip, flight: { outbound: string; returnDate: string }) {
  return (!explicitFlights(pkg) && !fixedWindow(pkg)) || (flight.outbound === pkg.departureDate && flight.returnDate === pkg.returnDate);
}

export function packageFlightScope(pkg: Trip & {id: string; type: string}) {
  const dates = packageDatesTable;
  if (explicitFlights(pkg)) return and(
    pkg.flightRequired ? inArray(dates.id, pkg.flightScheduleIds ?? []) : sql`false`,
    or(isNull(dates.packageId), eq(dates.packageId, pkg.id)),
    eq(dates.outbound, pkg.departureDate), eq(dates.returnDate, pkg.returnDate),
    sql`trim(${dates.airline}) <> ''`,
  );
  return and(
    or(eq(dates.packageId, pkg.id), pkg.type === "umrah" ? isNull(dates.packageId) : undefined),
    fixedWindow(pkg) ? and(eq(dates.outbound, pkg.departureDate), eq(dates.returnDate, pkg.returnDate)) : undefined,
  );
}

// Call after checking for an existing checkout, inside the booking transaction.
// Serialize reservations across packages sharing a flight. Count after acquiring
// the row lock so a waiting transaction sees the previous committed allocation.
export async function availableFlight(
  tx: Pick<typeof db, "select">,
  packageId: string,
  packageType: string,
  dateId: string,
  seats = 1,
) {
  const [flight] = await tx.select().from(packageDatesTable)
    .where(eq(packageDatesTable.id, dateId)).for("update");
  if (!(flight && flight.status === "open" &&
    flight.outbound >= calendar.format(new Date()) && flight.returnDate >= flight.outbound &&
    (flight.packageId === packageId || flight.packageId === null))) return false;
  const [pkg] = await tx.select({
    name: packagesTable.name, departureDate: packagesTable.departureDate, returnDate: packagesTable.returnDate,
    flightRequired: packagesTable.flightRequired, flightScheduleIds: packagesTable.flightScheduleIds,
  }).from(packagesTable).where(eq(packagesTable.id, packageId));
  if (!pkg || (!explicitFlights(pkg) && !flight.packageId && packageType !== "umrah") || !allowsFlight(pkg, flight)) return false;
  if (!await fitsDeparture(tx, dateId, flight.capacity, seats)) return false;
  return {
    outbound: flight.outbound,
    city: extractDepartureCity(flight.outboundRoute),
  };
}

export async function departureAvailable(...args: Parameters<typeof availableFlight>) {
  return Boolean(await availableFlight(...args));
}

async function fitsDeparture(tx: Pick<typeof db, "select">, dateId: string, capacity: number | null, seats: number) {
  if (capacity == null || seats <= 0) return true;
  const [row] = await tx.select({ used: sql<number>`coalesce(sum(${bookings.pilgrimCount}), 0)`.mapWith(Number) })
    .from(bookings).where(and(eq(bookings.packageDateId, dateId), eq(bookings.isArchived, false),
      ne(bookings.status, "cancelled")));
  return row.used + seats <= capacity;
}

// Historical bookings may legitimately be restored after travel. Check the
// allocation separately from new-sales rules, in a stable lock order.
export async function canRestoreSeats(tx: Pick<typeof db, "select">,
  rows: {packageDateId: string | null; pilgrimCount: number}[]) {
  const seats = new Map<string, number>();
  for (const row of rows) if (row.packageDateId)
    seats.set(row.packageDateId, (seats.get(row.packageDateId) ?? 0) + row.pilgrimCount);
  for (const id of [...seats.keys()].sort()) {
    const [flight] = await tx.select().from(packageDatesTable).where(eq(packageDatesTable.id, id)).for("update");
    if (!flight || !await fitsDeparture(tx, id, flight.capacity, seats.get(id)!)) return false;
  }
  return true;
}

export const unavailableDeparture = "This flight schedule is no longer available. Choose another departure.";
