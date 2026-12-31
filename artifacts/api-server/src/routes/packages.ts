import { sameFlight, flightOnSale, FlightPlanError, saveFlightPlan } from "../services/registration/packageFlights";
import { allowsFlight, matchesTripWindow, packageFlightScope } from "../services/registration/departure";
import { isListedPackage, isRegistrationClosed } from "../lib/packagePublication";
import { invalidatePublicCatalogue } from "../services/publicSite";
import { scheduleAvailability } from "../services/registration/scheduleAvailability";
import { Router, type Request, type Response, type NextFunction } from "express";
import { db, packagesTable, packageDatesTable, bookingsTable } from "@workspace/db";
import { getAuth } from "@clerk/express";
import { eq, and, sql, desc, asc, gte, inArray, isNull, or } from "drizzle-orm";
import { randomUUID } from "crypto";
import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";
import { validatePackagePricingOverrides } from "../services/registration/pricing";

const router = Router();

const VALID_PACKAGE_TYPES = new Set([
  "hajj",
  "umrah",
  "visa_only",
  "ticket_only",
  "accommodation_only",
  "visa_ticket",
  "visa_accommodation",
  "accommodation_ticket",
]);
const VALID_PACKAGE_CATEGORIES = new Set(["premium", "standard", "budget"]);
const VALID_PACKAGE_STATUSES = new Set(["active", "draft", "archived"]);
const VALID_PACKAGE_DATE_STATUSES = new Set(["open", "closed"]);

const lagosCalendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });
const lagosToday = () => lagosCalendar.format(new Date());

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parsePagination(
  rawLimit: string | undefined,
  rawOffset: string | undefined,
  defaultLimit = 100,
) {
  const parsedLimit = Number.parseInt(rawLimit ?? "", 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 200)
    : Math.min(defaultLimit, 200);
  const parsedOffset = Number.parseInt(rawOffset ?? "", 10);
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;
  return { limit, offset };
}

// SECURITY FIX #4: Admin guard for package mutation routes.
// Read endpoints (GET) remain public for the landing page.
async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await activeBookingProfile(clerkUserId);
  if (!profile || !(await hasStaffGrant(profile, "packages"))) {
    return res.status(403).json({ error: "Packages admin access required" });
  }
  return next();
}

function validateNonNegativeNumber(
  value: unknown,
  field: string,
  options: { integer?: boolean; required?: boolean } = {},
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null || value === "") {
    if (options.required) {
      return { ok: false, error: `${field} must be a finite non-negative number` };
    }
    return { ok: true, value: undefined };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || (options.integer && !Number.isInteger(num))) {
    return {
      ok: false,
      error: `${field} must be a finite non-negative ${options.integer ? "integer" : "number"}`,
    };
  }
  return { ok: true, value: num };
}

async function canReadInventory(req: Request) {
  const { userId } = getAuth(req);
  if (!userId) return false;
  const profile = await activeBookingProfile(userId);
  return !!profile && hasStaffGrant(profile, "packages", "agents", "id_tags", "visa_management", "pilgrims");
}

function toPackageResponse(p: any) {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    category: p.category,
    season: p.season ?? null,
    year: p.year ?? null,
    currency: p.currency ?? "NGN",
    description: p.description,
    price: Number(p.price),
    agentDiscount: Number(p.agentDiscount),
    depositAllowed: p.depositAllowed,
    depositAmount: Number(p.depositAmount),
    minimumDeposit: p.minimumDeposit ? Number(p.minimumDeposit) : null,
    duration: p.duration ?? null,
    durationDays: p.durationDays,
    departureDate: p.departureDate,
    returnDate: p.returnDate,
    departureCities: p.departureCities,
    airlines: p.airlines,
    capacity: p.capacity,
    maxCapacity: p.maxCapacity,
    currentBookings: p.currentBookings,
    inclusions: p.inclusions,
    imageUrl: p.imageUrl,
    status: p.status,
    isActive: p.isActive,
    featured: p.featured,
    isFeatured: p.isFeatured,
    starRating: p.starRating,
    countdownEnabled: p.countdownEnabled,
    countdownExpiry: p.countdownExpiry ?? null,
    countdownAction: p.countdownAction ?? "disable",
    flightScheduleIds: p.flightScheduleIds, flightRequired: p.flightRequired,
    isRegistrationClosed: isRegistrationClosed(p) || (p.flightRequired && !p.packageDates?.some((d: any) => d.placesLeft !== 0)),
    pricingOverrides: p.pricingOverrides ?? {},
    createdAt: p.createdAt,
    packageDates: p.packageDates ?? [],
  };
}

