// Shared by checkout and the browser. Keep this module free of server dependencies.
export const roomPrices = { luxury: 1_000_000, economy: 800_000 };
export type RoomPrices = typeof roomPrices;

export function readRoomPrices(id: string, raw: unknown): { roomPrices?: RoomPrices } {
  if (id !== "two_person_room" || !raw || typeof raw !== "object") return {};
  const { luxury, economy } = raw as RoomPrices;
  return [luxury, economy].every(price => Number.isSafeInteger(price) && price >= 0 && price <= 100_000_000)
    ? { roomPrices: { luxury, economy } } : {};
}

// Both production tiers use category "standard". Only named tiers override the base price.
export function packageAddons<T extends { id: string; price: number; roomPrices?: RoomPrices }>(
  items: T[], packageName = "",
): T[] {
  const tier = /\bluxury\b/i.test(packageName) ? "luxury" : /\beconomy\b/i.test(packageName) ? "economy" : null;
  if (!tier) return items;
  return items.map(item => item.id === "two_person_room"
    ? { ...item, price: (item.roomPrices ?? roomPrices)[tier] }
    : item);
}
