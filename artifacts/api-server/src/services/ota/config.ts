import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { db, siteSettingsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { OtaError } from "./provider";
import { DUFFEL_EVENTS } from "./duffelWebhookProtocol";
import { otaAppOrigin } from "./appOrigin";

export const OTA_CONFIG_KEY = "ota_config";
// Initial operator-editable selling rates approved on 2026-10-29.
// Market references never overwrite these or an existing admin rate map.
export const DEFAULT_OTA_RATES = {
  NGN: 1,
  USD: 1344.79,
  GBP: 1791.6,
  EUR: 1500.71,
  SAR: 358.62,
  AED: 366.18,
};
export const OTA_SECRET_FIELDS = [
  "duffelToken",
  "duffelTestToken",
  "duffelLiveToken",
  "bilalTestToken",
  "bilalLiveToken",
  "nuiteeTestToken",
  "nuiteeLiveToken",
  "travelportTestClientSecret",
  "travelportTestPassword",
  "travelportLiveClientSecret",
  "travelportLivePassword",
  "webhookTestSecret",
  "webhookLiveSecret",
] as const;
export const travelPublicStatusSchema = z.enum([
  "live",
  "coming_soon",
  "disabled",
]);
export type TravelPublicStatus = z.infer<typeof travelPublicStatusSchema>;
export const OTA_VISIBILITY_FIELDS = [
  "flightsPublicStatus",
  "hotelsPublicStatus",
  "travelComingSoonMessage",
] as const;
export const configSchema = z
  .object({
    flightsPublicStatus: travelPublicStatusSchema.default("live"),
    hotelsPublicStatus: travelPublicStatusSchema.default("live"),
    travelComingSoonMessage: z.string().trim().max(320).default(""),
    flightsEnabled: z.boolean().default(true),
    primaryFlightsEnabled: z.boolean().default(true),
    bilalFlightsEnabled: z.boolean().default(true),
    bilalMode: z.enum(["inherit", "test", "live"]).default("inherit"),
    bilalSalesEnabled: z.boolean().default(false),
    bilalAirports: z
      .array(z.string().regex(/^[A-Z]{3}$/))
      .min(2)
      .max(50)
      .refine((codes) => new Set(codes).size === codes.length)
      .default(["LOS", "ABV", "KAN", "PHC"]),
    bilalTestToken: z.string().trim().max(512).default(""),
    bilalLiveToken: z.string().trim().max(512).default(""),
    hotelsEnabled: z.boolean().default(false),
    nuiteeHotelsEnabled: z.boolean().default(false),
    nuiteeSalesEnabled: z.boolean().default(false),
    nuiteeFlightsEnabled: z.boolean().default(false),
    nuiteeFlightSalesEnabled: z.boolean().default(false),
    nuiteeFlightMode: z.enum(["test", "live"]).default("test"),
    nuiteeFlightMarkupPercent: z.number().min(0).max(50).default(10),
    nuiteeMode: z.enum(["test", "live"]).default("test"),
    nuiteeTestToken: z.string().trim().max(512).default(""),
    nuiteeLiveToken: z.string().trim().max(512).default(""),
    nuiteeMarkupPercent: z.number().min(0).max(50).default(0),
    travelportFlightsEnabled: z.boolean().default(false),
    travelportSalesEnabled: z.boolean().default(false),
    travelportHotelsEnabled: z.boolean().default(false),
    travelportHotelSalesEnabled: z.boolean().default(false),
    travelportHotelMarkupPercent: z.number().min(0).max(50).default(10),
    travelportMode: z.enum(["test", "live"]).default("test"),
    travelportMarkupPercent: z.number().min(0).max(50).default(10),
    travelportContentSources: z
      .array(z.enum(["GDS", "NDC"]))
      .min(1)
      .max(2)
      .refine((sources) => new Set(sources).size === sources.length)
      .default(["GDS", "NDC"]),
    travelportTestClientId: z.string().trim().max(256).default(""),
    travelportTestClientSecret: z.string().trim().max(512).default(""),
    travelportTestUsername: z.string().trim().max(256).default(""),
    travelportTestPassword: z.string().trim().max(512).default(""),
    travelportTestPcc: z.string().trim().max(32).default(""),
    travelportTestAccessGroup: z.string().trim().max(128).default(""),
    travelportLiveClientId: z.string().trim().max(256).default(""),
    travelportLiveClientSecret: z.string().trim().max(512).default(""),
    travelportLiveUsername: z.string().trim().max(256).default(""),
    travelportLivePassword: z.string().trim().max(512).default(""),
    travelportLivePcc: z.string().trim().max(32).default(""),
    travelportLiveAccessGroup: z.string().trim().max(128).default(""),
    salesEnabled: z.boolean().default(false),
    mode: z.enum(["test", "live"]).default("test"),
    duffelToken: z.string().trim().max(512).default(""),
    duffelTestToken: z.string().trim().max(512).default(""),
    duffelLiveToken: z.string().trim().max(512).default(""),
    webhookTestSecret: z.string().trim().max(512).default(""),
    webhookLiveSecret: z.string().trim().max(512).default(""),
    webhookTestId: z
      .string()
      .regex(/^(?:end_[A-Za-z0-9]+)?$/)
      .default(""),
    webhookLiveId: z
      .string()
      .regex(/^(?:end_[A-Za-z0-9]+)?$/)
      .default(""),
    webhookEvents: z
      .array(z.enum(DUFFEL_EVENTS))
      .min(1)
      .max(DUFFEL_EVENTS.length)
      .default([...DUFFEL_EVENTS]),
    rates: z
      .record(z.string().regex(/^[A-Z]{3}$/), z.number().positive().max(1e7))
      .default(() => ({ ...DEFAULT_OTA_RATES })),
    flightMarkupPercent: z.number().min(0).max(50).default(10),
    bilalMarkupPercent: z.number().min(0).max(50).default(10),
    hotelMarkupPercent: z.number().min(0).max(50).default(0),
    serviceFeeNgn: z.number().min(0).max(1000000).default(0),
    supportEmail: z.string().email().or(z.literal("")).default(""),
    supportPhone: z.string().max(50).default(""),
  })
  .strict();
export type OtaConfig = z.infer<typeof configSchema>;
export function requireLiveWebhook(config: OtaConfig) {
  if (config.mode === "live" && !config.webhookLiveSecret)
    throw new OtaError(
      "Live checkout requires a Duffel webhook signing secret.",
      503,
    );
}
export function duffelTokenForMode(c: OtaConfig, mode: "test" | "live") {
  const dedicated = mode === "test" ? c.duffelTestToken : c.duffelLiveToken;
  return (
    dedicated ||
    (c.duffelToken.startsWith(`duffel_${mode}_`) ? c.duffelToken : "")
  );
}
export function primaryFlightSearchReady(c: OtaConfig) {
  return (
    c.primaryFlightsEnabled && c.duffelToken.startsWith(`duffel_${c.mode}_`)
  );
}
// Duffel shares a sales switch across products. A saved flight must still
// respect the flight-specific switch even when Stays remains on.
export function duffelSalesEnabled(c: OtaConfig, kind: "flight" | "hotel") {
  return c.salesEnabled && (kind === "flight"
    ? c.flightsEnabled && c.primaryFlightsEnabled
    : c.hotelsEnabled);
}
export function duffelCheckoutReady(c: OtaConfig, kind: "flight" | "hotel") {
  return duffelSalesEnabled(c, kind) && c.duffelToken.startsWith(`duffel_${c.mode}_`) &&
    (c.mode === "test" || !!c.webhookLiveSecret);
}
export function bilalMode(c: OtaConfig): "test" | "live" {
  return c.bilalMode === "inherit" ? c.mode : c.bilalMode;
}
export function bilalTokenForMode(c: OtaConfig, mode = bilalMode(c)) {
  const token = mode === "test" ? c.bilalTestToken : c.bilalLiveToken;
  // The provider documents a sandbox prefix but does not document a live prefix.
  return /^[\x21-\x7e]+$/.test(token) &&
    /^sk_test_.+$/.test(token) === (mode === "test") &&
    token !== "sk_test_"
    ? token
    : "";
}
export function bilalFlightSearchReady(c: OtaConfig) {
  return c.bilalFlightsEnabled && !!bilalTokenForMode(c);
}
export function bilalFlightCheckoutReady(c: OtaConfig) {
  return c.bilalSalesEnabled && c.flightsEnabled && bilalFlightSearchReady(c);
}
function key() {
  if (!/^[a-f0-9]{64}$/i.test(process.env.SETTINGS_ENCRYPTION_KEY || ""))
    throw new Error("SETTINGS_ENCRYPTION_KEY must be configured");
  return Buffer.from(process.env.SETTINGS_ENCRYPTION_KEY!, "hex");
}
export function nuiteeTokenForMode(c: OtaConfig, mode = c.nuiteeMode) {
  const token = mode === "test" ? c.nuiteeTestToken : c.nuiteeLiveToken;
  return (mode === "test" ? /^(?:sand|sandbox)_[\w-]+$/ : /^prod_[\w-]+$/).test(
    token,
  )
    ? token
    : "";
}
export function nuiteeHotelSearchReady(c: OtaConfig) {
  return (
    c.nuiteeHotelsEnabled &&
    !!nuiteeTokenForMode(c) &&
    /^[a-f0-9]{64}$/i.test(process.env.SETTINGS_ENCRYPTION_KEY || "")
  );
}
export function nuiteeHotelCheckoutReady(c: OtaConfig) {
  return c.nuiteeSalesEnabled && nuiteeHotelSearchReady(c);
}
export function nuiteeFlightSearchReady(c: OtaConfig) {
  return (
    c.nuiteeFlightsEnabled &&
    !!nuiteeTokenForMode(c, c.nuiteeFlightMode) &&
    /^[a-f0-9]{64}$/i.test(process.env.SETTINGS_ENCRYPTION_KEY || "")
  );
}
export function nuiteeFlightCheckoutReady(c: OtaConfig) {
  return (
    c.flightsEnabled && c.nuiteeFlightSalesEnabled && nuiteeFlightSearchReady(c)
  );
}
const TRAVELPORT_PCC_REGEX = /^[a-zA-Z0-9]{3,4}_[a-zA-Z0-9]{2}$/;
export type TravelportCredentials = {
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  pcc: string;
  accessGroup: string;
};
export function travelportCredentialsForMode(
  c: OtaConfig,
  mode: "test" | "live" = c.travelportMode,
): TravelportCredentials | null {
  const clientId =
    mode === "test" ? c.travelportTestClientId : c.travelportLiveClientId;
  const clientSecret =
    mode === "test"
      ? c.travelportTestClientSecret
      : c.travelportLiveClientSecret;
  const username =
    mode === "test" ? c.travelportTestUsername : c.travelportLiveUsername;
  const password =
    mode === "test" ? c.travelportTestPassword : c.travelportLivePassword;
  const pcc = mode === "test" ? c.travelportTestPcc : c.travelportLivePcc;
  const accessGroup =
    mode === "test" ? c.travelportTestAccessGroup : c.travelportLiveAccessGroup;
  if (pcc && !TRAVELPORT_PCC_REGEX.test(pcc)) return null;
  if (!clientId || !clientSecret || !username || !password || !(pcc || accessGroup))
    return null;
  return { clientId, clientSecret, username, password, pcc, accessGroup };
}
export function travelportFlightSearchReady(c: OtaConfig): boolean {
  return (
    c.travelportFlightsEnabled &&
    !!travelportCredentialsForMode(c) &&
    /^[a-f0-9]{64}$/i.test(process.env.SETTINGS_ENCRYPTION_KEY || "")
  );
}
export function travelportFlightCheckoutReady(c: OtaConfig): boolean {
  return (
    c.flightsEnabled &&
    c.travelportSalesEnabled &&
    travelportFlightSearchReady(c)
  );
}
export function travelportHotelSearchReady(c: OtaConfig): boolean {
  return (
    c.travelportHotelsEnabled &&
    !!travelportCredentialsForMode(c) &&
    /^[a-f0-9]{64}$/i.test(process.env.SETTINGS_ENCRYPTION_KEY || "")
  );
}
export function travelportHotelCheckoutReady(c: OtaConfig): boolean {
  return c.travelportHotelSalesEnabled && travelportHotelSearchReady(c);
}
function crypt(value: string, decrypt = false) {
  if (decrypt) {
    const [version, iv, tag, body] = value.split(":");
    if (version !== "v1") throw new Error("Invalid OTA credential");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      key(),
      Buffer.from(iv, "hex"),
    );
    cipher.setAAD(Buffer.from(OTA_CONFIG_KEY));
    cipher.setAuthTag(Buffer.from(tag, "hex"));
    return Buffer.concat([
      cipher.update(Buffer.from(body, "hex")),
      cipher.final(),
    ]).toString("utf8");
  }
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(OTA_CONFIG_KEY));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${body.toString("hex")}`;
}
export async function getOtaConfig(): Promise<OtaConfig> {
  const row = await db.query.siteSettingsTable.findFirst({
    where: eq(siteSettingsTable.key, OTA_CONFIG_KEY),
  });
  return configFromStored(row?.value);
}
function configFromStored(value: unknown): OtaConfig {
  const stored = { ...((value as Record<string, unknown>) || {}) };
  for (const field of OTA_SECRET_FIELDS)
    if (stored[field]) stored[field] = crypt(String(stored[field]), true);
    else delete stored[field]; // Blank stored fields retain hosting credentials.
  const active = process.env.DUFFEL_API_TOKEN || "";
  const mode = stored.mode ?? process.env.OTA_MODE ?? "test";
  const config = configSchema.parse({
    duffelToken: process.env.DUFFEL_API_TOKEN || "",
    bilalTestToken: process.env.BILALSADASUB_TEST_API_TOKEN || "",
    bilalLiveToken: process.env.BILALSADASUB_LIVE_API_TOKEN || "",
    nuiteeTestToken: process.env.NUITEE_TEST_API_KEY || "",
    nuiteeLiveToken: process.env.NUITEE_LIVE_API_KEY || "",
    travelportTestClientId: process.env.TRAVELPORT_TEST_CLIENT_ID || "",
    travelportTestClientSecret: process.env.TRAVELPORT_TEST_CLIENT_SECRET || "",
    travelportTestUsername: process.env.TRAVELPORT_TEST_USERNAME || "",
    travelportTestPassword: process.env.TRAVELPORT_TEST_PASSWORD || "",
    travelportTestPcc: process.env.TRAVELPORT_TEST_PCC || "",
    travelportTestAccessGroup: process.env.TRAVELPORT_TEST_ACCESS_GROUP || "",
    travelportLiveClientId: process.env.TRAVELPORT_LIVE_CLIENT_ID || "",
    travelportLiveClientSecret: process.env.TRAVELPORT_LIVE_CLIENT_SECRET || "",
    travelportLiveUsername: process.env.TRAVELPORT_LIVE_USERNAME || "",
    travelportLivePassword: process.env.TRAVELPORT_LIVE_PASSWORD || "",
    travelportLivePcc: process.env.TRAVELPORT_LIVE_PCC || "",
    travelportLiveAccessGroup: process.env.TRAVELPORT_LIVE_ACCESS_GROUP || "",
    duffelTestToken:
      process.env.DUFFEL_TEST_API_TOKEN ||
      (active.startsWith("duffel_test_") ? active : ""),
    duffelLiveToken:
      process.env.DUFFEL_LIVE_API_TOKEN ||
      (active.startsWith("duffel_live_") ? active : ""),
    webhookTestSecret: process.env.DUFFEL_WEBHOOK_SECRET_TEST || "",
    webhookLiveSecret: process.env.DUFFEL_WEBHOOK_SECRET_LIVE || "",
    webhookTestId: process.env.DUFFEL_WEBHOOK_ID_TEST || "",
    webhookLiveId: process.env.DUFFEL_WEBHOOK_ID_LIVE || "",
    mode,
    flightsEnabled:
      process.env.OTA_FLIGHTS_ENABLED === undefined
        ? mode === "test"
        : process.env.OTA_FLIGHTS_ENABLED === "true",
    hotelsEnabled: process.env.OTA_HOTELS_ENABLED === "true",
    salesEnabled: process.env.OTA_SALES_ENABLED === "true",
    rates:
      stored.rates ??
      (process.env.OTA_DEFAULT_RATES
        ? JSON.parse(process.env.OTA_DEFAULT_RATES)
        : { ...DEFAULT_OTA_RATES }),
    supportEmail: process.env.OTA_SUPPORT_EMAIL || "",
    supportPhone: process.env.OTA_SUPPORT_PHONE || "",
    ...stored,
  });
  config.duffelToken = duffelTokenForMode(config, config.mode);
  return config;
}
export function safeConfig(c: OtaConfig) {
  const safe: Record<string, unknown> = {
    ...c,
    encryptionReady: /^[a-f0-9]{64}$/i.test(
      process.env.SETTINGS_ENCRYPTION_KEY || "",
    ),
  };
  for (const field of OTA_SECRET_FIELDS) {
    safe[field] = "";
    safe[`${field}Set`] = !!c[field];
  }
  return safe;
}
export async function saveOtaConfig(patch: unknown, actor: string) {
  const rawParsed = configSchema.partial().parse(patch);
  const parsed = Object.fromEntries(
    Object.entries(rawParsed).filter(([, value]) => value !== undefined),
  ) as Partial<OtaConfig>;
  const visibilityOnly =
    Object.keys(parsed).length > 0 &&
    Object.keys(parsed).every((field) =>
      (OTA_VISIBILITY_FIELDS as readonly string[]).includes(field),
    );
  const previous = await db.query.siteSettingsTable.findFirst({
    where: eq(siteSettingsTable.key, OTA_CONFIG_KEY),
  });
  const current = configFromStored(previous?.value);
  for (const field of OTA_SECRET_FIELDS)
    if (!parsed[field]) delete parsed[field]; // Blank means retain.
  if (parsed.duffelToken) {
    if (parsed.duffelToken.startsWith("duffel_test_"))
      parsed.duffelTestToken = parsed.duffelToken;
    else if (parsed.duffelToken.startsWith("duffel_live_"))
      parsed.duffelLiveToken = parsed.duffelToken;
  }
  const next = configSchema.parse({ ...current, ...parsed });
  next.duffelToken = duffelTokenForMode(next, next.mode);
  if (!visibilityOnly) {
    if (next.duffelTestToken && !next.duffelTestToken.startsWith("duffel_test_"))
      throw new OtaError("Enter a valid Duffel test token", 400);
    if (next.duffelLiveToken && !next.duffelLiveToken.startsWith("duffel_live_"))
      throw new OtaError("Enter a valid Duffel live token", 400);
    if (
      next.hotelsEnabled &&
      !next.duffelToken.startsWith(`duffel_${next.mode}_`)
    )
      throw new OtaError("Duffel token must match the selected mode", 400);
    if (
      (next.bilalTestToken && !bilalTokenForMode(next, "test")) ||
      (next.bilalLiveToken && !bilalTokenForMode(next, "live"))
    )
      throw new OtaError(
        "Bilalsadasub credentials must be saved in the matching mode",
        400,
      );
    if (
      next.flightsEnabled &&
      (next.primaryFlightsEnabled ||
        next.bilalFlightsEnabled ||
        next.nuiteeFlightsEnabled ||
        next.travelportFlightsEnabled) &&
      !primaryFlightSearchReady(next) &&
      !bilalFlightSearchReady(next) &&
      !nuiteeFlightSearchReady(next) &&
      !travelportFlightSearchReady(next)
    )
      throw new OtaError(
        "Enable a flight supplier with a key for the selected mode, or turn off flight search",
        400,
      );
    if (
      next.salesEnabled &&
      !current.salesEnabled &&
      !primaryFlightSearchReady(next) &&
      !next.hotelsEnabled
    )
      throw new OtaError(
        "Online sales require a supplier that supports checkout",
        400,
      );
    if (next.rates.NGN !== 1) throw new OtaError("NGN rate must equal 1", 400);
    const primarySalesActive =
      next.salesEnabled && (primaryFlightSearchReady(next) || next.hotelsEnabled);
    if (primarySalesActive && (!next.supportEmail || !otaAppOrigin()))
      throw new OtaError("Sales require a support email and HTTPS APP_URL", 400);
    if (primarySalesActive) {
      const paymentSetting = await db.query.siteSettingsTable.findFirst({
        where: eq(siteSettingsTable.key, "paystack_secret_key"),
      });
      const paymentKey = String(
        paymentSetting?.value || process.env.PAYSTACK_SECRET_KEY || "",
      );
      if (!paymentKey.startsWith(`sk_${next.mode}_`))
        throw new OtaError(
          "Online sales cannot be enabled: the saved Paystack key must match the Duffel test/live mode. Existing Paystack settings have not been changed.",
          400,
        );
      requireLiveWebhook(next);
    }
    if (next.bilalSalesEnabled) {
      if (
        !bilalFlightCheckoutReady(next) ||
        !next.supportEmail ||
        !otaAppOrigin() ||
        !/^[a-f0-9]{64}$/i.test(process.env.SETTINGS_ENCRYPTION_KEY || "")
      )
        throw new OtaError(
          "Bilalsadasub sales require flight search, a matching supplier key, support email, HTTPS APP_URL and settings encryption",
          400,
        );
      const { paystackKey } = await import("./booking");
      await paystackKey(bilalMode(next), "bilalsadasub");
    }
    if (
      (next.nuiteeTestToken && !nuiteeTokenForMode(next, "test")) ||
      (next.nuiteeLiveToken && !nuiteeTokenForMode(next, "live"))
    )
      throw new OtaError(
        "Save the Nuitee keys in their matching environments.",
        400,
      );
    if (next.nuiteeHotelsEnabled && !nuiteeHotelSearchReady(next))
      throw new OtaError(
        "Nuitee hotel search requires a matching API key and settings encryption.",
        400,
      );
    if (next.nuiteeFlightsEnabled && !nuiteeFlightSearchReady(next))
      throw new OtaError(
        "N flight search requires a matching API key and settings encryption.",
        400,
      );
    if (next.nuiteeFlightSalesEnabled) {
      if (
        !nuiteeFlightCheckoutReady(next) ||
        !next.supportEmail ||
        !otaAppOrigin()
      )
        throw new OtaError(
          "N flight sales require flight search, a support email and HTTPS APP_URL.",
          400,
        );
      const { paystackKey } = await import("./booking");
      await paystackKey(next.nuiteeFlightMode, "nuitee");
    }
    if (
      next.nuiteeFlightsEnabled &&
      (!current.nuiteeFlightsEnabled ||
        next.nuiteeFlightMode !== current.nuiteeFlightMode ||
        nuiteeTokenForMode(next, next.nuiteeFlightMode) !==
          nuiteeTokenForMode(current, next.nuiteeFlightMode))
    ) {
      const { checkNuiteeFlights } = await import("./nuiteeFlights");
      await checkNuiteeFlights(next, next.nuiteeFlightMode);
    }
    if (next.nuiteeSalesEnabled) {
      if (
        !nuiteeHotelCheckoutReady(next) ||
        !next.supportEmail ||
        !otaAppOrigin()
      )
        throw new OtaError(
          "Nuitee sales require hotel search, a support email and HTTPS APP_URL.",
          400,
        );
      const { paystackKey } = await import("./booking");
      await paystackKey(next.nuiteeMode, "nuitee");
    }
    if (
      next.nuiteeMode === "live" &&
      next.nuiteeHotelsEnabled &&
      (!current.nuiteeHotelsEnabled ||
        current.nuiteeMode !== "live" ||
        next.nuiteeLiveToken !== current.nuiteeLiveToken ||
        (next.nuiteeSalesEnabled && !current.nuiteeSalesEnabled))
    ) {
      const { checkNuiteeConnection } = await import("./nuitee");
      await checkNuiteeConnection(next, "live");
    }
    if (
      (next.travelportTestPcc && !TRAVELPORT_PCC_REGEX.test(next.travelportTestPcc)) ||
      (next.travelportLivePcc && !TRAVELPORT_PCC_REGEX.test(next.travelportLivePcc))
    )
      throw new OtaError(
        "Enter a valid Travelport PCC (for example, 7K99_1G).",
        400,
      );
    if (next.travelportFlightsEnabled && !travelportFlightSearchReady(next))
      throw new OtaError(
        "Travelport flight search requires credentials for the selected mode, a PCC or Access Group, and settings encryption.",
        400,
      );
    if (next.travelportSalesEnabled) {
      if (
        !travelportFlightCheckoutReady(next) ||
        !next.supportEmail ||
        !otaAppOrigin()
      )
        throw new OtaError(
          "Travelport flight sales require flight search, a support email and HTTPS APP_URL.",
          400,
        );
      const { paystackKey } = await import("./booking");
      await paystackKey(next.travelportMode, "travelport");
    }
    if (next.travelportHotelsEnabled && !travelportHotelSearchReady(next))
      throw new OtaError(
        "Travelport hotel search requires credentials for the selected mode, a PCC or Access Group, and settings encryption.",
        400,
      );
    if (next.travelportHotelSalesEnabled) {
      if (
        !travelportHotelCheckoutReady(next) ||
        !next.supportEmail ||
        !otaAppOrigin()
      )
        throw new OtaError(
          "Travelport hotel sales require hotel search, a support email and HTTPS APP_URL.",
          400,
        );
      const { paystackKey } = await import("./booking");
      await paystackKey(next.travelportMode, "travelport");
    }
  }
  const stored = { ...next };
  const previousValues = (previous?.value as Record<string, unknown>) || {};
  // Saving switches/rates must not copy hosting secrets into the database or
  // require an encryption key when credentials are managed by the host.
  for (const field of OTA_SECRET_FIELDS)
    stored[field] = parsed[field]
      ? crypt(next[field])
      : String(previousValues[field] || "");
  const [saved] = await db
    .insert(siteSettingsTable)
    .values({
      id: randomUUID(),
      key: OTA_CONFIG_KEY,
      value: stored,
      updatedBy: actor,
    })
    .onConflictDoUpdate({
      target: siteSettingsTable.key,
      set: { value: stored, updatedBy: actor, updatedAt: new Date() },
      // Never overwrite settings or encrypted secrets changed since this save
      // read its snapshot. Includes concurrent first-time configuration saves.
      setWhere: previous
        ? sql`${siteSettingsTable.id} = ${previous.id} AND ${siteSettingsTable.value}::jsonb = ${JSON.stringify(previous.value)}::jsonb`
        : sql`false`,
    })
    .returning({ id: siteSettingsTable.id });
  if (!saved)
    throw new OtaError(
      "OTA settings changed during this save. Refresh the settings and review your changes before saving again.",
      409,
    );
  return safeConfig(next);
}
