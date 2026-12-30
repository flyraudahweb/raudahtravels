import { type db, packagesTable, packageDatesTable, bookingsTable as bookings } from "@workspace/db";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

// Package departures are date-only values for the Nigerian departure city.
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });

type Trip = { name: string; departureDate: string; returnDate: string };

// Flexible Umrah offers share the flight pool. A dated title such as
// "19th January Economy" promises a particular trip when it matches the
// structured departure. Never infer a date or a year from a title alone.
function fixedWindow(pkg: Trip) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pkg.departureDate) || !/^\d{4}-\d{2}-\d{2}$/.test(pkg.returnDate)) return false;
  const [, month, day] = pkg.departureDate.split("-").map(Number);
  const title = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\b/i.exec(pkg.name.trim());
  return !!title && Number(title[1]) === day &&
    title[2].toLowerCase() === "january february march april may june july august september october november december".split(" ")[month - 1];
}

export function matchesSharedFlight(pkg: Trip, flight: { outbound: string; returnDate: string }) {
  return !fixedWindow(pkg) || (flight.outbound === pkg.departureDate && flight.returnDate === pkg.returnDate);
}

export function sharedFlightScope(pkg: Trip) {
  return and(isNull(packageDatesTable.packageId), fixedWindow(pkg) ? and(
    eq(packageDatesTable.outbound, pkg.departureDate), eq(packageDatesTable.returnDate, pkg.returnDate),
  ) : undefined);
}

// Call after checking for an existing checkout, inside the booking transaction.
// Serialize reservations across packages sharing a flight. Count after acquiring
// the row lock so a waiting transaction sees the previous committed allocation.
export async function departureAvailable(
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
    (flight.packageId === packageId || (flight.packageId === null && packageType === "umrah")))) return false;
  if (flight.packageId === null) {
    const [pkg] = await tx.select({
      name: packagesTable.name, departureDate: packagesTable.departureDate, returnDate: packagesTable.returnDate,
    }).from(packagesTable).where(eq(packagesTable.id, packageId));
    if (!pkg || !matchesSharedFlight(pkg, flight)) return false;
  }
  return fitsDeparture(tx, dateId, flight.capacity, seats);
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
