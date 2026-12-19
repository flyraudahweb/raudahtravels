import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const settingsStore = vi.hoisted(
  () => new Map<string, { id: string; key: string; value: unknown }>(),
);

vi.mock("@workspace/db", () => ({
  siteSettingsTable: {
    id: "id",
    key: "key",
    value: "value",
  },
  db: {
    query: {
      siteSettingsTable: {
        findFirst: vi.fn(async () => settingsStore.get("special_request_addons")),
      },
    },
  },
}));

import {
  DEFAULT_SPECIAL_REQUEST_ADDONS,
  SPECIAL_REQUEST_ADDONS_SETTING_KEY,
  getSpecialRequestAddons,
  normalizeSpecialRequestAddons,
  parseBookingSpecialRequestSnapshots,
  resolveSelectedSpecialRequests,
  specialRequestAddonIdsSchema,
  validateSpecialRequestAddonsInput,
  type SpecialRequestAddonConfig,
} from "../src/services/specialRequests";

import {
  DEFAULT_SPECIAL_REQUEST_ADDONS as WEB_DEFAULT_SPECIAL_REQUEST_ADDONS,
  calculateSpecialRequestsTotal as webCalculateSpecialRequestsTotal,
  parseBookingSpecialRequests as webParseBookingSpecialRequests,
  parseSpecialRequestAddons as webParseSpecialRequestAddons,
} from "../../raudah-travels/src/lib/specialRequests";

