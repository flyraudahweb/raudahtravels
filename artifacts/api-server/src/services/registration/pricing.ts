import type { db } from "@workspace/db";
import { siteSettingsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";

/** Fare used when neither the package nor the global setting defines a child/infant fare. */
export const DEFAULT_CHILD_FARE_NGN = 1_200_000;

function settings(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && value.trim()) {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function presentValue(obj: Record<string, unknown>, field: string): unknown {
  const value = obj[field];
  return value === undefined || value === null || value === "" ? undefined : value;
}

/**
 * Classifies a traveller using the same calendar-birthday boundaries as the website checkout
 * and admin/agent registration screens: under 2 = infant, under 12 = child, 12+ = adult.
 */
export function detectPilgrimTypeFromDob(
  dob?: string | null,
  today = new Date().toISOString().slice(0, 10),
): "adult" | "child" | "infant" {
  const cleaned = typeof dob === "string" ? dob.trim() : "";
  if (!cleaned || !/^\d{4}-\d{2}-\d{2}$/.test(cleaned) || cleaned > today) return "adult";
  const parsed = new Date(cleaned);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== cleaned) return "adult";
  const years = Number(today.slice(0, 4)) - Number(cleaned.slice(0, 4)) - Number(today.slice(5) < cleaned.slice(5));
  return years < 2 ? "infant" : years < 12 ? "child" : "adult";
}

/**
 * Child and infant prices are FULL FARES: a child pays exactly this amount (before any agency
 * discount). The same rule applies to website checkout, admin/agent registration, WhatsApp/Telegram
 * and package upgrades. A package override wins over the global setting, which wins over the default.
 */
export function childFareNgn(
  overrides: unknown,
  globalSetting: unknown,
  type: "child" | "infant",
): number {
  const field = type === "child" ? "childPrice" : "infantPrice";
  const raw = presentValue(settings(overrides), field) ?? presentValue(settings(globalSetting), field);
  if (raw === undefined) return DEFAULT_CHILD_FARE_NGN;
  const amount = Number(raw);
  return Number.isFinite(amount) && amount >= 0 ? amount : DEFAULT_CHILD_FARE_NGN;
}

// Assisted registrations (admin, agent, chat channels) have one package per traveller.
// Adults pay the package price; children and infants pay their full fare.
export async function assistedPrice(reader: Pick<typeof db, "query">, base: string, overrides: unknown, type?: string) {
  let price = Number(base);
  if (type === "child" || type === "infant") {
    let globalSetting: unknown;
    const field = type === "child" ? "childPrice" : "infantPrice";
    if (presentValue(settings(overrides), field) === undefined) {
      const row = await reader.query.siteSettingsTable.findFirst({
        where: eq(siteSettingsTable.key, "child_infant_pricing"),
      });
      globalSetting = row?.value;
    }
    price = childFareNgn(overrides, globalSetting, type);
  }
  if (!Number.isFinite(price) || price < 0) throw new Error("Check package pricing before registering.");
  return price;
}

type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

function parseFareObject(raw: unknown): ValidationResult<Record<string, unknown>> {
  let obj: unknown = raw;
  if (typeof obj === "string") {
    if (!obj.trim()) return { ok: true, value: {} };
    try { obj = JSON.parse(obj); } catch {
      return { ok: false, error: "Invalid child/infant fare configuration." };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ok: false, error: "Child and infant fares must be an object." };
  }
  return { ok: true, value: obj as Record<string, unknown> };
}

function parseOptionalNonNegativeFare(
  obj: Record<string, unknown>,
  field: "childPrice" | "infantPrice",
  label: string,
): ValidationResult<number | undefined> {
  const raw = obj[field];
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: undefined };
  if (typeof raw === "boolean") return { ok: false, error: `${label} must be a non-negative number.` };
  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0) {
    return { ok: false, error: `${label} must be a non-negative number.` };
  }
  return { ok: true, value: Math.round(amount * 100) / 100 };
}

/** Validates PUT /admin/settings/child_infant_pricing payloads. */
export function validateChildInfantPricingSetting(
  value: unknown,
): ValidationResult<{ childPrice?: number; infantPrice?: number }> {
  const parsed = parseFareObject(value);
  if (!parsed.ok) return parsed;
  const child = parseOptionalNonNegativeFare(parsed.value, "childPrice", "Child fare");
  if (!child.ok) return child;
  const infant = parseOptionalNonNegativeFare(parsed.value, "infantPrice", "Infant fare");
  if (!infant.ok) return infant;
  const clean: { childPrice?: number; infantPrice?: number } = {};
  if (child.value !== undefined) clean.childPrice = child.value;
  if (infant.value !== undefined) clean.infantPrice = infant.value;
  return { ok: true, value: clean };
}

/** Validates package pricingOverrides on POST /packages and PUT /packages/:id. */
export function validatePackagePricingOverrides(
  value: unknown,
): ValidationResult<Record<string, unknown>> {
  if (value === undefined || value === null || value === "") return { ok: true, value: {} };
  const parsed = parseFareObject(value);
  if (!parsed.ok) return parsed;
  const child = parseOptionalNonNegativeFare(parsed.value, "childPrice", "Child fare override");
  if (!child.ok) return child;
  const infant = parseOptionalNonNegativeFare(parsed.value, "infantPrice", "Infant fare override");
  if (!infant.ok) return infant;
  const clean: Record<string, unknown> = { ...parsed.value };
  delete clean.childPrice;
  delete clean.infantPrice;
  if (child.value !== undefined) clean.childPrice = child.value;
  if (infant.value !== undefined) clean.infantPrice = infant.value;
  return { ok: true, value: clean };
}