function sortOpenDates<T extends { id: string; outbound: string }>(dates: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const d of dates) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    unique.push(d);
  }
  return unique.sort((a, b) => a.outbound.localeCompare(b.outbound));
}

router.get("/packages", async (req, res) => {
  try {
    const { type, available, status, limit, offset } = req.query as Record<string, string>;
    const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 100);

    if (type && type !== "all" && !VALID_PACKAGE_TYPES.has(type)) {
      return res.status(400).json({ error: "Invalid package type" });
    }
    if (status && status !== "all" && !VALID_PACKAGE_STATUSES.has(status)) {
      return res.status(400).json({ error: "Invalid package status" });
    }

    res.set("Cache-Control", "private, no-store");
    const publicOnly = available === "true" || status === "active" || !(await canReadInventory(req));
    const conditions = [];
    if (type && type !== "all") conditions.push(eq(packagesTable.type, type as any));
    if (publicOnly) {
      conditions.push(flightOnSale());
      conditions.push(eq(packagesTable.isActive, true));
      conditions.push(eq(packagesTable.status, "active"));
    }
    if (status && status !== "all") conditions.push(eq(packagesTable.status, status as any));

    const whereClause = conditions.length ? and(...conditions) : undefined;

    let packages: (typeof packagesTable.$inferSelect)[];
    let totalCount: number;

    if (publicOnly) {
      const matching = await db.query.packagesTable.findMany({
        where: whereClause,
        orderBy: [desc(packagesTable.createdAt), asc(packagesTable.id)],
      });
      // For public listings, hide packages whose countdown expired AND action is to disable/hide.
      // Packages with countdownAction "show_closed_badge" or "both" stay visible with a "Registration Closed" indicator.
      const visible = matching.filter(isListedPackage);
      totalCount = visible.length;
      packages = visible.slice(safeOffset, safeOffset + safeLimit);
    } else {
      const [rows, [{ count }]] = await Promise.all([
        db.query.packagesTable.findMany({
          where: whereClause,
          limit: safeLimit,
          offset: safeOffset,
          orderBy: [desc(packagesTable.createdAt), asc(packagesTable.id)],
        }),
        db.select({ count: sql<number>`count(*)::int` }).from(packagesTable).where(whereClause),
      ]);
      packages = rows;
      totalCount = Number(count ?? 0);
    }

    const today = lagosToday();
    const packageIds = packages.map((p) => p.id);
    const hasUmrah = packages.some((p) => p.type === "umrah" || p.flightRequired);

    const openDates = packageIds.length > 0
      ? await db.query.packageDatesTable.findMany({
          where: and(
            eq(packageDatesTable.status, "open"),
            gte(packageDatesTable.outbound, today),
            sql`${packageDatesTable.returnDate} >= ${packageDatesTable.outbound}`,
            hasUmrah
              ? or(inArray(packageDatesTable.packageId, packageIds), isNull(packageDatesTable.packageId))
              : inArray(packageDatesTable.packageId, packageIds),
          ),
          orderBy: asc(packageDatesTable.outbound),
        })
      : [];

    const withPlaces = await scheduleAvailability(db, openDates);
    const globalDates = openDates.filter((d) => d.packageId === null);
    const specificByPackage = new Map<string, (typeof packageDatesTable.$inferSelect)[]>();
    for (const d of openDates) {
      if (!d.packageId) continue;
      const list = specificByPackage.get(d.packageId) ?? [];
      list.push(d);
      specificByPackage.set(d.packageId, list);
    }

    const mapped = packages.map((p) => {
      const specific = (specificByPackage.get(p.id) ?? []).filter(date => allowsFlight(p, date));
      const combined = p.type === "umrah" || p.flightRequired
        ? [...specific, ...globalDates.filter(date => allowsFlight(p, date))] : specific;
      return toPackageResponse({
        ...p,
        packageDates: sortOpenDates(combined).map(date => withPlaces(p, date)),
      });
    });

    return res.json({ packages: mapped, total: totalCount });
  } catch (err) {
    console.error("Packages list error:", err);
    return res.status(500).json({ error: "Failed to load packages" });
  }
});

