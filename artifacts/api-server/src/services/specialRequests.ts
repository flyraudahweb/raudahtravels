import { db, siteSettingsTable } from "@workspace/db";
import type {
  SpecialRequestAddonConfig as BaseAddon,
  SpecialRequestAddonSnapshot,
  SpecialRequestCategory,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { packageAddons, readRoomPrices, type RoomPrices } from "./roomUpgradePricing";

export type SpecialRequestAddonConfig = BaseAddon & { roomPrices?: RoomPrices };

export type {
  SpecialRequestAddonSnapshot,
  SpecialRequestCategory,
};

export const SPECIAL_REQUEST_ADDONS_SETTING_KEY = "special_request_addons";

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

export const specialRequestAddonSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, "Add-on ID is required")
    .max(64, "Add-on ID must be at most 64 characters")
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
      "Add-on ID may only contain letters, numbers, underscores, and hyphens",
    ),
  name: z
    .string()
    .trim()
    .min(1, "Add-on name is required")
    .max(120, "Add-on name must be at most 120 characters"),
  description: z.string().trim().max(500).optional().default(""),
  price: z
    .number({ invalid_type_error: "Add-on price must be a number" })
    .finite("Add-on price must be a valid finite number")
    .min(0, "Add-on price cannot be negative")
    .max(100_000_000, "Add-on price exceeds maximum allowed value"),
  enabled: z.boolean().optional().default(true),
  roomPrices: z.object({
    luxury: z.number().int().min(0).max(100_000_000),
    economy: z.number().int().min(0).max(100_000_000),
  }).optional(),
  category: z.enum(["accommodation", "transport", "other"]).optional().default("other"),
});

export const specialRequestAddonIdsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(20)
  .optional();

export function normalizeSpecialRequestAddons(
  raw: unknown,
): SpecialRequestAddonConfig[] {
  let source = raw;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      source = null;
    }
  }

  if (!Array.isArray(source) || source.length === 0) {
    return DEFAULT_SPECIAL_REQUEST_ADDONS.map((item) => ({ ...item }));
  }

  const normalized: SpecialRequestAddonConfig[] = [];
  const seen = new Set<string>();

  for (const item of source) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().slice(0, 64) : "";
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 120) : "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);

    const rawPrice = Number(rec.price);
    const price =
      Number.isFinite(rawPrice) && rawPrice >= 0 ? Math.round(rawPrice) : 0;
    const description =
      typeof rec.description === "string"
        ? rec.description.trim().slice(0, 500)
        : "";
    const enabled = rec.enabled !== false;
    const cat = rec.category;
    const category: SpecialRequestCategory =
      cat === "accommodation" || cat === "transport" ? cat : "other";

    normalized.push({ id, name, description, price, enabled, category, ...readRoomPrices(id, rec.roomPrices) });
  }

  return normalized.length > 0
    ? normalized
    : DEFAULT_SPECIAL_REQUEST_ADDONS.map((item) => ({ ...item }));
}

export function validateSpecialRequestAddonsInput(
  raw: unknown,
):
  | { ok: true; addons: SpecialRequestAddonConfig[] }
  | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Special request add-ons must be an array." };
  }
  if (raw.length === 0) {
    return {
      ok: false,
      error:
        "At least one special request add-on is required. Disable add-ons instead of removing all.",
    };
  }
  if (raw.length > 50) {
    return {
      ok: false,
      error: "A maximum of 50 special request add-ons is allowed.",
    };
  }

  const parsed: SpecialRequestAddonConfig[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const res = specialRequestAddonSchema.safeParse(raw[i]);
    if (!res.success) {
      const issue = res.error.issues[0];
      return {
        ok: false,
        error: `Invalid add-on at index ${i}: ${issue?.message ?? "invalid fields"}`,
      };
    }
    const item = res.data;
    if (seen.has(item.id)) {
      return {
        ok: false,
        error: `Duplicate special request add-on ID "${item.id}".`,
      };
    }
    seen.add(item.id);
    parsed.push({
      id: item.id,
      name: item.name,
      description: item.description,
      price: Math.round(item.price),
      ...readRoomPrices(item.id, item.roomPrices),
      enabled: item.enabled,
      category: item.category,
    });
  }

  return { ok: true, addons: parsed };
}

type SettingsExecutor = {
  query: {
    siteSettingsTable: {
      findFirst: typeof db.query.siteSettingsTable.findFirst;
    };
  };
};

export async function getSpecialRequestAddons(
  executor: SettingsExecutor = db,
): Promise<SpecialRequestAddonConfig[]> {
  const row = await executor.query.siteSettingsTable.findFirst({
    where: eq(siteSettingsTable.key, SPECIAL_REQUEST_ADDONS_SETTING_KEY),
  });
  return normalizeSpecialRequestAddons(row?.value);
}

export interface ResolvedSpecialRequests {
  addons: SpecialRequestAddonSnapshot[];
  perPilgrimTotalNgn: number;
  perPilgrimTotalKobo: number;
}

export function resolveSelectedSpecialRequests(
  catalog: SpecialRequestAddonConfig[],
  selectedIds?: readonly string[] | null,
  packageName?: string,
): ResolvedSpecialRequests {
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
    return { addons: [], perPilgrimTotalNgn: 0, perPilgrimTotalKobo: 0 };
  }

  const requested = new Set<string>();
  for (const rawId of selectedIds) {
    if (typeof rawId !== "string") continue;
    const trimmed = rawId.trim();
    if (trimmed) requested.add(trimmed);
  }
  if (requested.size === 0) {
    return { addons: [], perPilgrimTotalNgn: 0, perPilgrimTotalKobo: 0 };
  }

  const addons: SpecialRequestAddonSnapshot[] = [];
  const seen = new Set<string>();
  let perPilgrimTotalKobo = 0;

  for (const entry of packageAddons(catalog, packageName)) {
    if (!entry || !entry.enabled || !entry.id) continue;
    if (!requested.has(entry.id) || seen.has(entry.id)) continue;
    seen.add(entry.id);

    const safePriceNgn =
      Number.isFinite(entry.price) && entry.price >= 0
        ? Math.round(entry.price)
        : 0;
    addons.push({
      id: entry.id,
      name: entry.name,
      price: safePriceNgn,
      category: entry.category,
    });
    perPilgrimTotalKobo += Math.round(safePriceNgn * 100);
  }

  return {
    addons,
    perPilgrimTotalNgn: perPilgrimTotalKobo / 100,
    perPilgrimTotalKobo,
  };
}

export function parseBookingSpecialRequestSnapshots(
  raw: unknown,
): SpecialRequestAddonSnapshot[] {
  let source = raw;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];

  return source
    .filter(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === "object",
    )
    .map((item) => ({
      id: typeof item.id === "string" ? item.id : "",
      name: typeof item.name === "string" ? item.name : "Special Request",
      price:
        Number.isFinite(Number(item.price)) && Number(item.price) >= 0
          ? Number(item.price)
          : 0,
      category: (item.category === "accommodation" ||
      item.category === "transport"
        ? item.category
        : "other") as SpecialRequestCategory,
    }))
    .filter((item) => item.id || item.name);
}
