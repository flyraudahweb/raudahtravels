import { type FieldCfgFn, validateRequiredFields } from "@/hooks/useFormFieldConfig";
import { useEffect, useState } from "react";

// Public settings can contain a legacy JSON string or a JSON object.
export function childPricing(value: unknown): { childPrice?: number; infantPrice?: number } {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" ? value : {};
}

export const DEFAULT_CHILD_FARE_NGN = 1_200_000;

function presentPricingValue(
  obj: { childPrice?: number; infantPrice?: number } | Record<string, unknown> | null | undefined,
  key: "childPrice" | "infantPrice",
): unknown {
  if (!obj) return undefined;
  const value = (obj as Record<string, unknown>)[key];
  return value === undefined || value === null || value === "" ? undefined : value;
}

/**
 * Child and infant prices are FULL FARES ("a child pays exactly this"), identical across website
 * checkout, admin/agent registration, WhatsApp/Telegram, and package upgrades.
 */
export function resolveChildFare(
  overrides?: { childPrice?: number; infantPrice?: number } | Record<string, unknown> | string | null,
  defaults?: { childPrice?: number; infantPrice?: number } | Record<string, unknown> | string | null,
  type: "child" | "infant" = "child",
): number {
  const key = type === "infant" ? "infantPrice" : "childPrice";
  const parsedOverrides = childPricing(overrides);
  const parsedDefaults = childPricing(defaults);
  const raw = presentPricingValue(parsedOverrides, key) ?? presentPricingValue(parsedDefaults, key);
  if (raw === undefined) return DEFAULT_CHILD_FARE_NGN;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_CHILD_FARE_NGN;
}

/** Full base fare (before agency discounts and add-ons) for any traveller type. */
export function resolveTravellerFare(
  packagePrice: number,
  overrides?: { childPrice?: number; infantPrice?: number } | Record<string, unknown> | string | null,
  defaults?: { childPrice?: number; infantPrice?: number } | Record<string, unknown> | string | null,
  type?: "adult" | "child" | "infant",
): number {
  if (type === "child" || type === "infant") {
    return resolveChildFare(overrides, defaults, type);
  }
  return Number.isFinite(packagePrice) ? packagePrice : 0;
}

/**
 * Legacy helper returning the delta from packagePrice so `packagePrice + delta === fullFare`.
 * Prefer `resolveChildFare` / `resolveTravellerFare` in new code.
 */
export function childFareSupplements(
  packagePrice: number,
  overrides?: { childPrice?: number; infantPrice?: number } | null,
  defaults?: { childPrice?: number; infantPrice?: number } | null,
): { childPrice: number; infantPrice: number } {
  const base = Number.isFinite(packagePrice) ? packagePrice : 0;
  return {
    childPrice: resolveChildFare(overrides, defaults, "child") - base,
    infantPrice: resolveChildFare(overrides, defaults, "infant") - base,
  };
}

// Use the same calendar birthdays as the package checkout, including the
// entire eleventh year and the days before a traveller's second birthday.
export function detectPilgrimType(dob?: string, today = new Date().toISOString().slice(0, 10)) {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob > today) return "adult";
  const years = Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) - Number(today.slice(5) < dob.slice(5));
  return years < 2 ? "infant" : years < 12 ? "child" : "adult";
}

type FlightDate = { id: string; placesLeft?: number; outbound?: string; returnDate?: string | null; outboundRoute?: string | null; status?: string };
// Older saved bookings may have no airline even after staff open new sales.
export function needsFlightReview(booking?: {
  package?: {type: string; flightRequired?: boolean} | null;
  packageDate?: {airline?:string|null} | null;
  flightReviewRequired?:boolean;
} | null) {
  return booking?.flightReviewRequired ?? (!!booking?.package?.flightRequired && !booking.packageDate?.airline?.trim());
}

type ScheduledPackage<T> = { type: string; flightRequired?: boolean; packageDates?: T[] | null };
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });
export const departureToday = () => calendar.format(new Date());

function validDay(day?: string | null): day is string {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(day);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function bookingSchedule<T extends FlightDate>(pkg?: ScheduledPackage<T>, today = departureToday()) {
  const dates = (pkg?.packageDates?.length ?? 0) > 0 ? pkg!.packageDates! : [];
  const available = dates.filter(d => d.id && d.placesLeft !== 0 && (d.status === undefined || d.status === "open") &&
    validDay(d.outbound) && d.outbound >= today &&
    (d.returnDate == null || (validDay(d.returnDate) && d.returnDate >= d.outbound)));
  const required = !!pkg?.flightRequired || dates.length > 0;
  return {
    available, required,
    unavailableCities: [...new Set(dates.filter(d => d.outboundRoute && validDay(d.outbound)).map(flightOrigin))]
      .filter(city => !available.some(d => flightOrigin(d) === city)),
    valid: (id?: string) => id ? available.some(date => date.id === id) : !required,
  };
}

export function useBookingSchedule<T extends FlightDate>(pkg?: ScheduledPackage<T>) {
  const [today, setToday] = useState(departureToday);
  useEffect(() => {
    // Refresh at midnight in Nigeria (UTC+1), including tabs suspended overnight.
    const refresh = () => setToday(departureToday());
    const midnight = Date.parse(today + "T00:00:00+01:00") + 86_400_000;
    const timer = window.setTimeout(refresh, Math.max(0, midnight - Date.now()));
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [today]);
  return bookingSchedule(pkg, today);
}

export function flightOrigin(date: FlightDate) {
  return date.outboundRoute?.split(/\s*[-–→]\s*/)[0].trim() || "Other departures";
}

export function batchDetailsIssue(travellers: Record<string, any>[], config: FieldCfgFn) {
  for (const [index, traveller] of travellers.entries()) {
    const { missingFields } = validateRequiredFields(config, traveller, [
      "firstName", "lastName", "dateOfBirth", "gender", "nationality", "maritalStatus",
      "passportNumber", "passportIssueDate", "visaNumber", "phone", "email", "country", "city", "address",
    ]);
    if (missingFields.length) return { index, message: "Complete " + missingFields.map(f => f.label).join(", ") };
    if (!traveller.firstName?.trim() || !traveller.lastName?.trim()) return { index, message: "Enter both names." };
    if (traveller.dateOfBirth && !validBirthDate(traveller.dateOfBirth)) return { index, message: "Check the date of birth." };
  }
  return undefined;
}

function validBirthDate(dob: string) {
  return Number.isFinite(Date.parse(dob)) && new Date(dob).toISOString().slice(0, 10) === dob &&
    dob <= new Date().toISOString().slice(0, 10);
}

export function childCategory(dob?: string) {
  if (!dob || !validBirthDate(dob)) return undefined;
  const type = detectPilgrimType(dob);
  return type === "adult" ? undefined : type;
}

// Each traveller in a batch can override the shared package schedule.
export function registrationDepartureCity(
  dates: readonly { id: string; outboundRoute?: string | null }[] | null | undefined,
  selectedId?: string,
  previous?: string,
) {
  if (!selectedId) return previous?.trim() || undefined;
  const route = dates?.find(date => date.id === selectedId)?.outboundRoute;
  return route?.split(/\s*[-–→]\s*/)[0]?.trim() || undefined;
}

// Never carry payment proofs, amounts or verification flags from old drafts
// into a new registration. Only the server can credit a successful checkout.
export const onlineRegistration = {
  paymentMethod: "paystack",
  amountPaid: 0,
  markVerified: false,
} as const;
