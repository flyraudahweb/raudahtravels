// Match a booking request, never a price enquiry, a mixed-age quote or free-form notes.
const counts = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen",
  "nineteen", "twenty",
];

export function umrahPartySize(text: string): number | undefined {
  if (text.length > 120) return undefined;
  const request = text.toLowerCase().replace(/[,.!]/g, " ").replace(/\s+/g, " ").trim();
  const match = /^(?:please )?(?:(?:i want to |i'd like to )?book )?(?:an? )?umrah? (?:package )?for (\d{1,3}|[a-z]+)(?: adults?| people| persons?| pilgrims?| travellers?)?(?: please)?$/.exec(request);
  if (!match) return undefined;
  const size = /^\d+$/.test(match[1]) ? Number(match[1]) : counts.indexOf(match[1]);
  return size < 0 ? undefined : size;
}

export function requestedPlaces(data: Record<string, unknown>): number | undefined {
  const size = data.umrahPartySize;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 20) return undefined;
  const index = data.bulkIndex;
  // Earlier pilgrims may already hold seats. Don't count those seats twice.
  return typeof index === "number" && Number.isInteger(index) && index >= 1 && index <= size ? size - index + 1 : size;
}

export function umrahTier(text: string): string | undefined {
  return /^(economy|luxury)(?: package)?(?:,? please)?[.!]?$/i.exec(text.trim())?.[1].toLowerCase();
}

const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

// Match calendar text against an existing ISO date. Never infer a year, time
// zone, or a new departure from a free-form date.
export function typedDeparture(text: string): string | undefined {
  const match = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:,?\s+(\d{4}))?[.!]?$/i.exec(text.trim());
  if (!match) return undefined;
  const month = months.findIndex(m => match[2].toLowerCase() === m || match[2].toLowerCase() === m.slice(0, 3));
  if (month < 0 || Number(match[1]) < 1 || Number(match[1]) > 31) return undefined;
  return [match[3], String(month + 1).padStart(2, "0"), match[1].padStart(2, "0")].filter(Boolean).join("-");
}
