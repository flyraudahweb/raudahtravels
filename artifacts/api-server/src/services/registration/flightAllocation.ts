import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import {
  db,
  bookingsTable as b,
  packagesTable as p,
  packageDatesTable as d,
  userActivityTable,
} from "@workspace/db";
import { z } from "zod";
import {
  departureAvailable,
  packageFlightScope,
  unavailableDeparture,
} from "./departure";
import { scheduleAvailability } from "./scheduleAvailability";
import { FlightPlanError } from "./packageFlights";

const live = and(
  eq(b.isArchived, false),
  inArray(b.status, ["pending", "confirmed"]),
);
const fields = {
  id: b.id,
  ref: b.reference,
  parent: b.parentBookingId,
  packageId: b.packageId,
  flight: b.packageDateId,
  count: b.pilgrimCount,
  city: b.departureCity,
  status: b.status,
  expiry: b.capacityHoldExpiresAt,
  agent: b.agentId,
  user: b.userId,
  staff: b.registeredByStaffId,
};
type Member = Pick<typeof b.$inferSelect, "id" | "packageId" | "status"> & {
  ref: string | null;
  parent: string | null;
  flight: string | null;
  city: string | null;
  count: number;
  expiry: Date | null;
  agent: string | null;
  user: string | null;
  staff: string | null;
};
function groups(rows: Member[]) {
  const families = new Map<string, Member[]>();
  for (const m of rows) {
    const id = m.parent || m.id;
    if (!families.has(id)) families.set(id, []);
    families.get(id)!.push(m);
  }
  return [...families].flatMap(([id, members]) => {
    const head = members.find((m) => m.id === id);
    if (
      !head ||
      members.some(
        (m) =>
          m.flight ||
          m.packageId !== head.packageId ||
          m.agent !== head.agent ||
          (m.id !== id &&
            !head.agent &&
            m.user !== head.user &&
            (!head.staff || head.staff !== m.staff)) ||
          (m.status === "pending" &&
            m.expiry &&
            m.expiry.getTime() <= Date.now()),
      )
    )
      return [];
    const cities = [
      ...new Set(
        members.map((m) => m.city?.trim().toLowerCase()).filter(Boolean),
      ),
    ];
    if (cities.length > 1) return [];
    return [
      {
        id,
        reference: head.ref || id,
        city: cities[0] || "",
        seats: members.reduce((n, m) => n + m.count, 0),
        members: members.map((m) => m.id).sort(),
      },
    ];
  });
}

export async function previewAllocation(packageId: string) {
  const pkg = await db.query.packagesTable.findFirst({
    where: eq(p.id, packageId),
  });
  if (!pkg || !pkg.flightRequired || pkg.status === "archived")
    throw new FlightPlanError("Select a package with confirmed flights.");
  const today = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Africa/Lagos",
  }).format(new Date());
  const flights = await db
    .select()
    .from(d)
    .where(
      and(
        packageFlightScope(pkg),
        eq(d.status, "open"),
        eq(d.outbound, pkg.departureDate),
      ),
    );
  const places = await scheduleAvailability(db, flights, "existing-booking");
  const rows = await db
    .select(fields)
    .from(b)
    .where(and(eq(b.packageId, packageId), live))
    .orderBy(b.createdAt, b.id);
  return {
    groups: groups(rows),
    flights: flights
      .filter((f) => f.outbound >= today)
      .map((f) => places(pkg, f)),
  };
}

export const allocationInput = z.object({
  flight: z.string().min(1).max(128),
  groups: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        seats: z.number().int().positive(),
        city: z.string().max(200),
        members: z.array(z.string().min(1).max(128)).min(1).max(500),
      }),
    )
    .min(1)
    .max(500),
});

export async function allocateFlight(
  packageId: string,
  actor: string,
  input: z.infer<typeof allocationInput>,
) {
  const stale =
    "One or more bookings changed. Refresh the list and review the groups again.";
  const ids = input.groups.map((g) => g.id);
  if (new Set(ids).size !== ids.length) throw new FlightPlanError(stale);
  return db.transaction(async (tx) => {
    // Same lock order as individual registration changes. No partial group writes.
    const heads = await tx
      .select(fields)
      .from(b)
      .where(
        and(
          live,
          eq(b.packageId, packageId),
          inArray(b.id, ids),
          isNull(b.parentBookingId),
        ),
      )
      .orderBy(b.id)
      .for("update");
    if (heads.length !== ids.length) throw new FlightPlanError(stale);
    const children = await tx
      .select(fields)
      .from(b)
      .where(and(live, inArray(b.parentBookingId, ids)))
      .orderBy(b.id)
      .for("update");
    const current = new Map(
      groups([...heads, ...children]).map((g) => [g.id, g]),
    );
    for (const requested of input.groups) {
      const actual = current.get(requested.id);
      if (
        !actual ||
        requested.seats !== actual.seats ||
        requested.city !== actual.city ||
        JSON.stringify(requested.members) !== JSON.stringify(actual.members)
      )
        throw new FlightPlanError(stale);
    }
    const [pkg] = await tx
      .select()
      .from(p)
      .where(eq(p.id, packageId))
      .for("update");
    const seats = input.groups.reduce((sum, g) => sum + g.seats, 0);
    if (
      !pkg?.flightRequired ||
      pkg.status === "archived" ||
      !(await departureAvailable(tx, packageId, pkg.type, input.flight, seats))
    )
      throw new FlightPlanError(
        "Check remaining seats and dates. " + unavailableDeparture,
      );
    const [flight] = await tx.select().from(d).where(eq(d.id, input.flight));
    const origin = flight.outboundRoute
      ?.split(/\s*[-–→]\s*/)[0]
      .trim()
      .toLowerCase();
    if (origin && input.groups.some((g) => g.city && g.city !== origin))
      throw new FlightPlanError(
        "Choose groups departing from the selected city.",
      );
    const updated = await tx
      .update(b)
      .set({ packageDateId: input.flight, updatedAt: new Date() })
      .where(
        and(
          eq(b.packageId, packageId),
          isNull(b.packageDateId),
          or(inArray(b.id, ids), inArray(b.parentBookingId, ids)),
          live,
        ),
      )
      .returning({ id: b.id });
    if (updated.length !== heads.length + children.length)
      throw new FlightPlanError(stale);
    const batch = randomUUID();
    await tx.insert(userActivityTable).values(
      heads.map((head) => ({
        id: randomUUID(),
        userId: actor,
        eventType: "flight_assigned",
        bookingId: head.id,
        metadata: {
          batch,
          packageId,
          packageDateId: input.flight,
          seats: current.get(head.id)!.seats,
        },
      })),
    );
    return { groups: heads.length, seats, batch };
  });
}
