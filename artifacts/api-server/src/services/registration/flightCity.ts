// Keep the same display name when a chat draft becomes a confirmed booking.
// Older schedules use route strings such as KANO-JEDDAH. New ones can hold just a city.
export function titleCaseCity(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

export function extractDepartureCity(
  route: string | null | undefined,
): string | undefined {
  if (!route || !route.trim()) return undefined;
  const origin = route.split(/\s*[-–→>]+\s*/)[0]?.trim();
  return origin ? titleCaseCity(origin) : undefined;
}