router.get("/packages/stats", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const inventory = await canReadInventory(req);
  const rows = await db.query.packagesTable.findMany({where: inventory ? undefined : flightOnSale()});
  const all = inventory ? rows : rows.filter(isListedPackage);
  return res.json({
    totalPackages: all.length,
    hajjCount: all.filter((p) => p.type === "hajj").length,
    umrahCount: all.filter((p) => p.type === "umrah").length,
    availablePackages: all.filter((p) => p.isActive && p.status === "active" && !isRegistrationClosed(p) && (p.capacity <= 0 || p.currentBookings < p.capacity)).length,
    soldOutPackages: all.filter((p) => p.capacity > 0 && p.currentBookings >= p.capacity).length,
  });
});

router.get("/packages/:id", async (req, res) => {
  const pkg = await db.query.packagesTable.findFirst({
    where: eq(packagesTable.id, req.params.id),
  });
  res.set("Cache-Control", "private, no-store");
  if (!pkg || !isListedPackage(pkg)) return res.status(404).json({ error: "Package not found" });

  return res.json(toPackageResponse(await withOpenFlights(db,pkg)));
});

// Keep airline choices and availability identical on reads and immediately after saving.
async function withOpenFlights(
  executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0],
  pkg: typeof packagesTable.$inferSelect,
) {
  const today = lagosToday();
  const scopeFilter = packageFlightScope(pkg);

  const openDates = await executor.query.packageDatesTable.findMany({
    where: and(
      eq(packageDatesTable.status, "open"),
      gte(packageDatesTable.outbound, today),
      sql`${packageDatesTable.returnDate} >= ${packageDatesTable.outbound}`,
      scopeFilter,
    ),
    orderBy: asc(packageDatesTable.outbound),
  });

  const withPlaces = await scheduleAvailability(executor, openDates);
  return {
    ...pkg,
    packageDates: sortOpenDates(openDates).map(date => withPlaces(pkg, date)),
  };
}

// === GLOBAL & PACKAGE-SPECIFIC PACKAGE DATES ENDPOINTS ===

router.get("/package-dates", async (req, res) => {
  const { openOnly, packageId } = req.query as Record<string, string>;
  const conditions = [];
  if (req.query.inventory === "true") {
    if (!await canReadInventory(req)) return res.status(403).json({error:"Package management access required."});
    res.set("Cache-Control","private, no-store");
    const {outbound,returnDate,forPackage} = req.query;
    if(typeof outbound!=="string" || typeof returnDate!=="string" || !isValidIsoDate(outbound) || !isValidIsoDate(returnDate))
      return res.status(400).json({error:"Check travel dates."});
    const d=packageDatesTable;
    const rows=await db.select().from(d).where(and(eq(d.outbound,outbound),eq(d.returnDate,returnDate),
      or(isNull(d.packageId),typeof forPackage==="string" && forPackage ? eq(d.packageId,forPackage):undefined))).orderBy(d.airline,d.id);
    const places=await scheduleAvailability(db,rows,"existing-booking");
    return res.json({dates:rows.map(row=>places({isActive:true,capacity:0,currentBookings:0,status:"active"},row))});
  }

  if (packageId) {
    res.set("Cache-Control", "private, no-store");
    if (typeof packageId !== "string") return res.status(400).json({ error: "Invalid packageId" });
    const pkg = await db.query.packagesTable.findFirst({ where: eq(packagesTable.id, packageId) });
    if (!pkg || (!isListedPackage(pkg) && !(await canReadInventory(req)))) {
      return res.status(404).json({ error: "Package not found" });
    }
    if (openOnly !== "true" || !pkg.flightRequired) conditions.push(eq(packageDatesTable.packageId, packageId));
    if (openOnly === "true") conditions.push(packageFlightScope(pkg));
  } else {
    conditions.push(isNull(packageDatesTable.packageId));
  }

  if (openOnly === "true") {
    const today = lagosToday();
    conditions.push(eq(packageDatesTable.status, "open"));
    conditions.push(gte(packageDatesTable.outbound, today));
    conditions.push(sql`${packageDatesTable.returnDate} >= ${packageDatesTable.outbound}`);
  }

  const dates = await db.query.packageDatesTable.findMany({
    where: and(...conditions),
    orderBy: asc(packageDatesTable.outbound),
  });
  return res.json({ dates });
});

