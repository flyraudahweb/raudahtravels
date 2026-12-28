import { parsePhoneNumberFromString } from "libphonenumber-js";

export function rolloutStart() {
  const since = Date.parse(process.env.PACKAGE_FOLLOWUPS_FROM || "");
  return since <= Date.now() ? since : null;
}

export function accountPhone(input: unknown) {
  if (
    typeof input !== "string" ||
    input.length > 36 ||
    !/^\+?[\d ()-]+$/.test(input.trim())
  )
    return null;
  const digits = input.replace(/[ ()-]/g, "").replace(/^00/, "+");
  // Explicit prefixes win. For ambiguous bare numbers, prefer a valid Nigerian local number.
  const local = parsePhoneNumberFromString(digits, {
    defaultCountry: "NG",
    extract: false,
  });
  if (local?.isValid()) return local.number;
  if (digits.startsWith("+") || digits.startsWith("0")) return null;
  const international = parsePhoneNumberFromString("+" + digits, {
    extract: false,
  });
  return international?.isValid() ? international.number : null;
}

export function enrolled(profile: { role: string; createdAt: Date }) {
  const start = rolloutStart();
  return (
    start !== null &&
    profile.role === "user" &&
    profile.createdAt.getTime() >= start
  );
}
