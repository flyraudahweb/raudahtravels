import { packageAddons, readRoomPrices, type RoomPrices } from "../../../api-server/src/services/roomUpgradePricing";
export { roomPrices } from "../../../api-server/src/services/roomUpgradePricing";

export type SpecialRequestCategory = "accommodation" | "transport" | "other";

export interface SpecialRequestAddonConfig {
  roomPrices?: RoomPrices;
  id: string;
  name: string;
  description: string;
  price: number;
  enabled: boolean;
  category: SpecialRequestCategory;
}

export interface SpecialRequestAddonSnapshot {
  id: string;
  name: string;
  price: number;
  category?: SpecialRequestCategory;
}

export const DEFAULT_SPECIAL_REQUEST_ADDONS: SpecialRequestAddonConfig[] = [
  {
    id: "two_person_room",
    name: "2-Person Room Upgrade",
    description:
      "Upgrade from the standard 4-person shared room to a 2-person room.",
    price: 500000,
    enabled: true,
    category: "accommodation",
  },
  {
    id: "vip_transport",
    name: "VIP Transport",
    description:
      "Private VIP ground transportation throughout the pilgrimage.",
    price: 200000,
    enabled: true,
    category: "transport",
  },
];

export function parseSpecialRequestAddons(
  raw: unknown,
  packageName?: string,
): SpecialRequestAddonConfig[] {
  return packageAddons(parseCatalog(raw), packageName);
}

function parseCatalog(raw: unknown): SpecialRequestAddonConfig[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return DEFAULT_SPECIAL_REQUEST_ADDONS.map((item) => ({ ...item }));
  }

  const parsed: SpecialRequestAddonConfig[] = [];
  const seen = new Set<string>();

  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);

    const rawPrice = Number(rec.price);
    const price =
      Number.isFinite(rawPrice) && rawPrice >= 0 ? Math.round(rawPrice) : 0;
    const description =
      typeof rec.description === "string" ? rec.description.trim() : "";
    const enabled = rec.enabled !== false;
    const cat = rec.category;
    const category: SpecialRequestCategory =
      cat === "accommodation" || cat === "transport" ? cat : "other";

    parsed.push({ id, name, description, price, enabled, category, ...readRoomPrices(id, rec.roomPrices) });
  }

  return parsed.length > 0
    ? parsed
    : DEFAULT_SPECIAL_REQUEST_ADDONS.map((item) => ({ ...item }));
}

export function parseBookingSpecialRequests(
  raw: unknown,
): SpecialRequestAddonSnapshot[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
    .map((item): SpecialRequestAddonSnapshot => ({
      id: typeof item.id === "string" ? item.id : "",
      name: typeof item.name === "string" ? item.name : "Special Request",
      price: Number.isFinite(Number(item.price)) ? Number(item.price) : 0,
      category:
        item.category === "accommodation" || item.category === "transport"
          ? item.category
          : "other",
    }))
    .filter((item) => item.id || item.name);
}

export function calculateSpecialRequestsTotal(
  addons: SpecialRequestAddonConfig[],
  selectedIds: string[],
): number {
  const selected = new Set(selectedIds);
  return addons.reduce(
    (sum, addon) => (addon.enabled && selected.has(addon.id) ? sum + addon.price : sum),
    0,
  );
}
