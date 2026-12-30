import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  travelportCredentialsForMode,
  travelportFlightCheckoutReady,
  travelportFlightSearchReady,
  type OtaConfig,
  type TravelportCredentials,
} from "./config";
import { available, OtaError, price, sameSupplierAmount } from "./provider";
import {
  itineraryLegs,
  MAX_MULTI_CITY_LEGS,
  type FlightLeg,
} from "./flightItinerary";

export const TRAVELPORT_FLIGHT_PREFIX = "tp_";
export type TravelportMode = "test" | "live";

export type TravelportFlightSearch = {
  origin: string;
  destination: string;
  departureDate: string;
  returnDate?: string;
  legs?: FlightLeg[];
  adults: number;
  childAges: number[];
  cabinClass: string;
};

export type TravelportBookingRow = {
  id: string;
  mode: string;
  reference: string;
  providerOfferId: string;
  providerBookingId: string | null;
  supplierAmount: string;
  supplierCurrency: string;
  offer: unknown;
  travellers: unknown;
  contact: unknown;
};

type CachedToken = {
  accessToken: string;
  expiresAt: number;
};

const tokenCache = new Map<string, CachedToken>();

export function clearTravelportTokenCache() {
  tokenCache.clear();
}

function oauthUrl(mode: TravelportMode) {
  return mode === "live"
    ? "https://auth.travelport.net/oauth/token"
    : "https://auth.pp.travelport.net/oauth/token";
}

function apiBaseUrl(mode: TravelportMode) {
  return mode === "live"
    ? "https://api.travelport.net/11"
    : "https://api.pp.travelport.net/11";
}

function credentialFingerprint(mode: TravelportMode, creds: TravelportCredentials) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        mode,
        creds.clientId,
        creds.clientSecret,
        creds.username,
        creds.password,
      ]),
    )
    .digest("hex");
}

function requireCredentials(config: OtaConfig, mode: TravelportMode) {
  const creds = travelportCredentialsForMode(config, mode);
  if (!creds) {
    throw new OtaError(
      "Travelport credentials are not configured for this environment.",
      503,
    );
  }
  return creds;
}

async function getAccessToken(
  mode: TravelportMode,
  creds: TravelportCredentials,
  forceRefresh = false,
): Promise<string> {
  const fingerprint = credentialFingerprint(mode, creds);
  if (!forceRefresh) {
    const cached = tokenCache.get(fingerprint);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.accessToken;
    }
  } else {
    tokenCache.delete(fingerprint);
  }

  const form = new URLSearchParams({
    grant_type: "password",
    username: creds.username,
    password: creds.password,
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    scope: "openid",
  });

  let response: Response;
  let body: any;
  try {
    response = await fetch(oauthUrl(mode), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    body = await response.json().catch(() => null);
  } catch {
    throw new OtaError("Travelport authentication service did not respond.", 502);
  }

  if (response.status === 401 || response.status === 403) {
    throw new OtaError("Travelport rejected the API credentials.", 503);
  }
  if (!response.ok || typeof body?.access_token !== "string" || !body.access_token) {
    throw new OtaError("Travelport authentication failed.", 502);
  }

  const expiresInRaw = Number(body.expires_in);
  const expiresIn =
    Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? expiresInRaw : 86_400;
  const ttlMs = Math.max(30, expiresIn - 300) * 1000;
  tokenCache.set(fingerprint, {
    accessToken: body.access_token,
    expiresAt: Date.now() + ttlMs,
  });
  return body.access_token;
}

type RequestOptions = {
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  versionHeaders: "both" | "content";
  timeout?: number;
  offerUnavailableOnError?: boolean;
};

export function extractTravelportErrors(payload: any): string[] {
  const containers = [
    payload?.CatalogProductOfferingsResponse?.Result?.Error,
    payload?.CatalogOfferingsHospitalityResponse?.Result?.Error,
    payload?.OfferHospitalityResponse?.Result?.Error,
    payload?.PropertiesResponse?.Result?.Error,
    payload?.OfferListResponse?.Result?.Error,
    payload?.ReservationResponse?.Result?.Error,
    payload?.ReceiptListResponse?.Result?.Error,
    payload?.TravelerListResponse?.Result?.Error,
    payload?.Result?.Error,
    payload?.Error,
  ];
  const messages: string[] = [];
  for (const list of containers) {
    for (const item of asArray(list)) {
      if (item == null || item === false) continue;
      const msg =
        typeof item?.Message === "string"
          ? item.Message
          : typeof item?.message === "string"
            ? item.message
            : typeof item?.SourceCode === "string"
              ? item.SourceCode
              : typeof item?.StatusCode === "string"
                ? item.StatusCode
                : "";
      messages.push(msg.trim() || "Supplier reported an error");
    }
  }
  return messages;
}

