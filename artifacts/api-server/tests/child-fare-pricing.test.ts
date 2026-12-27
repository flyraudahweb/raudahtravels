import { describe, expect, it } from "vitest";
import {
  assistedPrice,
  childFareNgn,
  DEFAULT_CHILD_FARE_NGN,
  detectPilgrimTypeFromDob,
  validateChildInfantPricingSetting,
  validatePackagePricingOverrides,
} from "../src/services/registration/pricing";
import {
  childFareSupplements,
  detectPilgrimType,
  resolveChildFare,
  resolveTravellerFare,
} from "../../raudah-travels/src/lib/package-registration";

const reader = (value?: unknown) =>
  ({ query: { siteSettingsTable: { findFirst: async () => (value === undefined ? undefined : { value }) } } }) as any;

describe("child and infant full fare is identical in every booking flow", () => {
  it("uses package override, then global setting, then default", () => {
    expect(childFareNgn({ childPrice: 900000 }, { childPrice: 1000000 }, "child")).toBe(900000);
    expect(childFareNgn({ childPrice: 0 }, { childPrice: 1000000 }, "child")).toBe(0);
    expect(childFareNgn({ childPrice: "" }, { childPrice: 1000000 }, "child")).toBe(1000000);
    expect(childFareNgn({}, { childPrice: 1000000 }, "child")).toBe(1000000);
    expect(childFareNgn({}, JSON.stringify({ childPrice: 950000, infantPrice: 120000 }), "infant")).toBe(120000);
    expect(childFareNgn(null, null, "infant")).toBe(DEFAULT_CHILD_FARE_NGN);
    expect(childFareNgn({ childPrice: -5 }, null, "child")).toBe(DEFAULT_CHILD_FARE_NGN);
    expect(childFareNgn({ childPrice: "invalid" }, null, "child")).toBe(DEFAULT_CHILD_FARE_NGN);
  });

  it("charges the full fare for children and infants, never fare plus package price", async () => {
    const settings = { childPrice: 1100000, infantPrice: 150000 };
    expect(await assistedPrice(reader(settings), "2000000", {}, "child")).toBe(1100000);
    expect(await assistedPrice(reader(settings), "2000000", {}, "infant")).toBe(150000);
    expect(await assistedPrice(reader(settings), "2000000", { childPrice: 800000 }, "child")).toBe(800000);
    expect(await assistedPrice(reader(settings), "2000000", { childPrice: 0 }, "child")).toBe(0);
    expect(await assistedPrice(reader(settings), "2000000", { childPrice: "" }, "child")).toBe(1100000);
    expect(await assistedPrice(reader(settings), "2000000", {}, "adult")).toBe(2000000);
    expect(await assistedPrice(reader(settings), "2000000", {}, undefined)).toBe(2000000);
    expect(await assistedPrice(reader(), "2000000", {}, "child")).toBe(DEFAULT_CHILD_FARE_NGN);
  });

  it("matches frontend resolveChildFare, resolveTravellerFare, and childFareSupplements with server childFareNgn", () => {
    const pkg = 2000000;
    const overrides = { childPrice: 800000 };
    const defaults = { childPrice: 1100000, infantPrice: 150000 };

    expect(resolveChildFare(overrides, defaults, "child")).toBe(childFareNgn(overrides, defaults, "child"));
    expect(resolveChildFare(overrides, defaults, "infant")).toBe(childFareNgn(overrides, defaults, "infant"));
    expect(resolveChildFare(JSON.stringify(overrides), JSON.stringify(defaults), "child")).toBe(800000);
    expect(resolveChildFare(JSON.stringify(overrides), JSON.stringify(defaults), "infant")).toBe(150000);
    expect(resolveChildFare({ childPrice: 0 }, defaults, "child")).toBe(0);
    expect(resolveChildFare({ childPrice: "" as any }, defaults, "child")).toBe(1100000);
    expect(resolveChildFare(null, null, "child")).toBe(DEFAULT_CHILD_FARE_NGN);

    expect(resolveTravellerFare(pkg, overrides, defaults, "adult")).toBe(pkg);
    expect(resolveTravellerFare(pkg, overrides, defaults, "child")).toBe(800000);
    expect(resolveTravellerFare(pkg, overrides, defaults, "infant")).toBe(150000);

    const s = childFareSupplements(pkg, overrides, defaults);
    expect(pkg + s.childPrice).toBe(800000);
    expect(pkg + s.infantPrice).toBe(150000);
    const d = childFareSupplements(pkg, null, null);
    expect(pkg + d.childPrice).toBe(DEFAULT_CHILD_FARE_NGN);
  });

  it("classifies child and infant DOBs identically on server and frontend", () => {
    const today = "2026-06-01";
    const cases: Array<[string | undefined, "adult" | "child" | "infant"]> = [
      ["2024-06-02", "infant"],
      ["2024-06-01", "child"],
      [" 2018-06-01 ", "child"],
      ["2014-06-02", "child"],
      ["2014-06-01", "adult"],
      ["1990-01-01", "adult"],
      ["2099-01-01", "adult"],
      ["2026-02-30", "adult"],
      [undefined, "adult"],
    ];
    for (const [dob, expected] of cases) {
      expect(detectPilgrimTypeFromDob(dob, today)).toBe(expected);
      if (dob && dob.trim() === dob && dob !== "2026-02-30") {
        expect(detectPilgrimType(dob, today)).toBe(expected);
      }
    }
  });

  it("validates child_infant_pricing settings and package pricingOverrides strictly", () => {
    expect(validateChildInfantPricingSetting({ childPrice: 1200000, infantPrice: 0 })).toEqual({
      ok: true,
      value: { childPrice: 1200000, infantPrice: 0 },
    });
    expect(validateChildInfantPricingSetting({ childPrice: "", infantPrice: 150000 })).toEqual({
      ok: true,
      value: { infantPrice: 150000 },
    });
    expect(validateChildInfantPricingSetting({ childPrice: -100 }).ok).toBe(false);
    expect(validateChildInfantPricingSetting({ childPrice: "abc" }).ok).toBe(false);
    expect(validateChildInfantPricingSetting({ infantPrice: true }).ok).toBe(false);
    expect(validateChildInfantPricingSetting("not-json").ok).toBe(false);

    expect(validatePackagePricingOverrides(JSON.stringify({ childPrice: 800000, infantPrice: "" }))).toEqual({
      ok: true,
      value: { childPrice: 800000 },
    });
    expect(validatePackagePricingOverrides({ childPrice: 0, infantPrice: null })).toEqual({
      ok: true,
      value: { childPrice: 0 },
    });
    expect(validatePackagePricingOverrides({ childPrice: -1 }).ok).toBe(false);
    expect(validatePackagePricingOverrides({ infantPrice: Number.NaN }).ok).toBe(false);
    expect(validatePackagePricingOverrides("[1,2]").ok).toBe(false);
  });
});