router.post("/package-dates", requireAdmin as any, async (req, res) => {
  const {
    packageId, outbound, outboundRoute, returnDate, returnRoute,
    airline, flightNumber, islamicDate, islamicReturnDate, capacity, status,
  } = req.body ?? {};

  if (!isValidIsoDate(outbound)) {
    return res.status(400).json({ error: "outbound must be a valid YYYY-MM-DD date" });
  }
  if (!isValidIsoDate(returnDate)) {
    return res.status(400).json({ error: "returnDate must be a valid YYYY-MM-DD date" });
  }
  if (returnDate < outbound) {
    return res.status(400).json({ error: "returnDate must be on or after outbound date" });
  }
  if (status !== undefined && !VALID_PACKAGE_DATE_STATUSES.has(status)) {
    return res.status(400).json({ error: "status must be 'open' or 'closed'" });
  }
  const capacityVal = validateNonNegativeNumber(capacity, "capacity", { integer: true });
  if (!capacityVal.ok) return res.status(400).json({ error: capacityVal.error });

  let resolvedPackageId: string | null = null;
  if (packageId !== undefined && packageId !== null && packageId !== "") {
    if (typeof packageId !== "string") {
      return res.status(400).json({ error: "Invalid packageId" });
    }
    const pkg = await db.query.packagesTable.findFirst({
      where: eq(packagesTable.id, packageId),
      columns: { id: true, name: true, departureDate: true, returnDate: true, flightRequired:true, flightScheduleIds:true },
    });
    if (!pkg) return res.status(404).json({ error: "Package not found" });
    if (!matchesTripWindow(pkg, { outbound, returnDate }))
      return res.status(400).json({ error: "Departure and return must match this dated package." });
    resolvedPackageId = pkg.id;
  }

  const values = {
    id: randomUUID(),
    packageId: resolvedPackageId,
    outbound,
    outboundRoute: outboundRoute ?? null,
    returnDate,
    returnRoute: returnRoute ?? null,
    airline: airline ?? null,
    flightNumber: typeof flightNumber === "string" ? flightNumber.trim().toUpperCase().slice(0,24) : null,
    islamicDate: islamicDate ?? null,
    islamicReturnDate: islamicReturnDate ?? null,
    ...(capacityVal.value !== undefined ? { capacity: capacityVal.value } : {}),
    status: status ?? "open",
  };
  if ([airline, outboundRoute, returnRoute, flightNumber].some(v=>v!=null && typeof v!=="string"))
    return res.status(400).json({error:"Use text for the airline, number and routes."});
  const newDate = await db.transaction(async tx=>{
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"schedule:"+outbound}))`);
    const d=packageDatesTable;
    const existing=await tx.select().from(d).where(and(eq(d.outbound,outbound),eq(d.returnDate,returnDate),eq(d.status,"open")));
    if (existing.some(row=>row.packageId===resolvedPackageId && sameFlight(row,values))) return null;
    const [saved]=await tx.insert(d).values(values).returning();
    return saved;
  });
  if (!newDate) return res.status(409).json({error:"That flight already exists. Use the saved flight or a different flight number."});

  invalidatePublicCatalogue();
  return res.status(201).json(newDate);
});

router.put("/package-dates/:id", requireAdmin as any, async (req, res) => {
  const existing = await db.query.packageDatesTable.findFirst({
    where: eq(packageDatesTable.id, req.params.id),
  });
  if (!existing) return res.status(404).json({ error: "Flight schedule not found" });

  const {
    packageId, outbound, outboundRoute, returnDate, returnRoute,
    airline, flightNumber, islamicDate, islamicReturnDate, capacity, status,
  } = req.body ?? {};

  if (outbound !== undefined && !isValidIsoDate(outbound)) {
    return res.status(400).json({ error: "outbound must be a valid YYYY-MM-DD date" });
  }
  if (returnDate !== undefined && !isValidIsoDate(returnDate)) {
    return res.status(400).json({ error: "returnDate must be a valid YYYY-MM-DD date" });
  }
  if ([airline, outboundRoute, returnRoute, flightNumber].some(v=>v!=null && typeof v!=="string"))
    return res.status(400).json({error:"Use text for the airline, number and routes."});
  const nextOutbound = outbound ?? existing.outbound;
  const nextReturnDate = returnDate ?? existing.returnDate;
  if (nextReturnDate < nextOutbound) {
    return res.status(400).json({ error: "returnDate must be on or after outbound date" });
  }
  if (status !== undefined && !VALID_PACKAGE_DATE_STATUSES.has(status)) {
    return res.status(400).json({ error: "status must be 'open' or 'closed'" });
  }
  if (capacity !== undefined && capacity !== null && capacity !== "") {
    const capVal = validateNonNegativeNumber(capacity, "capacity", { integer: true });
    if (!capVal.ok) return res.status(400).json({ error: capVal.error });
  }

  const updates: any = {};
  if (packageId !== undefined) {
    if (packageId === null || packageId === "") {
      updates.packageId = null;
    } else if (typeof packageId === "string") {
      const pkg = await db.query.packagesTable.findFirst({
        where: eq(packagesTable.id, packageId),
        columns: { id: true },
      });
      if (!pkg) return res.status(404).json({ error: "Package not found" });
      updates.packageId = pkg.id;
    } else {
      return res.status(400).json({ error: "Invalid packageId" });
    }
  }
  if (outbound !== undefined) updates.outbound = outbound;
  if (outboundRoute !== undefined) updates.outboundRoute = outboundRoute;
  if (returnDate !== undefined) updates.returnDate = returnDate;
  if (returnRoute !== undefined) updates.returnRoute = returnRoute;
  if (airline !== undefined) updates.airline = airline;
  if (typeof flightNumber === "string") updates.flightNumber = flightNumber.trim().toUpperCase().slice(0,24) || null;
  if (islamicDate !== undefined) updates.islamicDate = islamicDate;
  if (islamicReturnDate !== undefined) updates.islamicReturnDate = islamicReturnDate;
  if (status !== undefined) updates.status = status;
  if (capacity !== undefined) {
    updates.capacity = capacity === null || capacity === "" ? null : Number(capacity);
  }

  if (Object.keys(updates).length === 0) {
    return res.json(existing);
  }

  const result = await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"schedule:"+nextOutbound}))`);
    const [current] = await tx.select().from(packageDatesTable)
      .where(eq(packageDatesTable.id, req.params.id)).for("update");
    if (!current) return { status: 404, body: { error: "Flight schedule not found" } };
    if (current.outbound !== existing.outbound || current.returnDate !== existing.returnDate)
      return { status:409, body:{error:"Schedule changed. Refresh before editing."} };
    const next = { ...current, ...updates };
    const changed = ["outbound","returnDate","packageId","airline","outboundRoute","returnRoute","flightNumber"].some(k => next[k] !== (current as any)[k]);
    if (changed) {
      const [attached] = await tx.select({id:packagesTable.id}).from(packagesTable)
        .where(sql`${current.id} = any(${packagesTable.flightScheduleIds})`).limit(1);
      if (attached) return { status:409, body:{ error:"This flight is attached to a package. Create a separate schedule for a different itinerary." } };
      const [booked] = await tx.select({ id: bookingsTable.id }).from(bookingsTable)
        .where(eq(bookingsTable.packageDateId, current.id)).limit(1);
      if (booked) return { status: 409, body: { error: "This flight has bookings. Add a new schedule instead of changing its dates or package." } };
      if (next.returnDate < next.outbound) return { status: 400, body: { error: "Return cannot precede departure." } };
      if (next.packageId) {
        const pkg = await tx.query.packagesTable.findFirst({ where: eq(packagesTable.id, next.packageId) });
        if (!pkg || !matchesTripWindow(pkg, next))
          return { status: 400, body: { error: "Departure and return must match this dated package." } };
      }
    }
    if (next.status==="open" && (changed || current.status!=="open")) {
      const d = packageDatesTable;
      const peers = await tx.select().from(d).where(and(eq(d.outbound,next.outbound),eq(d.returnDate,next.returnDate),eq(d.status,"open")));
      if (peers.some(row=>row.id!==current.id && row.packageId===next.packageId && sameFlight(row,next)))
        return {status:409,body:{error:"That flight is already open. Use distinct flight numbers for separate departures."}};
    }
    if (updates.capacity !== undefined) {
      const [stats] = await tx.select({ seats:sql<number>`sum(${bookingsTable.pilgrimCount})` }).from(bookingsTable)
        .where(and(eq(bookingsTable.packageDateId,current.id),eq(bookingsTable.isArchived,false),sql`${bookingsTable.status} <> 'cancelled'`));
      if (updates.capacity == null || Number(stats.seats) > updates.capacity)
        return { status:409, body:{ error:"Enter a seat limit that covers all existing reservations." } };
    }
    const [updated] = await tx.update(packageDatesTable).set(updates)
      .where(eq(packageDatesTable.id, current.id)).returning();
    return { status: 200, body: updated };
  });
  invalidatePublicCatalogue();
  return res.status(result.status).json(result.body);
});

