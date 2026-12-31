import { randomUUID } from "node:crypto";
import {
  db,
  bookingsTable as b,
  packageDatesTable as d,
  packagesTable as p,
} from "@workspace/db";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { allowsFlight } from "./departure";

type Tx = Pick<typeof db, "select" | "insert" | "execute">;
type Package = typeof p.$inferSelect;
const route = z
  .string()
  .trim()
  .min(3)
  .max(100)
  .refine((v) => {
    const parts = v.split(/\s*[-–→]\s*/);
    return (
      parts.length >= 2 &&
      parts.every((item) => /[a-z]/i.test(item)) &&
      parts[0].toLowerCase() !== parts.at(-1)?.toLowerCase()
    );
  });
const plan = z.object({
  flightRequired: z.boolean().optional(),
  flightScheduleIds: z.array(z.string().min(1).max(128)).max(50).optional(),
  newFlights: z
    .array(
      z.object({
        airline: z.string().trim().min(2).max(80),
        flightNumber: z.string().trim().max(24).optional(),
        outboundRoute: route,
        returnRoute: route,
        capacity: z.number().int().positive().max(100000),
      }),
    )
    .max(12)
    .default([]),
});
export class FlightPlanError extends Error {}
const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });
const normal = (s?: string | null) =>
  (s || "").replace(/[^a-z0-9]/gi, "").toLowerCase();
type Itinerary = Pick<
  typeof d.$inferSelect,
  "airline" | "flightNumber" | "outboundRoute" | "returnRoute"
>;
export function sameFlight(a: Itinerary, b: Itinerary) {
  if (normal(a.airline) !== normal(b.airline)) return false;
  const left = normal(a.flightNumber),
    right = normal(b.flightNumber);
  if (left && right) return left === right;
  return (
    normal(a.outboundRoute) === normal(b.outboundRoute) &&
    normal(a.returnRoute) === normal(b.returnRoute)
  );
}

