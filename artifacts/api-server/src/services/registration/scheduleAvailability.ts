import { bookingsTable } from "@workspace/db/schema";
import { and, sql, eq, inArray, ne } from "drizzle-orm";
import type { DbExecutor } from "../payments/channelNotifications";

type Schedule = { id: string; capacity?: number | null };
type Package = {
  capacity: number;
  currentBookings: number;
  isActive: boolean;
  status: string;
};

// One grouped lookup, including shared Umrah departures. The package counter
// already includes held seats. Missing departure limits are never seat counts.
export async function scheduleAvailability(
  executor: DbExecutor,
  dates: Schedule[],
  mode: "registration" | "existing-booking" = "registration",
) {
  const ids = dates.filter((d) => Number(d.capacity) > 0).map((d) => d.id);
  const b = bookingsTable;
  const rows = ids.length
    ? await executor
        .select({ id: b.packageDateId, used: sql<number>`sum(${b.pilgrimCount})`.mapWith(Number) })
        .from(b)
        .where(
          and(
            inArray(b.packageDateId, ids),
            eq(b.isArchived, false),
            ne(b.status, "cancelled"),
          ),
        )
        .groupBy(b.packageDateId)
    : [];
  const used = new Map(rows.map((row) => [row.id, row.used]));
  return <T extends Schedule>(pkg: Package, date: T) => {
    if (mode === "registration" && (!pkg.isActive || pkg.status !== "active")) return date;
    // A null departure limit means no separate cap. An explicit zero is full.
    const remaining = mode === "registration" && pkg.capacity > 0 && Number.isInteger(pkg.currentBookings) && pkg.currentBookings >= 0
      ? Math.max(0, pkg.capacity - pkg.currentBookings)
      : Infinity;
    if (remaining === Infinity && date.capacity == null) return date;
    return {
      ...date,
      placesLeft:
        date.capacity == null
          ? remaining
          : Math.max(
              0,
              Math.min(remaining, date.capacity - (used.get(date.id) ?? 0)),
            ),
      placesScope: date.capacity == null ? "package" : "departure",
    };
  };
}