router.delete("/package-dates/:id", requireAdmin as any, async (req, res) => {
  try {
    const deleted = await db.transaction(async tx => {
      await tx.select({id:packageDatesTable.id}).from(packageDatesTable).where(eq(packageDatesTable.id,req.params.id)).for("update");
      const [attached] = await tx.select({id:packagesTable.id}).from(packagesTable)
        .where(sql`${req.params.id} = any(${packagesTable.flightScheduleIds})`).limit(1);
      if (attached) return false;
      await tx.delete(packageDatesTable).where(eq(packageDatesTable.id, req.params.id));
      return true;
    });
    if (!deleted) return res.status(409).json({ error: "Detach this flight from its packages before deleting it." });
    return res.status(204).send();
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23503") {
      return res.status(409).json({
        error: "Cannot delete this flight schedule because existing bookings reference it. Close it instead.",
      });
    }
    throw err;
  }
});

// SECURITY FIX #4: All mutation endpoints below require admin authentication
router.post("/packages", requireAdmin as any, async (req, res) => {
  const {
    name, type, category, season, year, description, price, depositAmount,
    depositAllowed, minimumDeposit, duration, durationDays, departureDate, returnDate,
    capacity, maxCapacity, inclusions, imageUrl, isActive, starRating,
    departureCities, airlines, agentDiscount, isFeatured, featured, status,
    countdownEnabled, countdownExpiry, countdownAction, pricingOverrides,
  } = req.body ?? {};

  if (typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Package name is required" });
  }
  if (!VALID_PACKAGE_TYPES.has(type)) {
    return res.status(400).json({ error: "Invalid package type" });
  }
  if (category !== undefined && !VALID_PACKAGE_CATEGORIES.has(category)) {
    return res.status(400).json({ error: "Invalid package category" });
  }
  if (isActive !== undefined && typeof isActive !== "boolean") {
    return res.status(400).json({ error: "isActive must be a boolean" });
  }
  if (status !== undefined && !VALID_PACKAGE_STATUSES.has(status)) {
    return res.status(400).json({ error: "Invalid package status" });
  }
  if (typeof description !== "string" || typeof departureDate !== "string" || typeof returnDate !== "string") {
    return res.status(400).json({ error: "description, departureDate, and returnDate are required" });
  }

  const priceVal = validateNonNegativeNumber(price, "price", { required: true });
  if (!priceVal.ok) return res.status(400).json({ error: priceVal.error });
  const depositAmountVal = validateNonNegativeNumber(depositAmount, "depositAmount");
  if (!depositAmountVal.ok) return res.status(400).json({ error: depositAmountVal.error });
  const minimumDepositVal = validateNonNegativeNumber(minimumDeposit, "minimumDeposit");
  if (!minimumDepositVal.ok) return res.status(400).json({ error: minimumDepositVal.error });
  const agentDiscountVal = validateNonNegativeNumber(agentDiscount, "agentDiscount");
  if (!agentDiscountVal.ok) return res.status(400).json({ error: agentDiscountVal.error });
  const capacityVal = validateNonNegativeNumber(capacity, "capacity", { integer: true });
  if (!capacityVal.ok) return res.status(400).json({ error: capacityVal.error });
  const maxCapacityVal = validateNonNegativeNumber(maxCapacity, "maxCapacity", { integer: true });
  if (!maxCapacityVal.ok) return res.status(400).json({ error: maxCapacityVal.error });
  const durationDaysVal = validateNonNegativeNumber(durationDays, "durationDays", { integer: true });
  if (!durationDaysVal.ok) return res.status(400).json({ error: durationDaysVal.error });
  const overridesVal = validatePackagePricingOverrides(pricingOverrides);
  if (!overridesVal.ok) return res.status(400).json({ error: overridesVal.error });

  const cap = capacityVal.value ?? maxCapacityVal.value ?? 0;
  const values = {
    id: randomUUID(), name: name.trim(), type, category: category ?? "standard", season, year,
    description, price: String(priceVal.value), depositAmount: String(depositAmountVal.value ?? 0),
    depositAllowed: depositAllowed ?? false, minimumDeposit: minimumDepositVal.value !== undefined ? String(minimumDepositVal.value) : null,
    duration, durationDays: durationDaysVal.value ?? 0, departureDate, returnDate,
    capacity: cap, maxCapacity: cap,
    departureCities: Array.isArray(departureCities) ? departureCities : [],
    airlines: Array.isArray(airlines) ? airlines : [],
    inclusions: Array.isArray(inclusions) ? inclusions : [],
    imageUrl, isActive: isActive ?? true,
    starRating: starRating ?? 3, agentDiscount: String(agentDiscountVal.value ?? 0),
    isFeatured: isFeatured ?? false, featured: featured ?? false,
    status: status ?? "active",
    countdownEnabled: countdownEnabled ?? false,
    countdownExpiry: countdownExpiry ?? null,
    countdownAction: countdownAction ?? "disable",
    pricingOverrides: overridesVal.value,
  };
  let pkg;
  try {
    pkg = await db.transaction(async tx => {
      // Private airline rows reference the new package. Both writes commit together.
      await tx.insert(packagesTable).values(values);
      const fields = await saveFlightPlan(tx, req.body, values);
      const [created] = await tx.update(packagesTable).set(fields).where(eq(packagesTable.id,values.id)).returning();
      return created.flightRequired ? withOpenFlights(tx,created) : created;
    });
  } catch (error) {
    if (error instanceof FlightPlanError) return res.status(400).json({ error: error.message });
    throw error;
  }
  invalidatePublicCatalogue();
  return res.status(201).json(toPackageResponse(pkg));
});

