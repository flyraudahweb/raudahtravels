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
const carrier = z.string().trim().min(2).max(80).regex(/\p{L}/u);
// A plain carrier keeps all existing routes from older editors. An explicit
// city identifies one departure without inventing a destination or capacity.
const origin = (route?: string | null) =>
  route?.split(/\s*[-–→>]+\s*/)[0]?.trim() ?? "";
const plan = z.object({
  flightRequired: z.boolean().optional(),
  packageAirlines: z
    .array(
      z.union([
        carrier,
        z
          .object({
            airline: carrier,
            departureCity: z
              .string()
              .trim()
              .max(60)
              .regex(/^(?:\p{L}[\p{L}\p{M} .'’]*\p{L})?$/u)
              .transform((city) => city.replace(/ +/g, " ")),
          })
          .strict(),
      ]),
    )
    .max(50)
    .optional(),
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
  (s || "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .toLowerCase();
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
      "Check the airline and departure city. Use a city name such as Kano, without a route or flight number.",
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
  let ids = flightScheduleIds ?? old?.flightScheduleIds ?? [];
  const names = input.data.packageAirlines;
  const additions: { airline: string; city: string }[] = [];
  if (names) {
    if (flightScheduleIds || newFlights.length)
      throw new FlightPlanError("Use either airlines or detailed schedules.");
    const wanted = names.map((row) =>
      typeof row === "string"
        ? { airline: row, city: undefined }
        : { airline: row.airline, city: row.departureCity },
    );
    if (
      wanted.some((f, i) =>
        wanted
          .slice(0, i)
          .some(
            (other) =>
              normal(other.airline) === normal(f.airline) &&
              (!f.city || !other.city || normal(f.city) === normal(other.city)),
          ),
      )
    )
      throw new FlightPlanError(
        "Choose a different departure city for each flight on the same airline.",
      );
    const current = ids.length
      ? await tx.select().from(d).where(inArray(d.id, ids))
      : [];
    const matches = (f: typeof d.$inferSelect, row: (typeof wanted)[number]) =>
      normal(f.airline) === normal(row.airline) &&
      (row.city === undefined ||
        normal(origin(f.outboundRoute)) === normal(row.city));
    const kept = current.filter(
      (f) =>
        f.outbound === pkg.departureDate &&
        f.returnDate === pkg.returnDate &&
        wanted.some((row) => matches(f, row)),
    );
    ids = kept.map((f) => f.id);
    for (const row of wanted) {
      if (!kept.some((f) => matches(f, row)))
        additions.push({ airline: row.airline, city: row.city || "" });
    }
  }
  const adding = newFlights.length + additions.length;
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
  if (!required && (air || mentions || ids.length || adding))
    throw new FlightPlanError(
      "This package lists flights. Attach a flight or remove the flight inclusion.",
    );
  if (ids.length + adding > 50)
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
    ((!ids.length && !adding) || pkg.departureDate < today.format(new Date()))
  )
    throw new FlightPlanError(
      "Add an airline and upcoming travel dates before publishing, or save a draft.",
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
        (published &&
          !old?.flightScheduleIds?.includes(row.id) &&
          (row.status !== "open" || row.capacity === 0)),
    )
  )
    throw new FlightPlanError(
      "Choose an available airline matching both package dates.",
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
  const simple = additions.map(({ airline, city }) => ({
    id: randomUUID(),
    packageId: pkg.id,
    airline,
    outbound: pkg.departureDate,
    returnDate: pkg.returnDate,
    outboundRoute: city || null,
    returnRoute: null,
    capacity: null,
  }));
  if (added.length) await tx.insert(d).values(added);
  if (simple.length) await tx.insert(d).values(simple);
  const all = [...existing, ...added, ...simple];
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
        "This airline already has reservations. Keep it on this package or move the affected bookings first.",
      );
  }
  if (
    published &&
    !adding &&
    !existing.some(
      (f) => f.status === "open" && (f.capacity == null || f.capacity > 0),
    )
  )
    throw new FlightPlanError("Choose an available airline before publishing.");
  return {
    flightRequired: true,
    flightScheduleIds: all.map((f) => f.id),
    airlines: [...new Set(all.map((f) => f.airline!))],
    ...(all.some((f) => f.outboundRoute) ||
    names?.some((f) => typeof f !== "string")
      ? {
          departureCities: [
            ...new Set(
              all.flatMap((f) =>
                f.outboundRoute ? [origin(f.outboundRoute)] : [],
              ),
            ),
          ],
        }
      : {}),
  };
}

// A closed or full departure still carries its existing passengers. Preserve
// valid pre-migration assignments even if the package is not open for new sales.
export function flightReviewRequired() {
  return sql<boolean>`exists (
    select 1 from packages fp
    where fp.id = ${b.packageId} and fp.flight_required
      and not exists (
        select 1 from package_dates fd
        where fd.id = ${b.packageDateId}
          and (fd.package_id is null or fd.package_id = fp.id)
          and fd.outbound::text = fp.departure_date
          and fd.return_date::text = fp.return_date
          and trim(fd.airline) <> ''
      )
  )`;
}

export async function awaitingFlight(
  tx: Pick<typeof db, "select">,
  booking: { id: string },
) {
  const [row] = await tx
    .select({ blocked: flightReviewRequired() })
    .from(b)
    .where(eq(b.id, booking.id));
  return !row || row.blocked;
}

// Filter before pagination so an unavailable package cannot displace another offer.
export function flightOnSale(seats = 1) {
  return sql`(not ${p.flightRequired} or exists (
    select 1 from package_dates f
    where f.id = any(${p.flightScheduleIds})
      and (f.package_id is null or f.package_id = ${p.id})
      and f.outbound::text = ${p.departureDate} and f.return_date::text = ${p.returnDate}
      and f.status='open' and f.outbound >= (now() at time zone 'Africa/Lagos')::date
      and trim(f.airline) <> ''
      and (f.capacity is null or f.capacity >= ${seats} + (select coalesce(sum(r.pilgrim_count),0) from bookings r
        where r.package_date_id=f.id and not r.is_archived and r.status <> 'cancelled'))
  ))`;
}