export async function saveFlightPlan(
  tx: Tx,
  body: unknown,
  pkg: Pick<
    Package,
    | "id"
    | "type"
    | "inclusions"
    | "departureDate"
    | "returnDate"
    | "status"
    | "isActive"
  >,
  old?: Package,
) {
  const input = plan.safeParse(body);
  if (!input.success)
    throw new FlightPlanError(
      "Check the airline, both routes (e.g. Kano–Jeddah) and positive seat count.",
    );
  const { flightRequired, flightScheduleIds, newFlights } = input.data;
  const published = pkg.isActive && pkg.status === "active";
  const ticket = pkg.type.includes("ticket");
  const air = ticket || ["umrah", "hajj"].includes(pkg.type);
  if (
    !Array.isArray(pkg.inclusions) ||
    pkg.inclusions.some((v) => typeof v !== "string")
  )
    throw new FlightPlanError("Check package inclusions.");
  const mentions = pkg.inclusions.some((item) => /\bflights?\b/i.test(item));
  const required =
    flightRequired ??
    (old?.flightScheduleIds != null ? old.flightRequired : air || mentions);
  const ids = flightScheduleIds ?? old?.flightScheduleIds ?? [];
  if (
    typeof pkg.departureDate !== "string" ||
    typeof pkg.returnDate !== "string" ||
    ![pkg.departureDate, pkg.returnDate].every(
      (v) =>
        /^\d{4}-\d{2}-\d{2}$/.test(v) &&
        Number.isFinite(Date.parse(v)) &&
        new Date(v).toISOString().slice(0, 10) === v,
    ) ||
    pkg.departureDate > pkg.returnDate
  )
    throw new FlightPlanError("Check the departure and return dates.");
  if (required && !air)
    throw new FlightPlanError(
      "Select a package type that includes travel by air.",
    );
  if (!required && (air || mentions || ids.length || newFlights.length))
    throw new FlightPlanError(
      "This package lists flights. Attach a flight or remove the flight inclusion.",
    );
  if (ids.length + newFlights.length > 50)
    throw new FlightPlanError("Attach up to 50 flights per package.");
  if (new Set(ids).size !== ids.length)
    throw new FlightPlanError("Choose each flight only once.");
  if (
    old &&
    (old.departureDate !== pkg.departureDate ||
      old.returnDate !== pkg.returnDate ||
      (old.flightRequired && !required))
  ) {
    const [booked] = await tx
      .select({ id: b.id })
      .from(b)
      .where(
        and(
          eq(b.packageId, pkg.id),
          eq(b.isArchived, false),
          ne(b.status, "cancelled"),
        ),
      )
      .limit(1);
    if (booked)
      throw new FlightPlanError(
        "Existing bookings use this trip. Create a separate package for a different date or flight policy.",
      );
  }
  if (!required)
    return {
      flightRequired: false,
      flightScheduleIds: [] as string[],
      airlines: [] as string[],
    };
  if (
    published &&
    ((!ids.length && !newFlights.length) ||
      pkg.departureDate < today.format(new Date()))
  )
    throw new FlightPlanError(
      "Attach an upcoming confirmed flight before publishing, or save a draft.",
    );

  if (newFlights.length) {
    // Two editors creating the same flight must share one inventory record.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${"schedule:" + pkg.departureDate}))`,
    );
  }
  const existing = ids.length
    ? await tx
        .select()
        .from(d)
        .where(inArray(d.id, ids))
        .orderBy(d.id)
        .for("update")
    : [];
  if (
    existing.length !== ids.length ||
    existing.some(
      (row) =>
        (row.packageId && row.packageId !== pkg.id) ||
        !allowsFlight(
          { ...pkg, name: "", flightRequired: true, flightScheduleIds: ids },
          row,
        ) ||
        !route.safeParse(row.outboundRoute).success ||
        !route.safeParse(row.returnRoute).success ||
        (published &&
          !old?.flightScheduleIds?.includes(row.id) &&
          (row.status !== "open" || !row.capacity)),
    )
  )
    throw new FlightPlanError(
      "Choose open flights with matching dates, a route, airline and seats.",
    );
  const seen: Itinerary[] = [...existing];
  if (
    seen.some((f, i) => seen.slice(0, i).some((other) => sameFlight(f, other)))
  )
    throw new FlightPlanError(
      "Duplicate flight. Use flight numbers to distinguish different departures.",
    );
  if (newFlights.length) {
    const global = await tx
      .select()
      .from(d)
      .where(
        and(
          eq(d.outbound, pkg.departureDate),
          eq(d.returnDate, pkg.returnDate),
          isNull(d.packageId),
          eq(d.status, "open"),
        ),
      );
    seen.push(...global);
  }
  const added = newFlights.map((f) => {
    const row = {
      ...f,
      id: randomUUID(),
      outboundRoute: f.outboundRoute.replace(/\s*[-–→]\s*/g, "-"),
      returnRoute: f.returnRoute.replace(/\s*[-–→]\s*/g, "-"),
      flightNumber: f.flightNumber?.toUpperCase() || null,
      outbound: pkg.departureDate,
      returnDate: pkg.returnDate,
    };
    if (seen.some((other) => sameFlight(other, row)))
      throw new FlightPlanError(
        "This flight already exists. Select it from the list or enter a distinct flight number.",
      );
    seen.push(row);
    return row;
  });
  if (added.length) await tx.insert(d).values(added);
  const all = [...existing, ...added];
  if (old && old.flightScheduleIds?.some((id) => !ids.includes(id))) {
    const [bound] = await tx
      .select({ id: b.id })
      .from(b)
      .where(
        and(
          eq(b.packageId, old.id),
          eq(b.isArchived, false),
          ne(b.status, "cancelled"),
          inArray(
            b.packageDateId,
            old.flightScheduleIds.filter((id) => !ids.includes(id)),
          ),
        ),
      )
      .limit(1);
    if (bound)
      throw new FlightPlanError(
        "This flight has reservations. Keep it attached and close new sales in Flight Schedules.",
      );
  }
  if (
    published &&
    !added.length &&
    !existing.some((f) => f.status === "open" && Number(f.capacity) > 0)
  )
    throw new FlightPlanError(
      "Attach an open flight with seats before publishing.",
    );
  return {
    flightRequired: true,
    flightScheduleIds: all.map((f) => f.id),
    airlines: [...new Set(all.map((f) => f.airline!))],
    departureCities: [
      ...new Set(all.map((f) => f.outboundRoute!.split(/\s*[-–→]\s*/)[0])),
    ],
  };
}

// A flight that is full or closed for further sales can still carry a passenger already booked on it.
export async function awaitingFlight(
  tx: Pick<typeof db, "select">,
  booking: { packageId: string; packageDateId: string | null },
) {
  if (booking.packageDateId) return false;
  const [pkg] = await tx
    .select({ required: p.flightRequired })
    .from(p)
    .where(eq(p.id, booking.packageId));
  return !!pkg?.required;
}

// Filter before pagination so an unavailable package cannot displace another offer.
export function flightOnSale(seats = 1) {
  return sql`(not ${p.flightRequired} or exists (
    select 1 from package_dates f
    where f.id = any(${p.flightScheduleIds})
      and (f.package_id is null or f.package_id = ${p.id})
      and f.outbound::text = ${p.departureDate} and f.return_date::text = ${p.returnDate}
      and f.status='open' and f.outbound >= (now() at time zone 'Africa/Lagos')::date
      and trim(f.airline) <> '' and trim(f.outbound_route) <> '' and trim(f.return_route) <> ''
      and f.capacity >= ${seats} + (select coalesce(sum(r.pilgrim_count),0) from bookings r
        where r.package_date_id=f.id and not r.is_archived and r.status <> 'cancelled')
  ))`;
}