describe("Special Request Add-ons — backend service & shared contract", () => {
  beforeEach(() => {
    settingsStore.clear();
  });

  it.each([
    ["November 24th Luxury", 1_000_000],
    ["December 16th ECONOMY", 800_000],
    ["Other package", 500_000],
  ] as const)("quotes and records matching per-pilgrim room upgrades for %s", (name, price) => {
    const ids = ["two_person_room", "speed_train"];
    const web = webParseSpecialRequestAddons(DEFAULT_SPECIAL_REQUEST_ADDONS, name);
    const saved = resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, ids, name);
    expect(webCalculateSpecialRequestsTotal(web, ids)).toBe(price + 200_000);
    expect(saved.addons.map(a => a.price)).toEqual([price, 200_000]);
    expect(saved.perPilgrimTotalKobo).toBe((price + 200_000) * 100);
  });

  it("locks room prices and restricts accommodation and transport to the supported options", () => {
    const item = { ...DEFAULT_SPECIAL_REQUEST_ADDONS[0], roomPrices: { luxury: 1200000, economy: 900000 } };
    expect(validateSpecialRequestAddonsInput([item]).ok).toBe(false);
    expect(validateSpecialRequestAddonsInput([{ ...DEFAULT_SPECIAL_REQUEST_ADDONS[0], price: 1 }]).ok).toBe(false);
    expect(validateSpecialRequestAddonsInput([{ ...DEFAULT_SPECIAL_REQUEST_ADDONS[1], id: "bus" }]).ok).toBe(false);
    const catalog = normalizeSpecialRequestAddons([item, { ...item, id: "single" }, { ...item, id: "bus", category: "transport" }]);
    expect(catalog.map(item => item.id)).toEqual(["two_person_room", "speed_train"]);
    expect(webParseSpecialRequestAddons(catalog, "Luxury")[0].price).toBe(1000000);
    expect(resolveSelectedSpecialRequests(catalog, [item.id], "Economy").perPilgrimTotalNgn).toBe(800000);
  });

  describe("Default catalog", () => {
    it("exposes two_person_room (500,000 NGN) and speed_train (200,000 NGN)", () => {
      expect(DEFAULT_SPECIAL_REQUEST_ADDONS).toHaveLength(2);

      const twoPersonRoom = DEFAULT_SPECIAL_REQUEST_ADDONS.find(
        (a) => a.id === "two_person_room",
      );
      const speedTrain = DEFAULT_SPECIAL_REQUEST_ADDONS.find(
        (a) => a.id === "speed_train",
      );

      expect(twoPersonRoom).toEqual({
        id: "two_person_room",
        name: "2-Person Room Upgrade",
        description:
          "Upgrade from the standard 4-person shared room to a 2-person room.",
        price: 500_000,
        enabled: true,
        category: "accommodation",
      });

      expect(speedTrain).toEqual({
        id: "speed_train",
        name: "Speed Train",
        description:
          "Travel by high-speed train between Makkah and Madinah.",
        price: 200_000,
        enabled: true,
        category: "transport",
      });
    });

    it("matches the frontend default catalog 1:1", () => {
      expect(WEB_DEFAULT_SPECIAL_REQUEST_ADDONS).toEqual(
        DEFAULT_SPECIAL_REQUEST_ADDONS,
      );
    });
  });

  describe("normalizeSpecialRequestAddons", () => {
    it("falls back to fresh default clones when raw is null, undefined, empty, or malformed", () => {
      for (const bad of [null, undefined, "", "not-json", {}, [], [null, 42]]) {
        const result = normalizeSpecialRequestAddons(bad);
        expect(result).toEqual(DEFAULT_SPECIAL_REQUEST_ADDONS);
        // Ensure returned entries are cloned (mutating result cannot corrupt defaults)
        result[0].price = 999;
        expect(DEFAULT_SPECIAL_REQUEST_ADDONS[0].price).toBe(500_000);
      }
    });

    it("parses valid edits, custom add-ons, and JSON-encoded strings", () => {
      const custom = [
        {
          id: "two_person_room",
          name: " 2-Person Room Upgrade ",
          description: " Deluxe 2-bed room ",
          price: 650_000.4,
          enabled: true,
          category: "accommodation",
        },
        {
          id: "wheelchair_assist",
          name: "Wheelchair Assistance",
          description: "Dedicated mobility assistant",
          price: 75_000,
          enabled: false,
          category: "unknown_cat",
        },
      ];

      const fromArray = normalizeSpecialRequestAddons(custom);
      const fromJson = normalizeSpecialRequestAddons(JSON.stringify(custom));

      const expected: SpecialRequestAddonConfig[] = [
        ...DEFAULT_SPECIAL_REQUEST_ADDONS,
        {
          id: "wheelchair_assist",
          name: "Wheelchair Assistance",
          description: "Dedicated mobility assistant",
          price: 75_000,
          enabled: false,
          category: "other",
        },
      ];

      expect(fromArray).toEqual(expected);
      expect(fromJson).toEqual(expected);
    });

    it("deduplicates entries by trimmed ID (keeping first valid occurrence)", () => {
      const result = normalizeSpecialRequestAddons([
        {
          id: "vip_transport",
          name: "VIP Transport First",
          description: "First",
          price: 250_000,
          enabled: true,
          category: "transport",
        },
        {
          id: " vip_transport ",
          name: "VIP Transport Duplicate",
          description: "Duplicate",
          price: 100,
          enabled: true,
          category: "transport",
        },
      ]);

      expect(result).toHaveLength(2);
      expect(result[1]).toMatchObject({ id: "speed_train", name: "Speed Train", price: 250_000 });
    });

    it("clamps negative, NaN, and non-finite prices to 0 and skips entries with missing id/name", () => {
      const result = normalizeSpecialRequestAddons([
        { id: "", name: "Missing ID", price: 100_000 },
        { id: "missing_name", name: "   ", price: 100_000 },
        { id: "neg_price", name: "Negative Price", price: -50_000 },
        { id: "nan_price", name: "NaN Price", price: Number.NaN },
        { id: "inf_price", name: "Infinite Price", price: Number.POSITIVE_INFINITY },
        { id: "str_nan", name: "String NaN", price: "abc" },
      ]);

      expect(result.map((r) => ({ id: r.id, price: r.price }))).toEqual([
        { id: "two_person_room", price: 500_000 },
        { id: "speed_train", price: 200_000 },
        { id: "neg_price", price: 0 },
        { id: "nan_price", price: 0 },
        { id: "inf_price", price: 0 },
        { id: "str_nan", price: 0 },
      ]);
    });
  });

  describe("validateSpecialRequestAddonsInput (Admin PUT validation)", () => {
    it("accepts valid edits and custom add-ons, trimming strings and rounding prices", () => {
      const res = validateSpecialRequestAddonsInput([
        {
          id: "two_person_room",
          name: " 2-Person Room ",
          description: " Upgraded ",
          price: 500_000,
          enabled: true,
          category: "accommodation",
        },
        {
          id: "fast_track_visa",
          name: "Fast-Track Visa",
          price: 120_000.6,
          category: "other",
        },
      ]);

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.addons).toHaveLength(3);
        expect(res.addons[0].name).toBe("2-Person Room Upgrade");
        expect(res.addons[2]).toEqual({
          id: "fast_track_visa",
          name: "Fast-Track Visa",
          description: "",
          price: 120_001,
          enabled: true,
          category: "other",
        });
      }
    });

    it("rejects negative prices, NaN/Infinity, empty arrays, non-arrays, duplicate IDs, and invalid IDs", () => {
      expect(validateSpecialRequestAddonsInput(null).ok).toBe(false);
      expect(validateSpecialRequestAddonsInput([]).ok).toBe(false);

      expect(
        validateSpecialRequestAddonsInput([
          { id: "two_person_room", name: "Room", price: -1, enabled: true, category: "accommodation" },
        ]).ok,
      ).toBe(false);

      expect(
        validateSpecialRequestAddonsInput([
          { id: "two_person_room", name: "Room", price: Number.NaN, enabled: true, category: "accommodation" },
        ]).ok,
      ).toBe(false);

      expect(
        validateSpecialRequestAddonsInput([
          { id: "two_person_room", name: "Room", price: Number.POSITIVE_INFINITY, enabled: true, category: "accommodation" },
        ]).ok,
      ).toBe(false);

      expect(
        validateSpecialRequestAddonsInput([
          { id: "bad id with spaces!", name: "Bad", price: 1000, enabled: true, category: "other" },
        ]).ok,
      ).toBe(false);

      expect(
        validateSpecialRequestAddonsInput([
          { id: "dup_id", name: "First", price: 1000, enabled: true, category: "other" },
          { id: "dup_id", name: "Second", price: 2000, enabled: true, category: "other" },
        ]).ok,
      ).toBe(false);
    });

    it("validates specialRequestAddonIdsSchema payload constraints", () => {
      expect(specialRequestAddonIdsSchema.safeParse(undefined).success).toBe(true);
      expect(specialRequestAddonIdsSchema.safeParse([]).success).toBe(true);
      expect(
        specialRequestAddonIdsSchema.safeParse(["two_person_room", "vip_transport"]).success,
      ).toBe(true);
      expect(specialRequestAddonIdsSchema.safeParse([""]).success).toBe(false);
      expect(
        specialRequestAddonIdsSchema.safeParse(Array.from({ length: 21 }, (_, i) => `id_${i}`)).success,
      ).toBe(false);
    });
  });

  describe("resolveSelectedSpecialRequests (authoritative server pricing)", () => {
    it("returns empty/zero totals when nothing is selected", () => {
      expect(resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, [])).toEqual({
        addons: [],
        perPilgrimTotalNgn: 0,
        perPilgrimTotalKobo: 0,
      });
      expect(resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, undefined)).toEqual({
        addons: [],
        perPilgrimTotalNgn: 0,
        perPilgrimTotalKobo: 0,
      });
    });

    it("resolves a single addon accurately in NGN and kobo", () => {
      const room = resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, [
        "two_person_room",
      ]);
      expect(room).toEqual({
        addons: [
          {
            id: "two_person_room",
            name: "2-Person Room Upgrade",
            price: 500_000,
            category: "accommodation",
          },
        ],
        perPilgrimTotalNgn: 500_000,
        perPilgrimTotalKobo: 50_000_000,
      });

      const transport = resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, [
        "speed_train",
      ]);
      expect(transport.perPilgrimTotalNgn).toBe(200_000);
      expect(transport.perPilgrimTotalKobo).toBe(20_000_000);
    });

    it("resolves both default addons to 700,000 NGN / 70,000,000 kobo and scales cleanly for multi-pilgrim bookings", () => {
      const both = resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, [
        "speed_train",
        "two_person_room",
      ]);

      expect(both.addons.map((a) => a.id)).toEqual(["two_person_room", "speed_train"]);
      expect(both.perPilgrimTotalNgn).toBe(700_000);
      expect(both.perPilgrimTotalKobo).toBe(70_000_000);

      // Multi-pilgrim multiplication (e.g. 3 adult pilgrims)
      const pilgrimCount = 3;
      expect(both.perPilgrimTotalKobo * pilgrimCount).toBe(210_000_000);
      expect((both.perPilgrimTotalKobo * pilgrimCount) / 100).toBe(2_100_000);
    });

    it("deduplicates repeated IDs so a client cannot inflate or double-charge", () => {
      const resolved = resolveSelectedSpecialRequests(DEFAULT_SPECIAL_REQUEST_ADDONS, [
        "two_person_room",
        "two_person_room",
        " two_person_room ",
        "speed_train",
        "speed_train",
      ]);

      expect(resolved.addons).toHaveLength(2);
      expect(resolved.perPilgrimTotalNgn).toBe(700_000);
      expect(resolved.perPilgrimTotalKobo).toBe(70_000_000);
    });

    it("ignores disabled add-ons and unknown IDs", () => {
      const catalog: SpecialRequestAddonConfig[] = [
        { ...DEFAULT_SPECIAL_REQUEST_ADDONS[0], enabled: false },
        { ...DEFAULT_SPECIAL_REQUEST_ADDONS[1], enabled: true },
      ];

      const resolved = resolveSelectedSpecialRequests(catalog, [
        "two_person_room",
        "speed_train",
        "non_existent_addon",
        "__proto__",
      ]);

      expect(resolved.addons).toEqual([
        {
          id: "speed_train",
          name: "Speed Train",
          price: 200_000,
          category: "transport",
        },
      ]);
      expect(resolved.perPilgrimTotalNgn).toBe(200_000);
      expect(resolved.perPilgrimTotalKobo).toBe(20_000_000);
    });

    it("ignores stale room overrides, keeps the transport price and preserves snapshots", () => {
      const catalog: SpecialRequestAddonConfig[] = [
        {
          id: "two_person_room",
          name: "2-Person Room Upgrade",
          description: "Custom admin price",
          price: 625_000,
          enabled: true,
          category: "accommodation",
        },
        {
          id: "vip_transport",
          name: "VIP Transport",
          description: "Custom VIP rate",
          price: 275_000,
          enabled: true,
          category: "transport",
        },
      ];

      const resolved = resolveSelectedSpecialRequests(catalog, [
        "two_person_room",
        "speed_train",
      ]);

      expect(resolved.perPilgrimTotalNgn).toBe(775_000);
      expect(resolved.perPilgrimTotalKobo).toBe(77_500_000);

      // Mutating catalog afterwards must NOT affect the stored booking snapshot
      catalog[0].price = 999_999;
      catalog[0].name = "Mutated Name";
      expect(resolved.addons[0]).toEqual({
        id: "two_person_room",
        name: "2-Person Room Upgrade",
        price: 500_000,
        category: "accommodation",
      });
    });
  });

  describe("getSpecialRequestAddons & parseBookingSpecialRequestSnapshots", () => {
    it("reads catalog from site_settings and falls back to defaults when missing", async () => {
      const defaultCatalog = await getSpecialRequestAddons();
      expect(defaultCatalog).toEqual(DEFAULT_SPECIAL_REQUEST_ADDONS);

      settingsStore.set(SPECIAL_REQUEST_ADDONS_SETTING_KEY, {
        id: "row-1",
        key: SPECIAL_REQUEST_ADDONS_SETTING_KEY,
        value: [
          {
            id: "two_person_room",
            name: "2-Person Room Upgrade",
            description: "Updated",
            price: 600_000,
            enabled: true,
            category: "accommodation",
          },
        ],
      });

      const storedCatalog = await getSpecialRequestAddons();
      expect(storedCatalog).toEqual(DEFAULT_SPECIAL_REQUEST_ADDONS);
    });

    it("safely parses booking snapshots including legacy null/undefined and stringified JSON", () => {
      expect(parseBookingSpecialRequestSnapshots(null)).toEqual([]);
      expect(parseBookingSpecialRequestSnapshots(undefined)).toEqual([]);
      expect(parseBookingSpecialRequestSnapshots("bad-json")).toEqual([]);

      const sample = [
        { id: "two_person_room", name: "2-Person Room Upgrade", price: 500_000, category: "accommodation" },
        { id: "bad_price", name: "Bad Price", price: -100, category: "invalid" },
      ];

      expect(parseBookingSpecialRequestSnapshots(sample)).toEqual([
        { id: "two_person_room", name: "2-Person Room Upgrade", price: 500_000, category: "accommodation" },
        { id: "bad_price", name: "Bad Price", price: 0, category: "other" },
      ]);
      expect(parseBookingSpecialRequestSnapshots(JSON.stringify(sample))).toEqual(
        parseBookingSpecialRequestSnapshots(sample),
      );
    });
  });

  describe("Frontend helper parity (artifacts/raudah-travels/src/lib/specialRequests.ts)", () => {
    it("matches backend normalization across defaults, custom edits, duplicates, and invalid prices", () => {
      const cases: unknown[] = [
        null,
        undefined,
        [],
        [
          {
            id: "two_person_room",
            name: "2-Person Room Upgrade",
            description: "Custom",
            price: 575_000.4,
            enabled: true,
            category: "accommodation",
          },
          {
            id: "two_person_room",
            name: "Duplicate",
            description: "Ignored",
            price: 100,
            enabled: true,
            category: "accommodation",
          },
          {
            id: "vip_transport",
            name: "VIP Transport",
            description: "Disabled",
            price: 200_000,
            enabled: false,
            category: "transport",
          },
          {
            id: "neg_addon",
            name: "Negative",
            description: "",
            price: -500,
            enabled: true,
            category: "weird",
          },
          {
            id: "nan_addon",
            name: "NaN",
            description: "",
            price: Number.NaN,
            enabled: true,
            category: "other",
          },
        ],
      ];

      for (const raw of cases) {
        expect(webParseSpecialRequestAddons(raw)).toEqual(
          normalizeSpecialRequestAddons(raw),
        );
      }
    });

    it("matches backend resolved per-pilgrim NGN totals for every selection scenario", () => {
      const catalog: SpecialRequestAddonConfig[] = [
        { ...DEFAULT_SPECIAL_REQUEST_ADDONS[0], price: 525_000, enabled: true },
        { ...DEFAULT_SPECIAL_REQUEST_ADDONS[1], price: 225_000, enabled: true },
        {
          id: "disabled_addon",
          name: "Disabled",
          description: "",
          price: 100_000,
          enabled: false,
          category: "other",
        },
      ];

      const selectionCases: string[][] = [
        [],
        ["two_person_room"],
        ["speed_train"],
        ["two_person_room", "speed_train"],
        ["two_person_room", "two_person_room", "speed_train"],
        ["disabled_addon", "unknown_id"],
        ["two_person_room", "disabled_addon", "unknown_id"],
      ];

      for (const ids of selectionCases) {
        const backend = resolveSelectedSpecialRequests(catalog, ids);
        const frontend = webCalculateSpecialRequestsTotal(webParseSpecialRequestAddons(catalog), ids);
        expect(frontend).toBe(backend.perPilgrimTotalNgn);
      }
    });

    it("handles legacy empty booking snapshots gracefully in parseBookingSpecialRequests", () => {
      expect(webParseBookingSpecialRequests(null)).toEqual([]);
      expect(webParseBookingSpecialRequests(undefined)).toEqual([]);
      expect(webParseBookingSpecialRequests([])).toEqual([]);
      expect(
        webParseBookingSpecialRequests([
          { id: "vip_transport", name: "VIP Transport", price: 200_000, category: "transport" },
        ]),
      ).toEqual([
        { id: "vip_transport", name: "VIP Transport", price: 200_000, category: "transport" },
      ]);
    });
  });

  describe("SQL migration 0027_special_request_addons.sql syntax & idempotency", () => {
    const migrationPath = path.resolve(
      process.cwd(),
      "../../lib/db/drizzle/0027_special_request_addons.sql",
    );
    const sqlText = readFileSync(migrationPath, "utf8");

    it("adds bookings columns idempotently with safe defaults", () => {
      expect(sqlText).toMatch(
        /ALTER TABLE bookings ADD COLUMN IF NOT EXISTS special_request_addons jsonb DEFAULT '\[\]'::jsonb;/i,
      );
      expect(sqlText).toMatch(
        /ALTER TABLE bookings ADD COLUMN IF NOT EXISTS special_request_total numeric\(12,\s*2\) NOT NULL DEFAULT 0;/i,
      );
    });

    it("converts the original idempotent seed to the current catalogue", () => {
      expect(sqlText).toMatch(/INSERT INTO site_settings\s*\(\s*id,\s*key,\s*value,\s*updated_at\s*\)/i);
      expect(sqlText).toMatch(/ON CONFLICT\s*\(\s*key\s*\)\s*DO NOTHING;/i);

      const jsonMatch = sqlText.match(/'(\[\s*\{[\s\S]*?\}\s*\])'::json/i);
      expect(jsonMatch).not.toBeNull();

      const seeded = JSON.parse(jsonMatch![1]);
      expect(normalizeSpecialRequestAddons(seeded)).toEqual(DEFAULT_SPECIAL_REQUEST_ADDONS);
    });
  });
});
