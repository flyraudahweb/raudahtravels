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
