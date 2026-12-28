import { type db, packageDatesTable, bookingsTable as bookings } from "@workspace/db";
import { and, eq, ne, sql } from "drizzle-orm";

// Package departures are date-only values for the Nigerian departure city.
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });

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
