import { eq } from "drizzle-orm";
import { bookingsTable, db, packageDatesTable, packagesTable } from "@workspace/db";
import { parseBookingSpecialRequestSnapshots } from "../specialRequests";

export type SummaryDbExecutor = Pick<typeof db, "query" | "select">;

const NON_ROOM_PACKAGE_TYPES = new Set(["visa_only", "ticket_only", "visa_ticket"]);

export interface BookingPackageSummary {
  packageId: string;
  packageName: string;
  packageCategory: string | null;
  packageType: string | null;
  departureDate: string | null;
  returnDate: string | null;
  durationDays: number | null;
  travelWindow: string | null;
  flightDetailsPending?: boolean;
  roomType: string | null;
  compactInclusions: string | null;
}

function parseCalendarDateUtc(raw: string | null | undefined): { date: Date; isUtcCalendar: boolean } | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]) - 1;
    const day = Number(ymd[3]);
    const dt = new Date(Date.UTC(year, month, day));
    if (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month &&
      dt.getUTCDate() === day
    ) {
      return { date: dt, isUtcCalendar: true };
    }
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return { date: parsed, isUtcCalendar: /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed) };
}

export function formatShortTravelDate(raw: string | null | undefined): string | null {
  const parsed = parseCalendarDateUtc(raw);
  if (!parsed) return null;
  return parsed.date.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(parsed.isUtcCalendar ? { timeZone: "UTC" } : {}),
  });
}

export function computeDurationDays(
  departureDate: string | null | undefined,
  returnDate: string | null | undefined,
  fallbackDays?: number | null,
): number | null {
  const dep = parseCalendarDateUtc(departureDate)?.date ?? null;
  const ret = parseCalendarDateUtc(returnDate)?.date ?? null;
  if (dep && ret && ret.getTime() > dep.getTime()) {
    const diffDays = Math.round((ret.getTime() - dep.getTime()) / (24 * 60 * 60 * 1000));
    if (diffDays > 0 && diffDays <= 365) return diffDays;
  }
  if (typeof fallbackDays === "number" && Number.isFinite(fallbackDays) && fallbackDays > 0) {
    return Math.round(fallbackDays);
  }
  return null;
}

export function formatTravelWindow(
  departureDate: string | null | undefined,
  returnDate: string | null | undefined,
  durationDays?: number | null,
): string | null {
  const depLabel = formatShortTravelDate(departureDate);
  const retLabel = formatShortTravelDate(returnDate);
  const days = computeDurationDays(departureDate, returnDate, durationDays);
  const daysSuffix = days ? `${days} ${days === 1 ? "day" : "days"}` : null;

  if (depLabel && retLabel) {
    return daysSuffix ? `${depLabel} – ${retLabel} (${daysSuffix})` : `${depLabel} – ${retLabel}`;
  }
  if (depLabel) {
    return daysSuffix ? `${depLabel} (${daysSuffix})` : depLabel;
  }
  return daysSuffix;
}

export function formatRoomTypeLabel(
  roomPreference: string | null | undefined,
  packageType: string | null | undefined,
  specialRequestAddons?: unknown,
): string | null {
  if (packageType && NON_ROOM_PACKAGE_TYPES.has(packageType)) {
    return null;
  }
  const addons = parseBookingSpecialRequestSnapshots(specialRequestAddons);
  const hasTwoPersonUpgrade = addons.some((a) => a.id === "two_person_room");
  const normalized = (roomPreference || "").trim().toLowerCase();

  if (hasTwoPersonUpgrade) {
    return "2-Person Room (Upgraded)";
  }
  if (
    !normalized ||
    normalized === "quad" ||
    normalized === "quadruple" ||
    normalized === "4" ||
    normalized.includes("4-person") ||
    normalized.includes("4 person")
  ) {
    return "4-Person Room (Standard)";
  }
  if (normalized === "triple" || normalized === "3" || normalized.includes("3-person") || normalized.includes("3 person")) {
    return "3-Person Room";
  }
  if (normalized === "double" || normalized === "2" || normalized.includes("2-person") || normalized.includes("2 person")) {
    return "2-Person Room";
  }
  if (normalized === "single" || normalized === "1" || normalized.includes("1-person") || normalized.includes("1 person")) {
    return "1-Person (Single) Room";
  }
  return (roomPreference || "").trim() || "4-Person Room (Standard)";
}

