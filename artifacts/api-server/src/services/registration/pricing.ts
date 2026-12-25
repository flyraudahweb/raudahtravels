import { db, siteSettingsTable } from "@workspace/db";
import { eq } from "drizzle-orm";

function settings(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && value.trim()) value = JSON.parse(value);
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Assisted registrations have one package per traveller. Apply the configured
// supplement before the agency discount in all three payment paths.
export async function assistedPrice(reader: Pick<typeof db, "query">, base: string, overrides: unknown, type?: string) {
  let price = Number(base);
  if (type === "child" || type === "infant") {
    const field = type === "child" ? "childPrice" : "infantPrice";
    let supplement = settings(overrides)[field];
    if (supplement == null) {
      const row = await reader.query.siteSettingsTable.findFirst({
        where: eq(siteSettingsTable.key, "child_infant_pricing"),
      });
      supplement = settings(row?.value)[field] ?? 0;
    }
    if (!Number.isFinite(Number(supplement)) || Number(supplement) < 0)
      throw new Error("Check the child and infant pricing settings before registering.");
    price += Number(supplement);
  }
  if (!Number.isFinite(price) || price < 0) throw new Error("Check package pricing before registering.");
  return price;
}
