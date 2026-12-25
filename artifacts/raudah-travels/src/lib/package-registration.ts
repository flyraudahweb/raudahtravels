import { type FieldCfgFn, validateRequiredFields } from "@/hooks/useFormFieldConfig";

// Public settings can contain a legacy JSON string or a JSON object.
export function childPricing(value: unknown): { childPrice?: number; infantPrice?: number } {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" ? value : {};
}

// Use the same calendar birthdays as the package checkout, including the
// entire eleventh year and the days before a traveller's second birthday.
export function detectPilgrimType(dob?: string, today = new Date().toISOString().slice(0, 10)) {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob > today) return "adult";
  const years = Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) - Number(today.slice(5) < dob.slice(5));
  return years < 2 ? "infant" : years < 12 ? "child" : "adult";
}

type FlightDate = { id: string; outbound?: string; outboundRoute?: string | null; status?: string };

export function bookingSchedule<T extends FlightDate>(pkg?: { type: string; packageDates?: T[] | null }, today = new Date().toISOString().slice(0, 10)) {
  const dates = pkg?.type === "umrah" ? pkg.packageDates ?? [] : [];
  const available = dates.filter(d => (!d.status || d.status === "open") && (!d.outbound || d.outbound >= today));
  const required = dates.length > 0;
  return {
    available, required,
    valid: (id?: string) => id ? available.some(date => date.id === id) : !required,
  };
}

export function flightOrigin(date: FlightDate) {
  return date.outboundRoute?.split("-")[0].trim() || "Other departures";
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
  return route?.split("-")[0]?.trim() || undefined;
}

// Never carry payment proofs, amounts or verification flags from old drafts
// into a new registration. Only the server can credit a successful checkout.
export const onlineRegistration = {
  paymentMethod: "paystack",
  amountPaid: 0,
  markVerified: false,
} as const;