export function formatCompactInclusions(
  inclusions: readonly string[] | string | null | undefined,
  specialRequestAddons?: unknown,
  maxItems = 4,
  maxChars = 115,
): string | null {
  const cleaned: string[] = [];
  const seen = new Set<string>();

  if (Array.isArray(inclusions)) {
    for (const raw of inclusions) {
      if (typeof raw !== "string") continue;
      const item = raw.replace(/\s+/g, " ").trim();
      if (!item) continue;
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push(item);
    }
  } else if (typeof inclusions === "string") {
    const item = inclusions.replace(/\s+/g, " ").trim();
    if (item) {
      seen.add(item.toLowerCase());
      cleaned.push(item);
    }
  }

  for (const addon of parseBookingSpecialRequestSnapshots(specialRequestAddons)) {
    const item = addon.name.replace(/\s+/g, " ").trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(item);
  }

  if (cleaned.length === 0) return null;

  const picked: string[] = [];
  let totalLen = 0;
  for (const item of cleaned) {
    if (picked.length >= maxItems) break;
    const sepLen = picked.length > 0 ? 3 : 0; // " • "
    const candidate = item.length > 36 ? `${item.slice(0, 33).trimEnd()}...` : item;
    if (picked.length > 0 && totalLen + sepLen + candidate.length > maxChars) break;
    picked.push(candidate);
    totalLen += sepLen + candidate.length;
  }

  const remaining = cleaned.length - picked.length;
  if (remaining > 0) {
    return `${picked.join(" • ")} (+${remaining} more)`;
  }
  return picked.join(" • ");
}

export function buildSummaryFromRecords(params: {
  packageId: string;
  pkg: {
    name: string;
    category?: string | null;
    type?: string | null;
    departureDate?: string | null;
    returnDate?: string | null;
    durationDays?: number | null;
    inclusions?: string[] | null;
  };
  packageDate?: {
    outbound?: string | null;
    returnDate?: string | null;
  } | null;
  roomPreference?: string | null;
  specialRequestAddons?: unknown;
}): BookingPackageSummary {
  const departureDate = params.packageDate?.outbound || params.pkg.departureDate || null;
  const returnDate = params.packageDate?.returnDate || params.pkg.returnDate || null;
  const durationDays = computeDurationDays(departureDate, returnDate, params.pkg.durationDays);
  return {
    packageId: params.packageId,
    packageName: params.pkg.name,
    packageCategory: params.pkg.category ?? null,
    packageType: params.pkg.type ?? null,
    departureDate,
    returnDate,
    durationDays,
    travelWindow: formatTravelWindow(departureDate, returnDate, durationDays),
    flightDetailsPending: !params.packageDate && !!params.pkg.inclusions?.some(item => /\bflights?\b/i.test(item)),
    roomType: formatRoomTypeLabel(
      params.roomPreference,
      params.pkg.type,
      params.specialRequestAddons,
    ),
    compactInclusions: formatCompactInclusions(
      params.pkg.inclusions,
      params.specialRequestAddons,
    ),
  };
}

export async function resolveBookingPackageSummary(
  booking: {
    packageId: string | null | undefined;
    packageDateId?: string | null;
    roomPreference?: string | null;
    specialRequestAddons?: unknown;
  },
  executor: SummaryDbExecutor = db,
): Promise<BookingPackageSummary | null> {
  if (!booking.packageId) return null;
  const pkg = await executor.query.packagesTable.findFirst({
    where: eq(packagesTable.id, booking.packageId),
    columns: {
      name: true,
      category: true,
      type: true,
      departureDate: true,
      returnDate: true,
      durationDays: true,
      inclusions: true,
    },
  });

  if (!pkg) return null;

  const pkgDate = booking.packageDateId
    ? await executor.query.packageDatesTable.findFirst({
        where: eq(packageDatesTable.id, booking.packageDateId),
        columns: {
          outbound: true,
          returnDate: true,
        },
      })
    : null;

  return buildSummaryFromRecords({
    packageId: booking.packageId,
    pkg,
    packageDate: pkgDate,
    roomPreference: booking.roomPreference,
    specialRequestAddons: booking.specialRequestAddons,
  });
}

export function buildChatPackageInfoLines(
  summary: BookingPackageSummary | null | undefined,
  options?: { includeInclusions?: boolean },
): string[] {
  if (!summary) return [];
  const lines: string[] = [];
  if (summary.travelWindow) {
    lines.push(`• Travel Dates: ${summary.travelWindow}`);
  }
  if (summary.flightDetailsPending) lines.push("• Flight details pending");
  if (summary.roomType) {
    lines.push(`• Room Type: ${summary.roomType}`);
  }
  if (options?.includeInclusions && summary.compactInclusions) {
    lines.push(`• Package Includes: ${summary.compactInclusions}`);
  }
  return lines;
}
