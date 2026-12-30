import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import {
  bilalFlightCheckoutReady,
  bilalMode,
  bilalTokenForMode,
  getOtaConfig,
  nuiteeFlightCheckoutReady,
  nuiteeFlightSearchReady,
  nuiteeHotelCheckoutReady,
  nuiteeHotelSearchReady,
  travelportFlightCheckoutReady,
  travelportFlightSearchReady,
  travelportHotelCheckoutReady,
  travelportHotelSearchReady,
} from "./config";
import { duffelRequest } from "./provider";
import { paystackKey } from "./booking";
import { apiKeyStorageReady } from "./apiKeys";
import { otaAppOrigin } from "./appOrigin";

async function inspectPaymentWindow(key: string): Promise<string> {
  try {
    const response = await fetch("https://api.paystack.co/integration/payment_session_timeout", {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    const body = await response.json() as any;
    if (response.ok && body?.status === true) {
      const seconds = Number(body.data?.payment_session_timeout);
      if (!Number.isSafeInteger(seconds) || seconds <= 0)
        return "not configured: set a positive Paystack payment_session_timeout before enabling sales";
      if (seconds + 90 >= 540)
        return `warning: ${seconds}s leaves insufficient margin before checkout expires`;
      return `passed (${seconds}s session timeout)`;
    }
  } catch {
    // Do not expose the upstream response or authorization details.
  }
  return "unavailable: could not verify Paystack payment_session_timeout";
}

// Operator-only diagnostics. Never return raw DB/provider errors or credentials.
export async function checkOtaReadiness() {
  const results: Record<string, string> = {};
  try {
    await db.execute(
      sql`SELECT revision, sync_attempt_at, provider_notice, supplier FROM ota_bookings LIMIT 0`,
    );
    await db.execute(sql`SELECT reference FROM ota_payment_jobs LIMIT 0`);
    await db.execute(sql`SELECT id FROM ota_events LIMIT 0`);
    await db.execute(sql`SELECT dedupe_key FROM ota_duffel_events LIMIT 0`);
    results.database = "passed";
  } catch (error: any) {
    const codes = [error?.code, error?.cause?.code, error?.cause?.cause?.code];
    results.database = codes.some((code) => ["42P01", "42703"].includes(code))
      ? "missing schema: apply unapplied OTA migrations 0009, 0010, 0011 and 0014"
      : "unavailable: check database connectivity and permissions; a migration is not confirmed missing";
  }
  try {
    results.apiKeys = (await apiKeyStorageReady())
      ? "passed"
      : "optional storage missing: apply 0012_ota_api_keys.sql for trusted-backend search keys; customer JWT access does not require keys";
  } catch {
    results.apiKeys =
      "storage unavailable: check database connectivity and permissions";
  }
  let config: Awaited<ReturnType<typeof getOtaConfig>>;
  try {
    config = await getOtaConfig();
    results.configuration = `loaded (${config.mode} mode)`;
  } catch {
    results.configuration =
      "unreadable: check database access, saved OTA settings and the hosting SETTINGS_ENCRYPTION_KEY; do not replace an existing encryption key";
    return results;
  }
  const flightsPublicStatus = config.flightsPublicStatus ?? "live";
  const hotelsPublicStatus = config.hotelsPublicStatus ?? "live";
  if (flightsPublicStatus !== "live") {
    results.flightsVisibility =
      flightsPublicStatus === "coming_soon"
        ? "coming soon: public flight search is paused while supplier settings remain saved"
        : "disabled: public flight search is turned off while supplier settings remain saved";
  }
  if (hotelsPublicStatus !== "live") {
    results.hotelsVisibility =
      hotelsPublicStatus === "coming_soon"
        ? "coming soon: public hotel search is paused while supplier settings remain saved"
        : "disabled: public hotel search is turned off while supplier settings remain saved";
  }
  results.flights = config.flightsEnabled
    ? "enabled"
    : "disabled in OTA settings";
  // An installation may use a different gateway account per supplier and mode.
  // Share probes only for identical secrets, and only during this request.
  const windows = new Map<string, Promise<string>>();
  const checks: Promise<void>[] = [];
  function inspectCheckout(
    field: string,
    enabled: boolean,
    mode: "test" | "live",
    supplier: "nuitee" | "bilalsadasub" | "travelport" | "duffel",
  ) {
    if (!enabled) {
      results[field] = "unavailable: paused or missing supplier credentials";
      return;
    }
    results[field] = "checking";
    checks.push((async () => {
      try {
        const key = supplier === "duffel" ? await paystackKey(mode) : await paystackKey(mode, supplier);
        results[field] = `configured for ${mode} mode. No payment attempted.`;
        if (!key.startsWith(`sk_${mode}_`)) {
          results[field] = `unavailable: Paystack must use ${mode} mode.`;
          return;
        }
        const probe = windows.get(key) ?? inspectPaymentWindow(key);
        windows.set(key, probe);
        const status = await probe;
        if (supplier === "duffel") results.paystackSessionTimeout = status;
        else results[field] += ` Paystack window ${status}`;
      } catch {
        results[field] = `unavailable: Paystack must use ${mode} mode. Check the matching key.`;
      }
    })());
  }
  results.bilalsadasubSearch =
    !config.flightsEnabled || !config.bilalFlightsEnabled
      ? "paused in OTA settings"
      : bilalTokenForMode(config)
        ? `configured for ${bilalMode(config)} mode; verify the saved key under Flight suppliers`
        : `missing ${bilalMode(config)} API key`;
  inspectCheckout("bilalsadasubCheckout", bilalFlightCheckoutReady(config), bilalMode(config), "bilalsadasub");
  results.hotels = config.hotelsEnabled
    ? "enabled; Stays entitlement still requires a successful search"
    : "disabled; confirm Duffel Stays access before enabling";
  if (config.nuiteeFlightsEnabled || config.nuiteeHotelsEnabled || config.nuiteeTestToken || config.nuiteeLiveToken) {
    results.nuiteeFlights = config.flightsEnabled && nuiteeFlightSearchReady(config)
      ? `configured for ${config.nuiteeFlightMode} mode. Verify flight access separately.`
      : "paused or missing flight credentials";
    inspectCheckout("nuiteeFlightCheckout", nuiteeFlightCheckoutReady(config), config.nuiteeFlightMode, "nuitee");
    results.nuiteeHotels = nuiteeHotelSearchReady(config)
      ? `configured for ${config.nuiteeMode} mode. Verify hotel access separately.`
      : "paused or missing hotel credentials";
    inspectCheckout("nuiteeCheckout", nuiteeHotelCheckoutReady(config), config.nuiteeMode, "nuitee");
  }
  if (
    config.travelportFlightsEnabled ||
    config.travelportHotelsEnabled ||
    config.travelportTestClientId ||
    config.travelportLiveClientId ||
    config.travelportTestUsername ||
    config.travelportLiveUsername
  ) {
    results.travelportFlights = config.flightsEnabled && travelportFlightSearchReady(config)
      ? `configured for ${config.travelportMode}; use Check saved connection to verify provider access`
      : "paused or missing the selected environment’s credentials";
    inspectCheckout("travelportCheckout", travelportFlightCheckoutReady(config), config.travelportMode, "travelport");
    results.travelportHotels = travelportHotelSearchReady(config)
      ? `configured for ${config.travelportMode}; use Test hotel search to verify provider access`
      : "paused or missing the selected environment’s credentials";
    inspectCheckout("travelportHotelCheckout", travelportHotelCheckoutReady(config), config.travelportMode, "travelport");
  }
  results.sales = config.salesEnabled
    ? "enabled; complete staging purchase acceptance before launch"
    : "disabled in OTA settings";
  results.callback = otaAppOrigin()
    ? "valid HTTPS app origin"
    : "invalid: APP_URL must be a complete HTTPS origin without credentials, path, query or fragment";
  results.support = config.supportEmail
    ? "email configured"
    : "missing travel support email; required before enabling sales";
  results.webhook = (
    config.mode === "test" ? config.webhookTestSecret : config.webhookLiveSecret
  )
    ? "signing secret configured; verify signed ping and activation separately"
    : `missing ${config.mode} webhook signing secret on this service`;
  inspectCheckout("paystack", true, config.mode, "duffel");
  await Promise.all(checks);
  try {
    await duffelRequest(config, "/air/airlines?limit=1");
    results.duffel =
      "passed; flight credential accepted, not proof of Stays access or purchase funding";
  } catch {
    results.duffel =
      "failed: verify the selected mode, credential and provider availability";
  }
  results.stays =
    "not verified: run a Stays search with the intended account; no reservation was created by this check";
  return results;
}