router.put("/packages/:id", requireAdmin as any, async (req, res) => {
  const {
    name, type, category, season, year, description, price, depositAmount,
    depositAllowed, minimumDeposit, duration, durationDays, departureDate, returnDate,
    capacity, maxCapacity, inclusions, imageUrl, isActive, starRating,
    departureCities, airlines, agentDiscount, isFeatured, featured, status,
    countdownEnabled, countdownExpiry, countdownAction, pricingOverrides,
  } = req.body ?? {};

  if (type !== undefined && !VALID_PACKAGE_TYPES.has(type)) {
    return res.status(400).json({ error: "Invalid package type" });
  }
  if (category !== undefined && !VALID_PACKAGE_CATEGORIES.has(category)) {
    return res.status(400).json({ error: "Invalid package category" });
  }
  if (isActive !== undefined && typeof isActive !== "boolean") {
    return res.status(400).json({ error: "isActive must be a boolean" });
  }
  if (name !== undefined && (typeof name !== "string" || !name.trim())) {
    return res.status(400).json({ error: "Package name is required" });
  }
  if (status !== undefined && !VALID_PACKAGE_STATUSES.has(status)) {
    return res.status(400).json({ error: "Invalid package status" });
  }
  if (price !== undefined) {
    const v = validateNonNegativeNumber(price, "price", { required: true });
    if (!v.ok) return res.status(400).json({ error: v.error });
  }
  if (depositAmount !== undefined) {
    const v = validateNonNegativeNumber(depositAmount, "depositAmount", { required: true });
    if (!v.ok) return res.status(400).json({ error: v.error });
  }
  if (minimumDeposit !== undefined && minimumDeposit !== null && minimumDeposit !== "") {
    const v = validateNonNegativeNumber(minimumDeposit, "minimumDeposit");
    if (!v.ok) return res.status(400).json({ error: v.error });
  }
  if (agentDiscount !== undefined) {
    const v = validateNonNegativeNumber(agentDiscount, "agentDiscount", { required: true });
    if (!v.ok) return res.status(400).json({ error: v.error });
  }
  if (capacity !== undefined) {
    const v = validateNonNegativeNumber(capacity, "capacity", { integer: true, required: true });
    if (!v.ok) return res.status(400).json({ error: v.error });
  }
  if (maxCapacity !== undefined) {
    const v = validateNonNegativeNumber(maxCapacity, "maxCapacity", { integer: true, required: true });
    if (!v.ok) return res.status(400).json({ error: v.error });
  }
  if (durationDays !== undefined) {
    const v = validateNonNegativeNumber(durationDays, "durationDays", { integer: true, required: true });
    if (!v.ok) return res.status(400).json({ error: v.error });
  }

  const updates: any = { updatedAt: new Date() };
  if (name !== undefined) updates.name = name;
  if (type !== undefined) updates.type = type;
  if (category !== undefined) updates.category = category;
  if (season !== undefined) updates.season = season;
  if (year !== undefined) updates.year = year;
  if (description !== undefined) updates.description = description;
  if (price !== undefined) updates.price = String(Number(price));
  if (depositAmount !== undefined) updates.depositAmount = String(Number(depositAmount));
  if (depositAllowed !== undefined) updates.depositAllowed = depositAllowed;
  if (minimumDeposit !== undefined) updates.minimumDeposit = (minimumDeposit !== null && minimumDeposit !== "") ? String(Number(minimumDeposit)) : null;
  if (duration !== undefined) updates.duration = duration;
  if (durationDays !== undefined) updates.durationDays = Number(durationDays);
  if (departureDate !== undefined) updates.departureDate = departureDate;
  if (returnDate !== undefined) updates.returnDate = returnDate;
  if (capacity !== undefined) { updates.capacity = Number(capacity); updates.maxCapacity = Number(capacity); }
  if (maxCapacity !== undefined) { updates.maxCapacity = Number(maxCapacity); updates.capacity = Number(maxCapacity); }
  if (inclusions !== undefined) updates.inclusions = inclusions;
  if (imageUrl !== undefined) updates.imageUrl = imageUrl;
  if (isActive !== undefined) updates.isActive = isActive;
  if (starRating !== undefined) updates.starRating = starRating;
  if (departureCities !== undefined) updates.departureCities = departureCities;
  if (airlines !== undefined) updates.airlines = airlines;
  if (agentDiscount !== undefined) updates.agentDiscount = String(Number(agentDiscount));
  if (isFeatured !== undefined) { updates.isFeatured = isFeatured; updates.featured = isFeatured; }
  if (featured !== undefined) { updates.featured = featured; updates.isFeatured = featured; }
  if (status !== undefined) updates.status = status;
  if (countdownEnabled !== undefined) updates.countdownEnabled = countdownEnabled;
  if (countdownExpiry !== undefined) updates.countdownExpiry = countdownExpiry || null;
  if (countdownAction !== undefined) updates.countdownAction = countdownAction;
  if (pricingOverrides !== undefined) {
    const overridesVal = validatePackagePricingOverrides(pricingOverrides);
    if (!overridesVal.ok) return res.status(400).json({ error: overridesVal.error });
    updates.pricingOverrides = overridesVal.value;
  }

  // Check in the UPDATE so a stale browser cannot undo a concurrent archive.
  const { expectedStatus, expectedActive } = req.body ?? {};
  if ((expectedStatus !== undefined && !VALID_PACKAGE_STATUSES.has(expectedStatus)) ||
      (expectedActive !== undefined && typeof expectedActive !== "boolean")) {
    return res.status(400).json({ error: "Invalid previous publication state" });
  }
  let pkg;
  try {
    pkg = await db.transaction(async tx => {
      const [old] = await tx.select().from(packagesTable).where(eq(packagesTable.id, req.params.id)).for("update");
      if (!old || (expectedStatus !== undefined && old.status !== expectedStatus) ||
          (expectedActive !== undefined && old.isActive !== expectedActive)) return undefined;
      if (req.body.expectedTravelDates && (req.body.expectedTravelDates[0] !== old.departureDate ||
          req.body.expectedTravelDates[1] !== old.returnDate)) throw new FlightPlanError("Travel dates changed. Refresh before saving.");
      const next = { ...old, ...updates };
      if (req.body.expectedFlightIds !== undefined &&
          JSON.stringify(old.flightScheduleIds) !== JSON.stringify(req.body.expectedFlightIds))
        throw new FlightPlanError("Another editor changed the flights. Refresh this package.");
      const planChange = ["packageAirlines","flightRequired","flightScheduleIds","newFlights","type","departureDate","returnDate","inclusions","airlines"]
        .some(key => key in req.body);
      if (planChange || (next.status === "active" && next.isActive && (old.flightScheduleIds != null || old.flightRequired))) {
        Object.assign(updates, await saveFlightPlan(tx, req.body, next, old));
      }
      const [saved] = await tx.update(packagesTable).set(updates).where(eq(packagesTable.id,old.id)).returning();
      return saved.flightRequired ? withOpenFlights(tx,saved) : saved;
    });
  } catch (error) {
    if (error instanceof FlightPlanError) return res.status(400).json({ error: error.message });
    throw error;
  }
  if (!pkg && (expectedStatus !== undefined || expectedActive !== undefined)) {
    return res.status(409).json({ error: "Package publication changed. Refresh before saving again." });
  }
  if (!pkg) return res.status(404).json({ error: "Package not found" });
  invalidatePublicCatalogue();
  return res.json(toPackageResponse(pkg));
});

router.delete("/packages/:id", requireAdmin as any, async (req, res) => {
  try {
    await db.delete(packagesTable).where(eq(packagesTable.id, req.params.id));
    invalidatePublicCatalogue();
    return res.status(204).send();
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23503") {
      return res.status(409).json({
        error: "Cannot delete this package because existing bookings reference it. Archive it instead.",
      });
    }
    throw err;
  }
});

export default router;
