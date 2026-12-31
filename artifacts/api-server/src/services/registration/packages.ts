import { flightOnSale } from "./packageFlights";
import { isRegistrationClosed } from "../../lib/packagePublication";
import { packagesTable, siteSettingsTable } from "@workspace/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { registrationDb as db } from "./database";

export async function availablePackages(umrahPlaces?: number) {
  const setting = await db.query.siteSettingsTable.findFirst({ where: eq(siteSettingsTable.key, "ai_registration_package_allowlist") });
  let allowlist: string[] | null = null;
  if (setting?.value) {
    const value = typeof setting.value === "string" ? JSON.parse(setting.value) : setting.value;
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) throw new Error("Invalid package allowlist");
    allowlist = value;
  }
  const rows = await db.select({
    id: packagesTable.id,
    name: packagesTable.name,
    price: packagesTable.price,
    type: packagesTable.type,
    pricingOverrides: packagesTable.pricingOverrides,
    countdownEnabled: packagesTable.countdownEnabled,
    countdownExpiry: packagesTable.countdownExpiry,
  }).from(packagesTable)
    .where(and(
      flightOnSale(umrahPlaces ?? 1),
      eq(packagesTable.status, "active"),
      eq(packagesTable.isActive, true),
      allowlist === null ? undefined : inArray(packagesTable.id, allowlist),
      umrahPlaces ? eq(packagesTable.type, "umrah") : undefined,
      sql`(${packagesTable.capacity} <= 0 OR ${packagesTable.capacity} - ${packagesTable.currentBookings} >= ${umrahPlaces ?? 1})`,
    ))
    .orderBy(packagesTable.departureDate, packagesTable.name, packagesTable.id);
  return rows.filter(p => !isRegistrationClosed(p)).slice(0, 100);
}