export async function travelportRequest(
  config: OtaConfig,
  mode: TravelportMode,
  path: string,
  options: RequestOptions,
): Promise<any> {
  const creds = requireCredentials(config, mode);
  const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
  const traceId = randomUUID().replace(/-/g, "").slice(0, 24);

  const execute = async (forceRefresh: boolean) => {
    const token = await getAccessToken(mode, creds, forceRefresh);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Accept-Encoding": "gzip, deflate",
      Accept: "application/json",
      "Cache-Control": "no-cache",
      TraceId: traceId,
      "Content-Version": "11",
    };
    if (options.versionHeaders === "both") {
      headers["Accept-Version"] = "11";
    }
    if (creds.accessGroup) {
      headers["XAUTH_TRAVELPORT_ACCESSGROUP"] = creds.accessGroup;
    } else if (creds.pcc) {
      headers["TVP-PCC-Core"] = creds.pcc;
    }
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetch(`${apiBaseUrl(mode)}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(options.timeout ?? 30_000),
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      throw new OtaError(
        "Travelport did not respond in time. Please try again.",
        502,
        traceId,
      );
    }
    return response;
  };

  let response = await execute(false);
  if (response.status === 401) {
    response = await execute(true);
  }

  if (response.status === 204) return null;

  const payload = await response.json().catch(() => null);

  if (response.status === 401 || response.status === 403) {
    throw new OtaError(
      "Travelport rejected the API credentials or access group.",
      503,
      traceId,
    );
  }
  if (response.status === 429) {
    throw new OtaError(
      "Too many flight searches. Please wait a minute.",
      429,
      traceId,
    );
  }

  if (
    options.offerUnavailableOnError &&
    [400, 404, 409, 410].includes(response.status)
  ) {
    throw new OtaError(
      "This flight offer is no longer available. Please search again.",
      409,
      traceId,
      "flight_offer_unavailable",
    );
  }

  if (!response.ok) {
    throw new OtaError(
      "Travelport could not complete this request. Please try again.",
      502,
      traceId,
    );
  }

  if (payload == null || typeof payload !== "object") {
    throw new OtaError(
      "Travelport returned an incomplete response.",
      502,
      traceId,
    );
  }

  const errors = extractTravelportErrors(payload);
  if (errors.length > 0 && options.offerUnavailableOnError) {
    const combined = errors.join(" ");
    if (
      /expir|unavail|not found|sold out|no seat|invalid offer|price|fare/i.test(
        combined,
      )
    ) {
      throw new OtaError(
        "This flight offer is no longer available. Please search again.",
        409,
        traceId,
        "flight_offer_unavailable",
      );
    }
    throw new OtaError(
      `Travelport rejected this request: ${errors[0]}`,
      502,
      traceId,
    );
  }

  return payload;
}

// ---------------------------------------------------------------------------
// Signed Offer Token (HMAC-SHA256 using SETTINGS_ENCRYPTION_KEY)
// ---------------------------------------------------------------------------

const cabinEnum = z.enum(["economy", "premium_economy", "business", "first"]);
const selectionItemSchema = z.object({
  offeringId: z.string().min(1).max(256),
  productIds: z.array(z.string().min(1).max(256)).min(1).max(20),
});
const tokenPayloadSchema = z.object({
  mode: z.enum(["test", "live"]),
  catalogProductOfferingsId: z.string().min(1).max(512),
  selections: z.array(selectionItemSchema).min(1).max(MAX_MULTI_CITY_LEGS),
  contentSource: z.enum(["GDS", "NDC"]),
  adults: z.number().int().min(1).max(9),
  childAges: z.array(z.number().int().min(2).max(11)).max(8),
  cabinClass: cabinEnum,
  tripType: z.enum(["one_way", "round_trip", "multi_city"]).optional(),
  expiresAt: z.number().int(),
});
export type TravelportSelection = z.infer<typeof tokenPayloadSchema>;

function signTokenPayload(payloadB64: string) {
  const key = process.env.SETTINGS_ENCRYPTION_KEY;
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) {
    throw new OtaError("Flight fare confirmation is unavailable.", 503);
  }
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update("ota-travelport-flight:v1:" + payloadB64)
    .digest();
}

function sealTravelportSelection(selection: TravelportSelection): string {
  const payload = Buffer.from(JSON.stringify(selection)).toString("base64url");
  const sig = signTokenPayload(payload).toString("base64url");
  return `${TRAVELPORT_FLIGHT_PREFIX}${payload}.${sig}`;
}

function openTravelportSelection(
  config: OtaConfig,
  token: string,
  expectedMode?: TravelportMode,
): TravelportSelection {
  if (!config.flightsEnabled || !travelportFlightSearchReady(config)) {
    throw new OtaError("This flight supplier is currently paused.", 503);
  }
  if (!token.startsWith(TRAVELPORT_FLIGHT_PREFIX) || token.length > 8000) {
    throw new OtaError("Invalid flight selection. Search again.", 400);
  }
  const [payload, signature, extra] = token
    .slice(TRAVELPORT_FLIGHT_PREFIX.length)
    .split(".");
  if (
    !payload ||
    !signature ||
    extra !== undefined ||
    !/^[a-zA-Z0-9_-]{43}$/.test(signature)
  ) {
    throw new OtaError("Invalid flight selection. Search again.", 400);
  }
  const expected = signTokenPayload(payload);
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new OtaError("Invalid flight selection. Search again.", 400);
  }
  let parsed: TravelportSelection;
  try {
    parsed = tokenPayloadSchema.parse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
  } catch {
    throw new OtaError("Invalid flight selection. Search again.", 400);
  }
  const targetMode = expectedMode ?? config.travelportMode;
  if (parsed.mode !== targetMode || parsed.expiresAt <= Date.now()) {
    throw new OtaError(
      "This flight offer has expired. Please search again.",
      409,
      undefined,
      "flight_offer_unavailable",
    );
  }
  return parsed;
}

export function publicTravelportOffer<T>(offer: T): T {
  if (!offer || typeof offer !== "object") return offer;
  const { _travelport: _internal, ...rest } = offer as Record<string, unknown>;
  return rest as T;
}

// ---------------------------------------------------------------------------
// Travelport Mapping & Parsing Helpers
// ---------------------------------------------------------------------------

function mapCabinToTravelport(cabin: string): string {
  switch (cabin) {
    case "premium_economy":
      return "PremiumEconomy";
    case "business":
      return "Business";
    case "first":
      return "First";
    default:
      return "Economy";
  }
}

function normalizeCabin(cabin: string): z.infer<typeof cabinEnum> {
  const parsed = cabinEnum.safeParse(cabin);
  return parsed.success ? parsed.data : "economy";
}

const AIRLINE_NAMES: Record<string, string> = {
  AA: "American Airlines",
  AF: "Air France",
  AT: "Royal Air Maroc",
  BA: "British Airways",
  DL: "Delta Air Lines",
  EK: "Emirates",
  ET: "Ethiopian Airlines",
  EY: "Etihad Airways",
  KL: "KLM Royal Dutch Airlines",
  KQ: "Kenya Airways",
  LH: "Lufthansa",
  LX: "Swiss International Air Lines",
  MS: "EgyptAir",
  P4: "Air Peace",
  QR: "Qatar Airways",
  RW: "RwandAir",
  SA: "South African Airways",
  SQ: "Singapore Airlines",
  SV: "Saudia",
  TK: "Turkish Airlines",
  UA: "United Airlines",
  VS: "Virgin Atlantic",
  WB: "RwandAir",
  XY: "flynas",
};

function airlineName(code?: string): string {
  if (!code) return "Airline";
  const upper = code.toUpperCase();
  return AIRLINE_NAMES[upper] || upper;
}

const ISO_DURATION_RE =
  /^P(?:\d+D)?T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?$/;

function formatTravelportDateTime(point: any): string | null {
  if (!point || typeof point !== "object") return null;
  if (typeof point.dateTime === "string" && point.dateTime.trim()) {
    return point.dateTime.trim();
  }
  if (typeof point.date === "string" && typeof point.time === "string") {
    const date = point.date.trim().slice(0, 10);
    const time = point.time.trim().slice(0, 8);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}(?::\d{2})?$/.test(time)) {
      return `${date}T${time.length === 5 ? `${time}:00` : time}`;
    }
  }
  return null;
}

function asArray<T = any>(value: T | T[] | null | undefined): T[] {
  if (Array.isArray(value)) return value;
  return value == null ? [] : [value];
}

type ReferenceMaps = {
  flights: Map<string, any>;
  products: Map<string, any>;
  brands: Map<string, any>;
  terms: Map<string, any>;
};

function buildReferenceMaps(referenceList: unknown): ReferenceMaps {
  const flights = new Map<string, any>();
  const products = new Map<string, any>();
  const brands = new Map<string, any>();
  const terms = new Map<string, any>();

  for (const list of asArray(referenceList as any)) {
    const type = String(list?.["@type"] || "");
    if (type.includes("ReferenceListFlight") || Array.isArray(list?.Flight)) {
      for (const flight of asArray(list?.Flight)) {
        if (flight?.id) flights.set(String(flight.id), flight);
      }
    }
    if (type.includes("ReferenceListProduct") || Array.isArray(list?.Product)) {
      for (const product of asArray(list?.Product)) {
        if (product?.id) products.set(String(product.id), product);
      }
    }
    if (type.includes("ReferenceListBrand") || Array.isArray(list?.Brand)) {
      for (const brand of asArray(list?.Brand)) {
        if (brand?.id) brands.set(String(brand.id), brand);
      }
    }
    if (
      type.includes("ReferenceListTermsAndConditions") ||
      Array.isArray(list?.TermsAndConditions)
    ) {
      for (const tc of asArray(list?.TermsAndConditions)) {
        if (tc?.id) terms.set(String(tc.id), tc);
      }
    }
  }

  return { flights, products, brands, terms };
}

function extractPriceInfo(priceObj: any): { amount: string; currency: string } | null {
  if (!priceObj || typeof priceObj !== "object") return null;
  const rawTotal = priceObj.TotalPrice ?? priceObj.totalPrice;
  const num = Number(rawTotal);
  const currencyRaw =
    typeof priceObj.CurrencyCode === "string"
      ? priceObj.CurrencyCode
      : priceObj.CurrencyCode?.value;
  if (
    !Number.isFinite(num) ||
    num <= 0 ||
    typeof currencyRaw !== "string" ||
    !/^[A-Z]{3}$/.test(currencyRaw)
  ) {
    return null;
  }
  const decimals = Number(priceObj.CurrencyCode?.decimalPlace);
  const amount =
    Number.isInteger(decimals) && decimals >= 0 && decimals <= 4
      ? num.toFixed(decimals)
      : String(num);
  return { amount, currency: currencyRaw };
}

function resolveFlightSegment(seg: any, maps: ReferenceMaps) {
  const flightContainer = seg?.Flight ?? seg;
  const ref =
    flightContainer?.FlightRef ??
    flightContainer?.flightRef ??
    seg?.FlightRef ??
    seg?.flightRef;
  const flight = ref ? maps.flights.get(String(ref)) ?? flightContainer : flightContainer;
  if (!flight || typeof flight !== "object") return null;

  const originCode = String(flight.Departure?.location || "").toUpperCase();
  const destCode = String(flight.Arrival?.location || "").toUpperCase();
  const departingAt = formatTravelportDateTime(flight.Departure);
  const arrivingAt = formatTravelportDateTime(flight.Arrival);
  if (
    !/^[A-Z0-9]{3}$/.test(originCode) ||
    !/^[A-Z0-9]{3}$/.test(destCode) ||
    !departingAt ||
    !arrivingAt
  ) {
    return null;
  }

  const marketingCode =
    typeof flight.carrier === "string" && flight.carrier.trim()
      ? flight.carrier.trim().toUpperCase()
      : undefined;
  const operatingCode =
    typeof flight.operatingCarrier === "string" && flight.operatingCarrier.trim()
      ? flight.operatingCarrier.trim().toUpperCase()
      : marketingCode;
  const operatingName =
    typeof flight.operatingCarrierName === "string" &&
    flight.operatingCarrierName.trim()
      ? flight.operatingCarrierName.trim()
      : airlineName(operatingCode);
  const duration =
    typeof flight.duration === "string" && ISO_DURATION_RE.test(flight.duration)
      ? flight.duration
      : undefined;

  return {
    origin: {
      iata_code: originCode,
      name: airportNameByCode(originCode),
    },
    destination: {
      iata_code: destCode,
      name: airportNameByCode(destCode),
    },
    departing_at: departingAt,
    arriving_at: arrivingAt,
    ...(duration ? { duration } : {}),
    marketing_carrier: {
      name: airlineName(marketingCode),
      iata_code: marketingCode,
    },
    operating_carrier: {
      name: operatingName,
      iata_code: operatingCode,
    },
    marketing_carrier_flight_number:
      flight.number != null ? String(flight.number) : undefined,
    operating_carrier_flight_number:
      flight.operatingCarrierNumber != null
        ? String(flight.operatingCarrierNumber)
        : flight.number != null
          ? String(flight.number)
          : undefined,
    technical_stop_count:
      typeof flight.stops === "number" && Number.isInteger(flight.stops) && flight.stops >= 0
        ? flight.stops
        : 0,
    ...(typeof flight.equipment === "string" && flight.equipment.trim()
      ? { aircraft: { iata_code: flight.equipment.trim() } }
      : {}),
  };
}

function buildSliceFromProduct(
  product: any,
  maps: ReferenceMaps,
  fallbackFlightRefs?: string[],
) {
  const flightSegments = asArray(product?.FlightSegment);
  let segments = flightSegments
    .map((seg) => resolveFlightSegment(seg, maps))
    .filter((s): s is NonNullable<typeof s> => s !== null);

  if (!segments.length && Array.isArray(fallbackFlightRefs)) {
    segments = fallbackFlightRefs
      .map((ref) => resolveFlightSegment({ FlightRef: ref }, maps))
      .filter((s): s is NonNullable<typeof s> => s !== null);
  }

  if (!segments.length) return null;

  const duration =
    typeof product?.totalDuration === "string" &&
    ISO_DURATION_RE.test(product.totalDuration)
      ? product.totalDuration
      : segments.length === 1
        ? segments[0].duration
        : undefined;

  return {
    origin: segments[0].origin,
    destination: segments[segments.length - 1].destination,
    ...(duration ? { duration } : {}),
    segments,
  };
}

function extractTermsAndBaggage(termsList: any[], brand?: any) {
  const included: Array<{
    bagType: "cabin" | "checked";
    passengerType: "ADT" | "CHD" | "INF" | "ALL";
    pieces?: number | null;
    weightKg?: number | null;
    description?: string;
  }> = [];
  let hasCarryOn: boolean | undefined;
  let hasCheckedBag: boolean | undefined;
  let refundable: boolean | undefined;
  let changeable: boolean | undefined;
  let hasRefundFee = false;
  let hasChangeFee = false;
  let refundFee: { amount?: number; currency?: string; percent?: number; label?: string } | undefined;
  let changeFee: { amount?: number; currency?: string; percent?: number; label?: string } | undefined;
  const notes: string[] = [];

  if (typeof brand?.name === "string" && brand.name.trim()) {
    notes.push(`Fare brand: ${brand.name.trim()}`);
  }

  for (const tc of termsList) {
    if (!tc || typeof tc !== "object") continue;

    for (const allowance of asArray(tc.BaggageAllowance)) {
      const rawType = String(allowance?.baggageType || "").toLowerCase();
      const bagType: "cabin" | "checked" =
        rawType.includes("carry") || rawType.includes("cabin")
          ? "cabin"
          : "checked";
      const ptcRaw = String(allowance?.passengerTypeCodes?.[0] || "ALL").toUpperCase();
      const passengerType: "ADT" | "CHD" | "INF" | "ALL" =
        ptcRaw === "ADT" || ptcRaw === "CHD" || ptcRaw === "INF"
          ? ptcRaw
          : ptcRaw === "CNN"
            ? "CHD"
            : "ALL";

      for (const item of asArray(allowance?.BaggageItem)) {
        if (item?.includedInOfferPrice === "No" || item?.includedInOfferPrice === false) {
          continue;
        }
        const pieces =
          typeof item?.quantity === "number" && Number.isInteger(item.quantity)
            ? item.quantity
            : null;
        let weightKg: number | null = null;
        for (const m of asArray(item?.Measurement)) {
          if (String(m?.measurementType || "").toLowerCase() === "weight") {
            const val = Number(m?.value);
            if (Number.isFinite(val) && val > 0) {
              weightKg =
                String(m?.unit || "").toLowerCase().includes("pound") ||
                String(m?.unit || "").toLowerCase() === "lb"
                  ? Math.round(val * 0.453592)
                  : val;
            }
          }
        }
        const text = asArray(item?.Text)
          .filter((t) => typeof t === "string" && t.trim())
          .join("; ")
          .slice(0, 300);

        if (bagType === "cabin") hasCarryOn = true;
        if (bagType === "checked") hasCheckedBag = (pieces ?? 1) > 0 || (weightKg ?? 0) > 0;

        included.push({
          bagType,
          passengerType,
          ...(pieces !== null ? { pieces } : {}),
          ...(weightKg !== null ? { weightKg } : {}),
          ...(text ? { description: text } : {}),
        });
      }
    }

    for (const pen of asArray(tc.Penalties)) {
      for (const cancel of asArray(pen?.Cancel)) {
        if (cancel?.PenaltyApplies === "NotPermitted" || cancel?.refundable === false) {
          refundable = false;
        } else if (cancel?.refundable === true || cancel?.PenaltyApplies === "Anytime") {
          if (refundable !== false) refundable = true;
        }
        const amount = Number(cancel?.Amount?.value ?? cancel?.Amount);
        const currency = cancel?.Amount?.code ?? cancel?.Amount?.currency;
        const percent = Number(cancel?.Percent);
        if (Number.isFinite(amount) && amount > 0) {
          hasRefundFee = true;
          refundFee = {
            amount,
            ...(typeof currency === "string" ? { currency } : {}),
          };
        } else if (Number.isFinite(percent) && percent > 0) {
          hasRefundFee = true;
          refundFee = { percent };
        }
      }

      for (const change of asArray(pen?.Change)) {
        if (change?.PenaltyApplies === "NotPermitted" || change?.changeable === false) {
          changeable = false;
        } else if (change?.changeable === true || change?.PenaltyApplies === "Anytime") {
          if (changeable !== false) changeable = true;
        }
        const amount = Number(change?.Amount?.value ?? change?.Amount);
        const currency = change?.Amount?.code ?? change?.Amount?.currency;
        const percent = Number(change?.Percent);
        if (Number.isFinite(amount) && amount > 0) {
          hasChangeFee = true;
          changeFee = {
            amount,
            ...(typeof currency === "string" ? { currency } : {}),
          };
        } else if (Number.isFinite(percent) && percent > 0) {
          hasChangeFee = true;
          changeFee = { percent };
        }
      }
    }
  }

  return {
    fare_terms: {
      refundable,
      changeable,
      refund_fee: refundFee,
      change_fee: changeFee,
      has_refund_fee: hasRefundFee,
      has_change_fee: hasChangeFee,
      notes: notes.slice(0, 10),
    },
    baggage_allowances: {
      included: included.slice(0, 24),
      has_carry_on: hasCarryOn,
      has_checked_bag: hasCheckedBag,
    },
  };
}

function parseExpiryMs(termsList: any[], capMs: number): number {
  let minExpiry = capMs;
  for (const tc of termsList) {
    const raw = tc?.ExpiryDate ?? tc?.expiryDate;
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed) && parsed > Date.now() + 60_000) {
        minExpiry = Math.min(minExpiry, parsed);
      }
    }
  }
  return minExpiry;
}

function buildPassengers(adults: number, childAges: number[]) {
  return [
    ...Array.from({ length: adults }, () => ({ type: "adult" as const })),
    ...childAges.map((age) => ({ type: "child" as const, age })),
  ].map((p, index) => ({ ...p, id: `pas_${index + 1}` }));
}

// ---------------------------------------------------------------------------
// Flight Search: POST /11/air/catalog/search/catalogproductofferings
// ---------------------------------------------------------------------------

type LegCandidate = {
  offeringId: string;
  productIds: string[];
  slice: NonNullable<ReturnType<typeof buildSliceFromProduct>>;
  priceInfo: { amount: string; currency: string };
  totalNum: number;
  combinabilityCodes: string[];
  contentSource: "GDS" | "NDC";
  terms: any[];
  brand?: any;
};

function parseCatalogResponse(
  config: OtaConfig,
  mode: TravelportMode,
  input: TravelportFlightSearch,
  payload: any,
  signOffers = true,
) {
  const root =
    payload?.CatalogProductOfferingsResponse ?? payload;
  const offeringsContainer = root?.CatalogProductOfferings;
  if (!offeringsContainer || typeof offeringsContainer !== "object") {
    return [];
  }

  const catalogProductOfferingsId = String(
    offeringsContainer?.Identifier?.value || offeringsContainer?.id || "",
  );
  if (!catalogProductOfferingsId) return [];

  const maps = buildReferenceMaps(root?.ReferenceList);
  const rawOfferings = asArray(offeringsContainer.CatalogProductOffering);
  if (!rawOfferings.length) return [];

  const legs = itineraryLegs(input);
  const legCount = legs.length;
  const tripType: "one_way" | "round_trip" | "multi_city" = input.legs
    ? "multi_city"
    : input.returnDate
      ? "round_trip"
      : "one_way";
  const cabinClass = normalizeCabin(input.cabinClass);

  // Group offerings by sequence (1-based)
  const bySequence = new Map<number, LegCandidate[]>();
  const defaultSource: "GDS" | "NDC" =
    config.travelportContentSources[0] ?? "GDS";

  for (const offering of rawOfferings) {
    const offeringId = String(offering?.id || "");
    if (!offeringId) continue;
    const seqNum = Number(offering?.sequence);
    const sequence = Number.isInteger(seqNum) && seqNum >= 1 ? seqNum : 1;

    for (const option of asArray(offering?.ProductBrandOptions)) {
      const flightRefs = Array.isArray(option?.flightRefs)
        ? option.flightRefs.map(String)
        : undefined;

      for (const pbo of asArray(option?.ProductBrandOffering)) {
        const priceInfo = extractPriceInfo(
          pbo?.BestCombinablePrice ?? pbo?.Price,
        );
        if (!priceInfo || !config.rates[priceInfo.currency]) continue;

        const productEntries = asArray(pbo?.Product);
        const productIds: string[] = [];
        let resolvedProduct: any = null;
        for (const prodRef of productEntries) {
          const pid = String(
            prodRef?.productRef ?? prodRef?.ProductRef ?? prodRef?.id ?? "",
          );
          if (pid) productIds.push(pid);
          if (!resolvedProduct) {
            resolvedProduct = pid
              ? maps.products.get(pid) ?? prodRef
              : prodRef;
          }
        }
        if (!productIds.length) continue;

        const slice = buildSliceFromProduct(resolvedProduct, maps, flightRefs);
        if (!slice) continue;

        const brandRef =
          pbo?.Brand?.brandRef ?? pbo?.Brand?.BrandRef ?? pbo?.Brand?.id;
        const brand = brandRef
          ? maps.brands.get(String(brandRef)) ?? pbo?.Brand
          : pbo?.Brand;

        const termsRef =
          pbo?.TermsAndConditions?.termsAndConditionsRef ??
          pbo?.TermsAndConditions?.TermsAndConditionsRef ??
          pbo?.TermsAndConditions?.id;
        const tc = termsRef
          ? maps.terms.get(String(termsRef)) ?? pbo?.TermsAndConditions
          : pbo?.TermsAndConditions;

        const combinabilityCodes = asArray(pbo?.CombinabilityCode)
          .map((c) => String(c).trim())
          .filter(Boolean);

        const contentSource: "GDS" | "NDC" =
          pbo?.contentSource === "NDC"
            ? "NDC"
            : pbo?.contentSource === "GDS"
              ? "GDS"
              : defaultSource;

        const bucket = bySequence.get(sequence) ?? [];
        bucket.push({
          offeringId,
          productIds,
          slice,
          priceInfo,
          totalNum: Number(priceInfo.amount),
          combinabilityCodes,
          contentSource,
          terms: tc ? [tc] : [],
          brand,
        });
        bySequence.set(sequence, bucket);
      }
    }
  }

  const capExpiry = Date.now() + 15 * 60_000;
  const passengers = buildPassengers(input.adults, input.childAges);
  const offers: any[] = [];
  const seenCombos = new Set<string>();

  const buildOfferFromLegs = (chosen: LegCandidate[]) => {
    const comboKey = chosen
      .map((c) => `${c.offeringId}:${c.productIds.join(",")}`)
      .join("|");
    if (seenCombos.has(comboKey)) return;
    seenCombos.add(comboKey);

    // BestCombinablePrice on each leg reflects total journey price; pick the
    // highest across legs to avoid under-quoting before authoritative AirPrice.
    let bestLeg = chosen[0];
    for (const c of chosen) {
      if (c.priceInfo.currency === bestLeg.priceInfo.currency && c.totalNum > bestLeg.totalNum) {
        bestLeg = c;
      }
    }

    let pricing;
    try {
      pricing = price(
        config,
        "travelport",
        bestLeg.priceInfo.amount,
        bestLeg.priceInfo.currency,
      );
    } catch {
      return;
    }

    const allTerms = chosen.flatMap((c) => c.terms);
    const expiresAt = parseExpiryMs(allTerms, capExpiry);
    const selections = chosen.map((c) => ({
      offeringId: c.offeringId,
      productIds: c.productIds,
    }));
    const selection: TravelportSelection = {
      mode,
      catalogProductOfferingsId,
      selections,
      contentSource: chosen[0].contentSource,
      adults: input.adults,
      childAges: input.childAges,
      cabinClass,
      tripType,
      expiresAt,
    };

    const id = signOffers
      ? sealTravelportSelection(selection)
      : `${TRAVELPORT_FLIGHT_PREFIX}preview_${offers.length + 1}`;
    const firstCarrier =
      chosen[0].slice.segments[0]?.marketing_carrier?.iata_code;
    const allowances = extractTermsAndBaggage(allTerms, chosen[0].brand);

    offers.push({
      id,
      supplier: "travelport",
      mode,
      ...(tripType === "multi_city" ? { trip_type: "multi_city" } : {}),
      expires_at: new Date(expiresAt).toISOString(),
      owner: {
        name: airlineName(firstCarrier),
        iata_code: firstCarrier,
      },
      total_amount: pricing.supplierAmount,
      total_currency: bestLeg.priceInfo.currency,
      cabin_class: cabinClass,
      ...allowances,
      slices: chosen.map((c) => c.slice),
      passengers,
      pricing,
    });
  };

  if (legCount === 1) {
    const leg1 = (bySequence.get(1) ?? []).sort((a, b) => a.totalNum - b.totalNum);
    for (const candidate of leg1.slice(0, 80)) {
      buildOfferFromLegs([candidate]);
    }
  } else {
    const legLists: LegCandidate[][] = [];
    for (let seq = 1; seq <= legCount; seq++) {
      const list = (bySequence.get(seq) ?? []).sort((a, b) => a.totalNum - b.totalNum);
      if (!list.length) return [];
      legLists.push(list);
    }

    const anyCombinability = legLists.some((list) =>
      list.some((c) => c.combinabilityCodes.length > 0),
    );

    if (anyCombinability) {
      // Index legs 2..N by combinability code
      const indices: Map<string, LegCandidate[]>[] = legLists.slice(1).map((list) => {
        const map = new Map<string, LegCandidate[]>();
        for (const cand of list) {
          for (const code of cand.combinabilityCodes) {
            const arr = map.get(code) ?? [];
            if (arr.length < 5) arr.push(cand);
            map.set(code, arr);
          }
        }
        return map;
      });

      const MAX_OFFERS = 50;
      for (const leg1Cand of legLists[0]) {
        if (offers.length >= MAX_OFFERS) break;
        for (const code of leg1Cand.combinabilityCodes) {
          if (offers.length >= MAX_OFFERS) break;
          const matchingOtherLegs = indices.map((idx) => idx.get(code) ?? []);
          if (matchingOtherLegs.some((arr) => arr.length === 0)) continue;

          // Pair leg1Cand with up to top 2 candidates per subsequent leg for variety
          const partnerLimit = legCount === 2 ? Math.min(3, matchingOtherLegs[0].length) : 1;
          for (let p = 0; p < partnerLimit && offers.length < MAX_OFFERS; p++) {
            const chosen = [
              leg1Cand,
              ...matchingOtherLegs.map((arr, idx) =>
                idx === 0 ? arr[p] : arr[0],
              ),
            ];
            if (chosen.every((c) => c.priceInfo.currency === leg1Cand.priceInfo.currency)) {
              buildOfferFromLegs(chosen);
            }
          }
        }
      }
    } else {
      // Fallback only when no CombinabilityCode is provided anywhere
      const count = Math.min(10, ...legLists.map((l) => l.length));
      for (let i = 0; i < count; i++) {
        const chosen = legLists.map((l) => l[i]);
        if (chosen.every((c) => c.priceInfo.currency === chosen[0].priceInfo.currency)) {
          buildOfferFromLegs(chosen);
        }
      }
    }
  }

  return offers
    .sort((a, b) => a.pricing.totalKobo - b.pricing.totalKobo)
    .slice(0, 50);
}

async function rawSearchTravelport(
  config: OtaConfig,
  mode: TravelportMode,
  input: TravelportFlightSearch,
  offersPerPage = 50,
) {
  const legs = itineraryLegs(input);
  const passengerCriteria: Array<{
    "@type": "PassengerCriteria";
    number: number;
    passengerTypeCode: string;
    age?: number;
  }> = [
    {
      "@type": "PassengerCriteria",
      number: input.adults,
      passengerTypeCode: "ADT",
    },
  ];
  if (input.childAges.length > 0) {
    const byAge = new Map<number, number>();
    for (const age of input.childAges) {
      byAge.set(age, (byAge.get(age) ?? 0) + 1);
    }
    for (const [age, count] of byAge.entries()) {
      passengerCriteria.push({
        "@type": "PassengerCriteria",
        number: count,
        passengerTypeCode: "CNN",
        age,
      });
    }
  }

  const body = {
    CatalogProductOfferingsQueryRequest: {
      CatalogProductOfferingsRequest: {
        "@type": "CatalogProductOfferingsRequestAir",
        offersPerPage: Math.max(1, offersPerPage),
        maxNumberOfUpsellsToReturn: 0,
        contentSourceList: config.travelportContentSources,
        PassengerCriteria: passengerCriteria,
        SearchCriteriaFlight: legs.map((leg) => ({
          "@type": "SearchCriteriaFlight",
          departureDate: leg.departureDate,
          From: { value: leg.origin },
          To: { value: leg.destination },
        })),
        SearchModifiersAir: {
          "@type": "SearchModifiersAir",
          CabinPreference: [
            {
              "@type": "CabinPreference",
              preferenceType: "Permitted",
              cabins: [mapCabinToTravelport(input.cabinClass)],
            },
          ],
        },
      },
    },
  };

  return travelportRequest(
    config,
    mode,
    "/air/catalog/search/catalogproductofferings",
    {
      method: "POST",
      body,
      versionHeaders: "both",
      timeout: 30_000,
    },
  );
}

export async function searchTravelportFlights(
  config: OtaConfig,
  input: TravelportFlightSearch,
) {
  const mode = config.travelportMode;
  const payload = await rawSearchTravelport(config, mode, input, 50);
  const offers = parseCatalogResponse(config, mode, input, payload, true);
  return { offers };
}

// ---------------------------------------------------------------------------
// AirPrice / Offer Verification: POST /11/air/price/offers/buildfromcatalogproductofferings
// ---------------------------------------------------------------------------

function buildOfferSelectionRequestBody(
  catalogProductOfferingsId: string,
  selections: TravelportSelection["selections"],
) {
  return {
    OfferQueryBuildFromCatalogProductOfferings: {
      BuildFromCatalogProductOfferingsRequest: {
        "@type": "BuildFromCatalogProductOfferingsRequestAir",
        validateInventoryInd: true,
        CatalogProductOfferingsIdentifier: {
          Identifier: {
            value: catalogProductOfferingsId,
          },
        },
        CatalogProductOfferingSelection: selections.map((sel) => ({
          CatalogProductOfferingIdentifier: {
            Identifier: {
              value: sel.offeringId,
            },
          },
          ProductIdentifier: sel.productIds.map((pid) => ({
            Identifier: {
              value: pid,
            },
          })),
        })),
      },
    },
  };
}

async function priceSelectedOffer(
  config: OtaConfig,
  offerId: string,
) {
  const selection = openTravelportSelection(config, offerId);
  const payload = await travelportRequest(
    config,
    selection.mode,
    "/air/price/offers/buildfromcatalogproductofferings",
    {
      method: "POST",
      body: buildOfferSelectionRequestBody(
        selection.catalogProductOfferingsId,
        selection.selections,
      ),
      versionHeaders: "both",
      timeout: 25_000,
      offerUnavailableOnError: true,
    },
  );

  const root = payload?.OfferListResponse ?? payload;
  const offerList = asArray(root?.OfferID ?? root?.Offer);
  const pricedOffer = offerList[0];
  if (!pricedOffer || typeof pricedOffer !== "object") {
    throw new OtaError(
      "This flight offer is no longer available. Please search again.",
      409,
      undefined,
      "flight_offer_unavailable",
    );
  }

  const priceInfo = extractPriceInfo(pricedOffer.Price ?? pricedOffer.BestCombinablePrice);
  if (!priceInfo || !config.rates[priceInfo.currency]) {
    throw new OtaError(
      "This flight fare could not be verified. Please search again.",
      409,
      undefined,
      "flight_offer_unavailable",
    );
  }

  const maps = buildReferenceMaps(root?.ReferenceList);
  const rawProducts = asArray(pricedOffer.Product);
  const slices = rawProducts
    .map((prod) => {
      const pid = prod?.productRef ?? prod?.ProductRef;
      const resolved = pid ? maps.products.get(String(pid)) ?? prod : prod;
      return buildSliceFromProduct(resolved, maps);
    })
    .filter((s): s is NonNullable<typeof s> => s !== null);

  if (!slices.length) {
    throw new OtaError(
      "The flight itinerary could not be verified. Please search again.",
      409,
      undefined,
      "flight_offer_unavailable",
    );
  }

  const termsList = asArray(
    pricedOffer.TermsAndConditionsFull ?? pricedOffer.TermsAndConditions,
  ).map((tc) => {
    const ref = tc?.termsAndConditionsRef ?? tc?.TermsAndConditionsRef;
    return ref ? maps.terms.get(String(ref)) ?? tc : tc;
  });

  const expiresAt = parseExpiryMs(termsList, selection.expiresAt);
  const pricing = price(
    config,
    "travelport",
    priceInfo.amount,
    priceInfo.currency,
  );
  const firstCarrier = slices[0]?.segments[0]?.marketing_carrier?.iata_code;
  const airPriceOfferId = String(
    pricedOffer?.Identifier?.value || pricedOffer?.id || "",
  );
  const sourceOfferId = airPriceOfferId || selection.catalogProductOfferingsId;
  const allowances = extractTermsAndBaggage(termsList);

  const normalized = {
    id: offerId,
    supplier: "travelport" as const,
    mode: selection.mode,
    ...(selection.tripType === "multi_city" ? { trip_type: "multi_city" as const } : {}),
    expires_at: new Date(expiresAt).toISOString(),
    owner: {
      name: airlineName(firstCarrier),
      iata_code: firstCarrier,
    },
    total_amount: pricing.supplierAmount,
    total_currency: priceInfo.currency,
    cabin_class: selection.cabinClass,
    ...allowances,
    slices,
    passengers: buildPassengers(selection.adults, selection.childAges),
    pricing,
    _travelport: {
      catalogProductOfferingsId: selection.catalogProductOfferingsId,
      selections: selection.selections,
      contentSource: selection.contentSource,
      mode: selection.mode,
      offerToken: offerId,
      ...(airPriceOfferId ? { airPriceOfferId } : {}),
    },
  };

  try {
    available(normalized);
  } catch {
    throw new OtaError(
      "This flight offer has expired. Please search again.",
      409,
      undefined,
      "flight_offer_unavailable",
    );
  }

  return {
    offer: normalized,
    pricing,
    mode: selection.mode,
    sourceOfferId,
  };
}

export async function verifyTravelportOffer(config: OtaConfig, offerId: string) {
  const result = await priceSelectedOffer(config, offerId);
  return {
    ...result,
    offer: publicTravelportOffer(result.offer),
  };
}

export async function prepareTravelportCheckout(
  config: OtaConfig,
  offerId: string,
) {
  if (!travelportFlightCheckoutReady(config)) {
    throw new OtaError("Travelport online checkout is paused.", 503);
  }
  return priceSelectedOffer(config, offerId);
}

// ---------------------------------------------------------------------------
// Booking Workbench Flow: bookTravelportFlight / lookup / cancel
// ---------------------------------------------------------------------------

const internalMetaSchema = z.object({
  catalogProductOfferingsId: z.string().min(1),
  selections: z.array(selectionItemSchema).min(1).max(MAX_MULTI_CITY_LEGS),
  contentSource: z.enum(["GDS", "NDC"]).default("GDS"),
  mode: z.enum(["test", "live"]).optional(),
});

function extractInternalMeta(config: OtaConfig, row: TravelportBookingRow) {
  const raw = (row.offer as Record<string, unknown> | null)?._travelport;
  const parsed = internalMetaSchema.safeParse(raw);
  if (parsed.success) {
    if (parsed.data.mode && parsed.data.mode !== row.mode) {
      throw new OtaError("Travelport booking mode mismatch.", 409);
    }
    return parsed.data;
  }
  if (row.providerOfferId.startsWith(TRAVELPORT_FLIGHT_PREFIX)) {
    const decoded = openTravelportSelection(
      config,
      row.providerOfferId,
      row.mode as TravelportMode,
    );
    return {
      catalogProductOfferingsId: decoded.catalogProductOfferingsId,
      selections: decoded.selections,
      contentSource: decoded.contentSource,
      mode: decoded.mode,
    };
  }
  throw new OtaError(
    "Travelport offer metadata is missing. Reconciliation is required.",
    409,
  );
}

function mapTitle(title?: string): string {
  switch ((title || "").toLowerCase()) {
    case "mr":
      return "MR";
    case "mrs":
      return "MRS";
    case "ms":
      return "MS";
    case "miss":
      return "MISS";
    case "dr":
      return "DR";
    default:
      return "MR";
  }
}

function mapGender(gender?: string): "Male" | "Female" {
  const g = (gender || "").toLowerCase();
  return g === "f" || g === "female" ? "Female" : "Male";
}

function parsePhone(rawPhone?: string, preferredCountryCode?: string) {
  const digits = String(rawPhone || "").replace(/[^\d]/g, "");
  const pref = String(preferredCountryCode || "").replace(/[^\d]/g, "");
  if (pref && digits.startsWith(pref) && digits.length > pref.length + 3) {
    return {
      countryAccessCode: pref,
      phoneNumber: digits.slice(pref.length),
    };
  }
  if (digits.length > 10) {
    const ccLen = digits.length - 10;
    return {
      countryAccessCode: digits.slice(0, Math.min(3, ccLen)),
      phoneNumber: digits.slice(Math.min(3, ccLen)),
    };
  }
  return {
    countryAccessCode: pref || "234",
    phoneNumber: digits || "0000000000",
  };
}

function extractLocatorFromReservation(
  reservation: any,
  workbenchID?: string,
): string | null {
  const normalizedWorkbench = workbenchID?.trim().toUpperCase();
  for (const receipt of asArray(reservation?.Receipt)) {
    const receiptType = String(receipt?.["@type"] || "").toLowerCase();
    const isConfirmationReceipt =
      receiptType.includes("confirmation") ||
      Boolean(
        receipt?.ConfirmationHold ||
          receipt?.Confirmation ||
          receipt?.ReceiptConfirmation,
      );
    if (!isConfirmationReceipt) continue;
    const candidates = [
      receipt?.ConfirmationHold?.Locator?.value,
      receipt?.Confirmation?.Locator?.value,
      receipt?.ReceiptConfirmation?.Confirmation?.Locator?.value,
      receipt?.ReceiptConfirmation?.ConfirmationHold?.Locator?.value,
      receipt?.ReceiptConfirmation?.Locator?.value,
    ];
    for (const candidate of candidates) {
      if (
        typeof candidate === "string" &&
        /^[A-Z0-9-]{4,32}$/i.test(candidate.trim())
      ) {
        const normalized = candidate.trim().toUpperCase();
        if (normalizedWorkbench && normalized === normalizedWorkbench) continue;
        return normalized;
      }
    }
  }
  return null;
}

function extractBookingIdComment(reservation: any): string | null {
  for (const group of asArray(reservation?.ReservationComment)) {
    for (const comment of asArray(group?.Comment)) {
      if (
        typeof comment?.name === "string" &&
        comment.name.trim().toUpperCase() === "RAUDAH_BOOKING" &&
        typeof comment?.value === "string" &&
        comment.value.trim()
      ) {
        return comment.value.trim();
      }
    }
  }
  return null;
}

function extractTravelerSurnames(reservation: any): string[] {
  return asArray(reservation?.Traveler)
    .map((t: any) =>
      typeof t?.PersonName?.Surname === "string"
        ? t.PersonName.Surname.trim().toUpperCase()
        : "",
    )
    .filter(Boolean);
}

function extractDocumentsFromReservation(reservation: any) {
  const docs: Array<{ type: "electronic_ticket"; unique_identifier: string }> = [];
  const seen = new Set<string>();
  for (const receipt of asArray(reservation?.Receipt)) {
    if (/cancel|void|refund|emd|invoice/i.test(String(receipt?.["@type"]))) continue;
    for (const doc of asArray(receipt?.Document)) {
      const metadata = [doc?.["@type"], doc?.documentType, doc?.type, doc?.status].join(" ");
      if (/cancel|void|refund|emd|invoice|miscellaneous|mco/i.test(metadata)) continue;
      const num =
        typeof doc?.Number === "string"
          ? doc.Number.trim()
          : typeof doc?.number === "string"
            ? doc.number.trim()
            : "";
      // Ignore non-ticket references and duplicate copies of the same ticket.
      if (/^\d{13}$/.test(num) && !seen.has(num)) {
        seen.add(num);
        docs.push({ type: "electronic_ticket", unique_identifier: num });
      }
    }
  }
  return docs;
}

export async function bookTravelportFlight(
  config: OtaConfig,
  row: TravelportBookingRow,
) {
  const mode = row.mode as TravelportMode;
  const meta = extractInternalMeta(config, row);

  // Step 1: Create Reservation Workbench
  const workbenchRes = await travelportRequest(
    config,
    mode,
    "/air/book/session/reservationworkbench",
    {
      method: "POST",
      body: {},
      versionHeaders: "content",
      timeout: 30_000,
    },
  );
  const wbErrors = extractTravelportErrors(workbenchRes);
  if (wbErrors.length > 0) {
    throw new OtaError(
      `Travelport rejected reservation workbench creation: ${wbErrors[0]}`,
      502,
    );
  }
  const workbenchID = String(
    workbenchRes?.ReservationResponse?.Reservation?.Identifier?.value ||
      workbenchRes?.ReservationResponse?.Reservation?.id ||
      workbenchRes?.Reservation?.Identifier?.value ||
      workbenchRes?.Identifier?.value ||
      "",
  );
  if (!workbenchID) {
    throw new OtaError(
      "Travelport did not return a reservation workbench session.",
      502,
    );
  }

  // Step 2: Add Offer to Workbench
  const addOfferRes = await travelportRequest(
    config,
    mode,
    `/air/book/airoffer/reservationworkbench/${encodeURIComponent(workbenchID)}/offers/buildfromcatalogproductofferings`,
    {
      method: "POST",
      body: buildOfferSelectionRequestBody(
        meta.catalogProductOfferingsId,
        meta.selections,
      ),
      versionHeaders: "content",
      timeout: 35_000,
    },
  );
  const addOfferErrors = extractTravelportErrors(addOfferRes);
  if (addOfferErrors.length > 0) {
    throw new OtaError(
      `Travelport rejected adding the offer to the workbench: ${addOfferErrors[0]}`,
      502,
    );
  }
  const addedOffer = asArray(
    addOfferRes?.OfferListResponse?.OfferID ?? addOfferRes?.OfferListResponse?.Offer,
  )[0];
  const workbenchOfferId = String(
    addedOffer?.Identifier?.value || addedOffer?.id || "",
  );
  const addedPrice = extractPriceInfo(addedOffer?.Price);
  if (!addedOffer || !addedPrice) {
    throw new OtaError(
      "Travelport did not return a priced offer on the reservation workbench. Reconciliation is required.",
      502,
    );
  }
  if (
    addedPrice.currency !== row.supplierCurrency ||
    Number(addedPrice.amount) > Number(row.supplierAmount)
  ) {
    throw new OtaError(
      "The airline fare changed before confirmation. Reconciliation is required.",
      409,
    );
  }

  // Step 3: Add Travelers to Workbench
  const travellers = asArray(row.travellers as any[]);
  const contact = (row.contact as {
    email?: string;
    phone?: string;
    phoneCountryCode?: string;
  }) || {};
  const offerPassengers = asArray(
    (row.offer as { passengers?: Array<{ id?: string; type?: string }> } | null)
      ?.passengers,
  );

  const mappedTravelers = travellers.map((t, index) => {
    const offerPax = offerPassengers.find((p) => p?.id && p.id === t?.id);
    const passengerTypeCode = offerPax?.type === "child" ? "CNN" : "ADT";
    const gender = mapGender(t?.gender);
    const phone = parsePhone(
      t?.phone_number || contact.phone,
      contact.phoneCountryCode,
    );
    const email = t?.email || contact.email || "";
    const passport = Array.isArray(t?.identity_documents)
      ? t.identity_documents[0]
      : undefined;

    return {
      "@type": "Traveler",
      id: `t${index + 1}`,
      birthDate: t?.born_on,
      gender,
      passengerTypeCode,
      PersonName: {
        "@type": "PersonNameDetail",
        Prefix: mapTitle(t?.title),
        Given: t?.given_name,
        Surname: t?.family_name,
      },
      Telephone: [
        {
          "@type": "Telephone",
          countryAccessCode: phone.countryAccessCode,
          phoneNumber: phone.phoneNumber,
          role: "Mobile",
        },
      ],
      ...(email
        ? {
            Email: [
              {
                "@type": "Email",
                value: email,
              },
            ],
          }
        : {}),
      ...(passport
        ? {
            TravelDocument: [
              {
                "@type": "TravelDocumentDetail",
                docNumber: passport.unique_identifier,
                docType: "Passport",
                expireDate: passport.expires_on,
                issueCountry: passport.issuing_country_code,
                birthCountry:
                  t?.nationality ||
                  passport.nationality ||
                  passport.issuing_country_code,
                birthDate: t?.born_on,
                gender,
                PersonName: {
                  "@type": "PersonName",
                  Given: t?.given_name,
                  Surname: t?.family_name,
                },
              },
            ],
          }
        : {}),
    };
  });

  const addTravelersRes = await travelportRequest(
    config,
    mode,
    `/air/book/traveler/reservationworkbench/${encodeURIComponent(workbenchID)}/travelers/list`,
    {
      method: "POST",
      body: {
        TravelerListRequest: {
          Traveler: mappedTravelers,
        },
      },
      versionHeaders: "content",
      timeout: 30_000,
    },
  );
  const travelerErrors = extractTravelportErrors(addTravelersRes);
  if (travelerErrors.length > 0) {
    throw new OtaError(
      `Travelport rejected traveler details on the reservation workbench: ${travelerErrors[0]}`,
      502,
    );
  }

  // Step 4: Commit Reservation
  const commitRes = await travelportRequest(
    config,
    mode,
    `/air/book/reservation/reservations/${encodeURIComponent(workbenchID)}`,
    {
      method: "POST",
      body: {
        ReservationQueryCommitReservation: {
          errorWhenOfferPriceChangesInd: true,
          ReceivedFrom: "RAUDAH_OTA",
          ReservationComment: [
            {
              "@type": "ReservationComment",
              Comment: [
                {
                  name: "RAUDAH_BOOKING",
                  value: row.id,
                },
              ],
            },
          ],
        },
      },
      versionHeaders: "content",
      timeout: 90_000,
    },
  );

  const commitErrors = extractTravelportErrors(commitRes);
  if (commitErrors.length > 0) {
    throw new OtaError(
      `Travelport rejected reservation commit: ${commitErrors[0]}`,
      502,
    );
  }

  const reservation = commitRes?.ReservationResponse?.Reservation ?? commitRes?.Reservation;
  const locator = extractLocatorFromReservation(reservation, workbenchID);
  if (!locator) {
    throw new OtaError(
      "Travelport did not return a PNR locator. Reconciliation is required.",
      502,
    );
  }

  const committedOffer = asArray(reservation?.Offer)[0];
  const committedPrice = extractPriceInfo(committedOffer?.Price);
  const documents = extractDocumentsFromReservation(reservation);
  const priceNeedsReview = Boolean(
    committedPrice &&
      (committedPrice.currency !== row.supplierCurrency ||
        (!sameSupplierAmount(committedPrice.amount, row.supplierAmount) &&
          Number(committedPrice.amount) > Number(row.supplierAmount))),
  );

  if (priceNeedsReview || !committedPrice || documents.length < Math.max(1, travellers.length)) {
    return {
      id: locator,
      booking_reference: locator,
      status: "requires_review" as const,
      awaitingTickets: !priceNeedsReview && !!committedPrice,
      issue: priceNeedsReview || !committedPrice
        ? "Check the Travelport fare against the paid amount."
        : "Reservation held. Check ticket issuance for every traveller before confirming.",
      ...(committedPrice ? { total_amount: committedPrice.amount, total_currency: committedPrice.currency } : {}),
      workbench_id: workbenchID,
      ...(workbenchOfferId ? { offer_id: workbenchOfferId } : {}),
      documents,
    };
  }

  return {
    id: locator,
    booking_reference: locator,
    status: "confirmed" as const,
    total_amount: committedPrice?.amount ?? row.supplierAmount,
    total_currency: committedPrice?.currency ?? row.supplierCurrency,
    workbench_id: workbenchID,
    ...(workbenchOfferId ? { offer_id: workbenchOfferId } : {}),
    documents,
  };
}

export async function lookupTravelportFlight(
  config: OtaConfig,
  row: Pick<
    TravelportBookingRow,
    "mode" | "providerBookingId" | "supplierAmount" | "supplierCurrency"
  > & {
    id?: string;
    travellers?: unknown;
  },
  options?: { requireMatch?: boolean },
) {
  if (!row.providerBookingId) return null;
  const mode = row.mode as TravelportMode;
  const res = await travelportRequest(
    config,
    mode,
    `/air/book/reservation/reservations/${encodeURIComponent(row.providerBookingId)}`,
    {
      method: "GET",
      versionHeaders: "content",
      timeout: 25_000,
    },
  );

  const lookupErrors = extractTravelportErrors(res);
  if (lookupErrors.length > 0) {
    throw new OtaError(
      `Travelport returned an error looking up the flight reservation: ${lookupErrors[0]}`,
      502,
    );
  }

  const reservation = res?.ReservationResponse?.Reservation ?? res?.Reservation;
  if (!reservation || typeof reservation !== "object") {
    throw new OtaError(
      "Travelport returned an incomplete reservation record.",
      502,
    );
  }

  const receipts = asArray(reservation.Receipt);
  const returnedLocator = extractLocatorFromReservation(reservation) ||
    receipts.find((receipt) => receipt?.Cancellation?.Locator?.value)?.Cancellation?.Locator?.value;
  if (!returnedLocator || typeof returnedLocator !== "string" ||
      returnedLocator.toUpperCase() !== row.providerBookingId.toUpperCase())
    throw new OtaError("Provider reservation locator does not match this checkout", 409);
  const locator = row.providerBookingId;
  const cancelled = receipts.some((r) => {
    const type = String(r?.["@type"] || "").toLowerCase();
    const status = String(r?.status || r?.Confirmation?.status || "").toLowerCase();
    return type.includes("cancel") || status === "cancelled" || status === "canceled";
  });

  const firstOffer = asArray(reservation.Offer)[0];
  const priceInfo = extractPriceInfo(firstOffer?.Price);
  const documents = extractDocumentsFromReservation(reservation);
  const bookingCommentId = extractBookingIdComment(reservation);
  const reservationSurnames = extractTravelerSurnames(reservation);
  const expectedSurnames = asArray(row.travellers as any[])
    .map((t: any) =>
      typeof t?.family_name === "string" ? t.family_name.trim().toUpperCase() : "",
    )
    .filter(Boolean);

  if (bookingCommentId && row.id && bookingCommentId !== row.id) {
    throw new OtaError(
      "Provider record does not match this checkout",
      options?.requireMatch ? 409 : 502,
    );
  }

  if (options?.requireMatch) {
    const commentMatched = Boolean(bookingCommentId && row.id && bookingCommentId === row.id);
    const surnamesMatched =
      reservationSurnames.length > 0 &&
      expectedSurnames.length > 0 &&
      expectedSurnames.every((surname) => reservationSurnames.includes(surname));
    if (
      reservationSurnames.length > 0 &&
      expectedSurnames.length > 0 &&
      !surnamesMatched
    ) {
      throw new OtaError("Provider record travellers do not match this checkout", 409);
    }
    // Surnames and totals alone can coincide for unrelated bookings.
    if (!commentMatched) {
      throw new OtaError(
        "Provider record could not be correlated to this checkout",
        409,
      );
    }
    if (
      !priceInfo ||
      priceInfo.currency !== row.supplierCurrency ||
      !sameSupplierAmount(priceInfo.amount, row.supplierAmount)
    ) {
      throw new OtaError(
        "Provider record total does not match this checkout",
        409,
      );
    }
  }

  const priceNeedsReview = Boolean(
    !cancelled &&
      priceInfo &&
      (priceInfo.currency !== row.supplierCurrency ||
        (!sameSupplierAmount(priceInfo.amount, row.supplierAmount) &&
          Number(priceInfo.amount) > Number(row.supplierAmount))),
  );

  const expectedTickets = Math.max(1, Array.isArray(row.travellers) ? row.travellers.length : 0);
  const issue = priceNeedsReview || !priceInfo
    ? "Check the Travelport fare against the paid amount."
    : documents.length < expectedTickets
      ? "Reservation held. Check ticket issuance for every traveller before confirming."
      : undefined;
  return {
    id: locator,
    booking_reference: locator,
    status: cancelled ? ("cancelled" as const) : issue ? ("requires_review" as const) : ("confirmed" as const),
    ...(!cancelled && issue ? { issue, awaitingTickets: !priceNeedsReview && !!priceInfo } : {}),
    ...(priceInfo ? { total_amount: priceInfo.amount, total_currency: priceInfo.currency } : {}),
    documents,
  };
}

export async function cancelTravelportFlight(
  config: OtaConfig,
  row: Pick<TravelportBookingRow, "mode" | "providerBookingId" | "offer"> & { providerResult?: unknown },
) {
  if (!row.providerBookingId) {
    throw new OtaError(
      "Cannot cancel a Travelport booking without a PNR locator.",
      400,
    );
  }
  const mode = row.mode as TravelportMode;
  const locator = row.providerBookingId;
  // Only the held GDS reservation path is implemented here. NDC cancellation
  // needs a separate workbench flow and ticketed orders need servicing.
  if ((row.offer as { _travelport?: { contentSource?: string } } | null)?._travelport?.contentSource !== "GDS" ||
      (row.providerResult as { documents?: unknown[] } | null)?.documents?.length)
    throw new OtaError("Review cancellation with Travelport for this content source.", 409);
  const res = await travelportRequest(
    config,
    mode,
    `/air/receipt/reservations/${encodeURIComponent(locator)}/receipts`,
    {
      method: "POST",
      versionHeaders: "content",
      timeout: 30_000,
    },
  );

  const firstReceipt = asArray(
    res?.ReceiptListResponse?.ReceiptID ?? res?.ReceiptListResponse?.Receipt,
  )[0];
  if (extractTravelportErrors(res).length || firstReceipt?.["@type"] !== "ReceiptCancellation" ||
      String(firstReceipt?.Cancellation?.Locator?.value || "").toUpperCase() !== locator.toUpperCase()) {
    throw new OtaError("Cancellation unconfirmed. Retrieve the reservation before any further action.", 502);
  }
  const receiptId =
    typeof firstReceipt?.id === "string"
      ? firstReceipt.id
      : typeof firstReceipt?.Identifier?.value === "string"
        ? firstReceipt.Identifier.value
        : undefined;

  return {
    id: locator,
    booking_reference: locator,
    status: "cancelled" as const,
    cancelled_at: new Date().toISOString(),
    ...(receiptId ? { receipt_id: receiptId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Connection Check
// ---------------------------------------------------------------------------

export async function checkTravelportConnection(
  config: OtaConfig,
  mode?: TravelportMode,
) {
  const targetMode: TravelportMode = mode ?? config.travelportMode;
  requireCredentials(config, targetMode);
  const departureDate = new Date(Date.now() + 30 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const input: TravelportFlightSearch = {
    origin: "JFK",
    destination: "LAX",
    departureDate,
    adults: 1,
    childAges: [],
    cabinClass: "economy",
  };
  const payload = await rawSearchTravelport(config, targetMode, input, 5);
  const offers = parseCatalogResponse(config, targetMode, input, payload, false);
  return {
    ok: true as const,
    mode: targetMode,
    offersFound: offers.length,
  };
}

// ---------------------------------------------------------------------------
// Built-in Airport Directory for Travelport Places Autocomplete
// ---------------------------------------------------------------------------

type DirectoryAirport = {
  iata_code: string;
  name: string;
  city_name: string;
  country: string;
};

const AIRPORT_DIRECTORY: readonly DirectoryAirport[] = [
  // Nigeria
  { iata_code: "LOS", name: "Murtala Muhammed International Airport", city_name: "Lagos", country: "Nigeria" },
  { iata_code: "ABV", name: "Nnamdi Azikiwe International Airport", city_name: "Abuja", country: "Nigeria" },
  { iata_code: "KAN", name: "Mallam Aminu Kano International Airport", city_name: "Kano", country: "Nigeria" },
  { iata_code: "PHC", name: "Port Harcourt International Airport", city_name: "Port Harcourt", country: "Nigeria" },
  { iata_code: "ENU", name: "Akanu Ibiam International Airport", city_name: "Enugu", country: "Nigeria" },
  { iata_code: "CBQ", name: "Margaret Ekpo International Airport", city_name: "Calabar", country: "Nigeria" },
  { iata_code: "BEN", name: "Benin Airport", city_name: "Benin City", country: "Nigeria" },
  { iata_code: "ILR", name: "Ilorin International Airport", city_name: "Ilorin", country: "Nigeria" },
  { iata_code: "QOW", name: "Sam Mbakwe International Cargo Airport", city_name: "Owerri", country: "Nigeria" },
  { iata_code: "KAD", name: "Kaduna International Airport", city_name: "Kaduna", country: "Nigeria" },
  { iata_code: "YOL", name: "Yola Airport", city_name: "Yola", country: "Nigeria" },
  { iata_code: "MIU", name: "Maiduguri International Airport", city_name: "Maiduguri", country: "Nigeria" },
  { iata_code: "SKO", name: "Sadiq Abubakar III International Airport", city_name: "Sokoto", country: "Nigeria" },
  { iata_code: "ABB", name: "Asaba International Airport", city_name: "Asaba", country: "Nigeria" },
  { iata_code: "QRW", name: "Osubi Airport", city_name: "Warri", country: "Nigeria" },
  { iata_code: "JOS", name: "Yakubu Gowon Airport", city_name: "Jos", country: "Nigeria" },
  { iata_code: "AKR", name: "Akure Airport", city_name: "Akure", country: "Nigeria" },
  { iata_code: "QUO", name: "Victor Attah International Airport", city_name: "Uyo", country: "Nigeria" },
  { iata_code: "IBA", name: "Ibadan Airport", city_name: "Ibadan", country: "Nigeria" },
  // Saudi Arabia
  { iata_code: "JED", name: "King Abdulaziz International Airport", city_name: "Jeddah", country: "Saudi Arabia" },
  { iata_code: "MED", name: "Prince Mohammad Bin Abdulaziz International Airport", city_name: "Madinah", country: "Saudi Arabia" },
  { iata_code: "RUH", name: "King Khalid International Airport", city_name: "Riyadh", country: "Saudi Arabia" },
  { iata_code: "DMM", name: "King Fahd International Airport", city_name: "Dammam", country: "Saudi Arabia" },
  { iata_code: "AHB", name: "Abha International Airport", city_name: "Abha", country: "Saudi Arabia" },
  { iata_code: "TIF", name: "Taif International Airport", city_name: "Taif", country: "Saudi Arabia" },
  { iata_code: "GIZ", name: "King Abdullah Bin Abdulaziz Airport", city_name: "Jizan", country: "Saudi Arabia" },
  { iata_code: "ELQ", name: "Prince Nayef Bin Abdulaziz International Airport", city_name: "Gassim", country: "Saudi Arabia" },
  { iata_code: "TUU", name: "Prince Sultan Bin Abdulaziz Airport", city_name: "Tabuk", country: "Saudi Arabia" },
  { iata_code: "YNB", name: "Prince Abdul Mohsin Bin Abdulaziz Airport", city_name: "Yanbu", country: "Saudi Arabia" },
  // UAE & Middle East
  { iata_code: "DXB", name: "Dubai International Airport", city_name: "Dubai", country: "United Arab Emirates" },
  { iata_code: "AUH", name: "Zayed International Airport", city_name: "Abu Dhabi", country: "United Arab Emirates" },
  { iata_code: "SHJ", name: "Sharjah International Airport", city_name: "Sharjah", country: "United Arab Emirates" },
  { iata_code: "DOH", name: "Hamad International Airport", city_name: "Doha", country: "Qatar" },
  { iata_code: "KWI", name: "Kuwait International Airport", city_name: "Kuwait City", country: "Kuwait" },
  { iata_code: "BAH", name: "Bahrain International Airport", city_name: "Manama", country: "Bahrain" },
  { iata_code: "MCT", name: "Muscat International Airport", city_name: "Muscat", country: "Oman" },
  { iata_code: "AMM", name: "Queen Alia International Airport", city_name: "Amman", country: "Jordan" },
  { iata_code: "CAI", name: "Cairo International Airport", city_name: "Cairo", country: "Egypt" },
  { iata_code: "IST", name: "Istanbul Airport", city_name: "Istanbul", country: "Turkey" },
  { iata_code: "SAW", name: "Sabiha Gokcen International Airport", city_name: "Istanbul", country: "Turkey" },
  // United Kingdom & Ireland
  { iata_code: "LHR", name: "London Heathrow Airport", city_name: "London", country: "United Kingdom" },
  { iata_code: "LGW", name: "London Gatwick Airport", city_name: "London", country: "United Kingdom" },
  { iata_code: "STN", name: "London Stansted Airport", city_name: "London", country: "United Kingdom" },
  { iata_code: "LTN", name: "London Luton Airport", city_name: "London", country: "United Kingdom" },
  { iata_code: "LCY", name: "London City Airport", city_name: "London", country: "United Kingdom" },
  { iata_code: "MAN", name: "Manchester Airport", city_name: "Manchester", country: "United Kingdom" },
  { iata_code: "BHX", name: "Birmingham Airport", city_name: "Birmingham", country: "United Kingdom" },
  { iata_code: "EDI", name: "Edinburgh Airport", city_name: "Edinburgh", country: "United Kingdom" },
  { iata_code: "GLA", name: "Glasgow Airport", city_name: "Glasgow", country: "United Kingdom" },
  { iata_code: "DUB", name: "Dublin Airport", city_name: "Dublin", country: "Ireland" },
  // USA & Canada
  { iata_code: "JFK", name: "John F. Kennedy International Airport", city_name: "New York", country: "United States" },
  { iata_code: "EWR", name: "Newark Liberty International Airport", city_name: "Newark", country: "United States" },
  { iata_code: "LGA", name: "LaGuardia Airport", city_name: "New York", country: "United States" },
  { iata_code: "LAX", name: "Los Angeles International Airport", city_name: "Los Angeles", country: "United States" },
  { iata_code: "SFO", name: "San Francisco International Airport", city_name: "San Francisco", country: "United States" },
  { iata_code: "ORD", name: "O'Hare International Airport", city_name: "Chicago", country: "United States" },
  { iata_code: "ATL", name: "Hartsfield-Jackson Atlanta International Airport", city_name: "Atlanta", country: "United States" },
  { iata_code: "DFW", name: "Dallas/Fort Worth International Airport", city_name: "Dallas", country: "United States" },
  { iata_code: "IAH", name: "George Bush Intercontinental Airport", city_name: "Houston", country: "United States" },
  { iata_code: "MIA", name: "Miami International Airport", city_name: "Miami", country: "United States" },
  { iata_code: "MCO", name: "Orlando International Airport", city_name: "Orlando", country: "United States" },
  { iata_code: "BOS", name: "Boston Logan International Airport", city_name: "Boston", country: "United States" },
  { iata_code: "IAD", name: "Washington Dulles International Airport", city_name: "Washington", country: "United States" },
  { iata_code: "DCA", name: "Ronald Reagan Washington National Airport", city_name: "Washington", country: "United States" },
  { iata_code: "SEA", name: "Seattle-Tacoma International Airport", city_name: "Seattle", country: "United States" },
  { iata_code: "DEN", name: "Denver International Airport", city_name: "Denver", country: "United States" },
  { iata_code: "LAS", name: "Harry Reid International Airport", city_name: "Las Vegas", country: "United States" },
  { iata_code: "PHX", name: "Phoenix Sky Harbor International Airport", city_name: "Phoenix", country: "United States" },
  { iata_code: "CLT", name: "Charlotte Douglas International Airport", city_name: "Charlotte", country: "United States" },
  { iata_code: "DTW", name: "Detroit Metropolitan Airport", city_name: "Detroit", country: "United States" },
  { iata_code: "PHL", name: "Philadelphia International Airport", city_name: "Philadelphia", country: "United States" },
  { iata_code: "YYZ", name: "Toronto Pearson International Airport", city_name: "Toronto", country: "Canada" },
  { iata_code: "YUL", name: "Montreal-Trudeau International Airport", city_name: "Montreal", country: "Canada" },
  { iata_code: "YVR", name: "Vancouver International Airport", city_name: "Vancouver", country: "Canada" },
  { iata_code: "YYC", name: "Calgary International Airport", city_name: "Calgary", country: "Canada" },
  // Europe
  { iata_code: "CDG", name: "Paris Charles de Gaulle Airport", city_name: "Paris", country: "France" },
  { iata_code: "ORY", name: "Paris Orly Airport", city_name: "Paris", country: "France" },
  { iata_code: "AMS", name: "Amsterdam Airport Schiphol", city_name: "Amsterdam", country: "Netherlands" },
  { iata_code: "FRA", name: "Frankfurt Airport", city_name: "Frankfurt", country: "Germany" },
  { iata_code: "MUC", name: "Munich Airport", city_name: "Munich", country: "Germany" },
  { iata_code: "MAD", name: "Adolfo Suarez Madrid-Barajas Airport", city_name: "Madrid", country: "Spain" },
  { iata_code: "BCN", name: "Josep Tarradellas Barcelona-El Prat Airport", city_name: "Barcelona", country: "Spain" },
  { iata_code: "FCO", name: "Leonardo da Vinci-Fiumicino Airport", city_name: "Rome", country: "Italy" },
  { iata_code: "MXP", name: "Milan Malpensa Airport", city_name: "Milan", country: "Italy" },
  { iata_code: "ZRH", name: "Zurich Airport", city_name: "Zurich", country: "Switzerland" },
  { iata_code: "GVA", name: "Geneva Airport", city_name: "Geneva", country: "Switzerland" },
  { iata_code: "VIE", name: "Vienna International Airport", city_name: "Vienna", country: "Austria" },
  { iata_code: "BRU", name: "Brussels Airport", city_name: "Brussels", country: "Belgium" },
  { iata_code: "LIS", name: "Humberto Delgado Airport", city_name: "Lisbon", country: "Portugal" },
  { iata_code: "ATH", name: "Athens International Airport", city_name: "Athens", country: "Greece" },
  { iata_code: "CPH", name: "Copenhagen Airport", city_name: "Copenhagen", country: "Denmark" },
  { iata_code: "ARN", name: "Stockholm Arlanda Airport", city_name: "Stockholm", country: "Sweden" },
  // Africa
  { iata_code: "ACC", name: "Kotoka International Airport", city_name: "Accra", country: "Ghana" },
  { iata_code: "ADD", name: "Addis Ababa Bole International Airport", city_name: "Addis Ababa", country: "Ethiopia" },
  { iata_code: "NBO", name: "Jomo Kenyatta International Airport", city_name: "Nairobi", country: "Kenya" },
  { iata_code: "JNB", name: "O. R. Tambo International Airport", city_name: "Johannesburg", country: "South Africa" },
  { iata_code: "CPT", name: "Cape Town International Airport", city_name: "Cape Town", country: "South Africa" },
  { iata_code: "CMN", name: "Mohammed V International Airport", city_name: "Casablanca", country: "Morocco" },
  { iata_code: "ALG", name: "Houari Boumediene Airport", city_name: "Algiers", country: "Algeria" },
  { iata_code: "TUN", name: "Tunis-Carthage International Airport", city_name: "Tunis", country: "Tunisia" },
  { iata_code: "DKR", name: "Blaise Diagne International Airport", city_name: "Dakar", country: "Senegal" },
  { iata_code: "ABJ", name: "Felix-Houphouet-Boigny International Airport", city_name: "Abidjan", country: "Ivory Coast" },
  { iata_code: "LFW", name: "Gnassingbe Eyadema International Airport", city_name: "Lome", country: "Togo" },
  { iata_code: "COO", name: "Cadjehoun Airport", city_name: "Cotonou", country: "Benin" },
  { iata_code: "DLA", name: "Douala International Airport", city_name: "Douala", country: "Cameroon" },
  { iata_code: "KGL", name: "Kigali International Airport", city_name: "Kigali", country: "Rwanda" },
  { iata_code: "EBB", name: "Entebbe International Airport", city_name: "Entebbe", country: "Uganda" },
  { iata_code: "DAR", name: "Julius Nyerere International Airport", city_name: "Dar es Salaam", country: "Tanzania" },
  // Asia & Oceania
  { iata_code: "SIN", name: "Singapore Changi Airport", city_name: "Singapore", country: "Singapore" },
  { iata_code: "HKG", name: "Hong Kong International Airport", city_name: "Hong Kong", country: "Hong Kong" },
  { iata_code: "BKK", name: "Suvarnabhumi Airport", city_name: "Bangkok", country: "Thailand" },
  { iata_code: "KUL", name: "Kuala Lumpur International Airport", city_name: "Kuala Lumpur", country: "Malaysia" },
  { iata_code: "BOM", name: "Chhatrapati Shivaji Maharaj International Airport", city_name: "Mumbai", country: "India" },
  { iata_code: "DEL", name: "Indira Gandhi International Airport", city_name: "New Delhi", country: "India" },
  { iata_code: "HND", name: "Tokyo Haneda Airport", city_name: "Tokyo", country: "Japan" },
  { iata_code: "NRT", name: "Narita International Airport", city_name: "Tokyo", country: "Japan" },
  { iata_code: "ICN", name: "Incheon International Airport", city_name: "Seoul", country: "South Korea" },
  { iata_code: "PEK", name: "Beijing Capital International Airport", city_name: "Beijing", country: "China" },
  { iata_code: "PVG", name: "Shanghai Pudong International Airport", city_name: "Shanghai", country: "China" },
  { iata_code: "CGK", name: "Soekarno-Hatta International Airport", city_name: "Jakarta", country: "Indonesia" },
  { iata_code: "KHI", name: "Jinnah International Airport", city_name: "Karachi", country: "Pakistan" },
  { iata_code: "ISB", name: "Islamabad International Airport", city_name: "Islamabad", country: "Pakistan" },
  { iata_code: "SYD", name: "Sydney Kingsford Smith Airport", city_name: "Sydney", country: "Australia" },
  { iata_code: "MEL", name: "Melbourne Airport", city_name: "Melbourne", country: "Australia" },
];

const AIRPORT_BY_CODE = new Map(
  AIRPORT_DIRECTORY.map((a) => [a.iata_code, a]),
);

function airportNameByCode(code: string): string | undefined {
  return AIRPORT_BY_CODE.get(code.toUpperCase())?.name;
}

export async function travelportFlightPlaces(
  _config: OtaConfig,
  term: string,
): Promise<Array<{ iata_code: string; name: string; city_name: string }>> {
  const q = term.trim().toLowerCase();
  if (!q) return [];
  const scored: Array<{ score: number; airport: DirectoryAirport }> = [];
  for (const airport of AIRPORT_DIRECTORY) {
    const code = airport.iata_code.toLowerCase();
    const city = airport.city_name.toLowerCase();
    const name = airport.name.toLowerCase();
    const country = airport.country.toLowerCase();
    let score = 0;
    if (code === q) score = 100;
    else if (code.startsWith(q)) score = 80;
    else if (city.startsWith(q)) score = 60;
    else if (name.startsWith(q)) score = 50;
    else if (city.includes(q)) score = 40;
    else if (name.includes(q)) score = 30;
    else if (country.includes(q)) score = 20;
    if (score > 0) scored.push({ score, airport });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.airport.iata_code.localeCompare(b.airport.iata_code))
    .slice(0, 20)
    .map(({ airport: { iata_code, name, city_name } }) => ({
      iata_code,
      name,
      city_name,
    }));
}
