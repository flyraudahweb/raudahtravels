import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settingsStore = vi.hoisted(() => new Map<string, { id: string; key: string; value: unknown }>());

vi.mock("@workspace/db", () => {
  const extractKeyFromWhere = (where: unknown): string | null => {
    try {
      const serialized = JSON.stringify(where);
      if (serialized?.includes("paystack_secret_key")) return "paystack_secret_key";
      if (serialized?.includes("ota_config")) return "ota_config";
    } catch {
      // Fallback below
    }
    return null;
  };
  return {
    siteSettingsTable: {
      id: "id",
      key: "key",
      value: "value",
    },
    otaBookingsTable: {},
    otaEventsTable: {},
    otaPaymentCredentialsTable: {},
    db: {
      query: {
        siteSettingsTable: {
          findFirst: vi.fn(async (opts?: { where?: unknown }) => {
            const key = extractKeyFromWhere(opts?.where) ?? "ota_config";
            return settingsStore.get(key);
          }),
        },
      },
      insert: vi.fn(() => ({
        values: (row: { id: string; key: string; value: unknown }) => ({
          onConflictDoUpdate: (opts: { set: { value: unknown } }) => ({
            returning: async () => {
              const existing = settingsStore.get(row.key);
              const saved = existing
                ? { ...existing, value: opts.set.value }
                : { id: row.id, key: row.key, value: row.value };
              settingsStore.set(row.key, saved);
              return [{ id: saved.id }];
            },
          }),
        }),
      })),
    },
  };
});

import {
  configSchema,
  getOtaConfig,
  safeConfig,
  saveOtaConfig,
  travelportCredentialsForMode,
  travelportFlightCheckoutReady,
  travelportFlightSearchReady,
  type OtaConfig,
} from "../src/services/ota/config";
import { searchFlights } from "../src/services/ota/flightSuppliers";
import { paystackKey } from "../src/services/ota/booking";
import {
  TRAVELPORT_FLIGHT_PREFIX,
  bookTravelportFlight,
  cancelTravelportFlight,
  checkTravelportConnection,
  clearTravelportTokenCache,
  lookupTravelportFlight,
  prepareTravelportCheckout,
  publicTravelportOffer,
  searchTravelportFlights,
  travelportFlightPlaces,
  verifyTravelportOffer,
  type TravelportBookingRow,
} from "../src/services/ota/travelport";

const TEST_ENCRYPTION_KEY = "a".repeat(64);

function makeConfig(overrides: Partial<OtaConfig> = {}): OtaConfig {
  return configSchema.parse({
    flightsEnabled: true,
    primaryFlightsEnabled: false,
    bilalFlightsEnabled: false,
    nuiteeFlightsEnabled: false,
    travelportFlightsEnabled: true,
    travelportSalesEnabled: true,
    travelportMode: "test",
    travelportMarkupPercent: 10,
    travelportContentSources: ["GDS", "NDC"],
    travelportTestClientId: "tp-test-client-id",
    travelportTestClientSecret: "tp-test-client-secret",
    travelportTestUsername: "TP77215479",
    travelportTestPassword: "tp-test-password",
    travelportTestPcc: "7K99_1G",
    travelportTestAccessGroup: "",
    travelportLiveClientId: "tp-live-client-id",
    travelportLiveClientSecret: "tp-live-client-secret",
    travelportLiveUsername: "TP99887766",
    travelportLivePassword: "tp-live-password",
    travelportLivePcc: "8M11_1G",
    travelportLiveAccessGroup: "",
    rates: { NGN: 1, USD: 1500, GBP: 1900, EUR: 1600 },
    serviceFeeNgn: 500,
    supportEmail: "travel@raudah.test",
    ...overrides,
  });
}

function makeOneWayCatalogPayload(opts?: {
  useFallbackPrice?: boolean;
  expiryDate?: string;
}) {
  const expiry =
    opts?.expiryDate ?? new Date(Date.now() + 20 * 60_000).toISOString();
  const priceNode = {
    "@type": "PriceDetail",
    CurrencyCode: { value: "USD", decimalPlace: 2 },
    TotalPrice: 420.5,
  };
  return {
    CatalogProductOfferingsResponse: {
      CatalogProductOfferings: {
        Identifier: { value: "cpo-oneway-123" },
        CatalogProductOffering: [
          {
            id: "o1",
            sequence: 1,
            ProductBrandOptions: [
              {
                flightRefs: ["f1"],
                ProductBrandOffering: [
                  {
                    ...(opts?.useFallbackPrice
                      ? { Price: priceNode }
                      : { BestCombinablePrice: priceNode }),
                    contentSource: "GDS",
                    Product: [{ productRef: "p1" }],
                    Brand: { brandRef: "b1" },
                    TermsAndConditions: { termsAndConditionsRef: "tc1" },
                  },
                ],
              },
            ],
          },
        ],
      },
      ReferenceList: [
        {
          "@type": "ReferenceListFlight",
          Flight: [
            {
              id: "f1",
              carrier: "AA",
              operatingCarrier: "AA",
              number: "117",
              equipment: "77W",
              duration: "PT6H15M",
              stops: 0,
              Departure: { location: "JFK", date: "2027-02-10", time: "08:30:00" },
              Arrival: { location: "LAX", date: "2027-02-10", time: "11:45:00" },
            },
          ],
        },
        {
          "@type": "ReferenceListProduct",
          Product: [
            {
              id: "p1",
              totalDuration: "PT6H15M",
              FlightSegment: [{ Flight: { FlightRef: "f1" } }],
            },
          ],
        },
        {
          "@type": "ReferenceListBrand",
          Brand: [{ id: "b1", name: "Main Cabin" }],
        },
        {
          "@type": "ReferenceListTermsAndConditions",
          TermsAndConditions: [
            {
              id: "tc1",
              ExpiryDate: expiry,
              BaggageAllowance: [
                {
                  baggageType: "CarryOn",
                  passengerTypeCodes: ["ADT"],
                  BaggageItem: [
                    {
                      includedInOfferPrice: "Yes",
                      quantity: 1,
                      Measurement: [
                        { measurementType: "Weight", value: 10, unit: "Kilograms" },
                      ],
                      Text: ["Carry-on bag"],
                    },
                  ],
                },
                {
                  baggageType: "FirstCheckedBag",
                  passengerTypeCodes: ["ADT"],
                  BaggageItem: [
                    {
                      includedInOfferPrice: "Yes",
                      quantity: 1,
                      Measurement: [
                        { measurementType: "Weight", value: 50, unit: "Pounds" },
                      ],
                    },
                  ],
                },
              ],
              Penalties: [
                {
                  Cancel: [{ PenaltyApplies: "NotPermitted", refundable: false }],
                  Change: [
                    {
                      PenaltyApplies: "Anytime",
                      changeable: true,
                      Amount: { value: 75, code: "USD" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function makeAirPricePayload(opts?: {
  totalPrice?: number;
  currency?: string;
  offerId?: string;
  expiryDate?: string;
}) {
  const expiry =
    opts?.expiryDate ?? new Date(Date.now() + 20 * 60_000).toISOString();
  return {
    OfferListResponse: {
      OfferID: [
        {
          id: opts?.offerId ?? "priced-offer-999",
          Identifier: { value: opts?.offerId ?? "priced-offer-999" },
          Price: {
            CurrencyCode: { value: opts?.currency ?? "USD", decimalPlace: 2 },
            TotalPrice: opts?.totalPrice ?? 420.5,
          },
          Product: [{ productRef: "p1" }],
          TermsAndConditionsFull: [{ termsAndConditionsRef: "tc1" }],
        },
      ],
      ReferenceList: [
        {
          "@type": "ReferenceListFlight",
          Flight: [
            {
              id: "f1",
              carrier: "AA",
              number: "117",
              duration: "PT6H15M",
              Departure: { location: "JFK", date: "2027-02-10", time: "08:30:00" },
              Arrival: { location: "LAX", date: "2027-02-10", time: "11:45:00" },
            },
          ],
        },
        {
          "@type": "ReferenceListProduct",
          Product: [
            {
              id: "p1",
              totalDuration: "PT6H15M",
              FlightSegment: [{ Flight: { FlightRef: "f1" } }],
            },
          ],
        },
        {
          "@type": "ReferenceListTermsAndConditions",
          TermsAndConditions: [
            {
              id: "tc1",
              ExpiryDate: expiry,
            },
          ],
        },
      ],
    },
  };
}

beforeEach(() => {
  vi.stubEnv("SETTINGS_ENCRYPTION_KEY", TEST_ENCRYPTION_KEY);
  vi.stubEnv("APP_URL", "https://raudah.test");
  clearTravelportTokenCache();
  settingsStore.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  clearTravelportTokenCache();
});

describe("Travelport JSON Air API v11", () => {
  describe("OAuth 2.0 authentication, caching, 401 refresh, and mandatory headers", () => {
    it("authenticates against pre-prod and live OAuth endpoints, caches tokens for 24h, and refreshes once on 401", async () => {
      const oauthCalls: Array<{ url: string; body: URLSearchParams; contentType: string | null }> = [];
      let catalogAttempts = 0;
      let tokenSeq = 0;

      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        const parsedUrl = new URL(url);
        const headers = new Headers(init.headers);

        if (parsedUrl.pathname === "/oauth/token") {
          tokenSeq += 1;
          oauthCalls.push({
            url,
            body: new URLSearchParams(String(init.body ?? "")),
            contentType: headers.get("Content-Type"),
          });
          return Response.json({
            access_token: `tp-token-${tokenSeq}`,
            token_type: "Bearer",
            expires_in: 86400,
          });
        }

        if (parsedUrl.pathname === "/11/air/catalog/search/catalogproductofferings") {
          catalogAttempts += 1;
          // Force a 401 on the 3rd catalog call to exercise automatic refresh
          if (catalogAttempts === 3 && headers.get("Authorization") === "Bearer tp-token-1") {
            return Response.json({ error: "token_expired" }, { status: 401 });
          }
          return Response.json(makeOneWayCatalogPayload());
        }

        throw new Error(`Unexpected request: ${url}`);
      });

      const testConfig = makeConfig({ travelportMode: "test" });
      const searchInput = {
        origin: "JFK",
        destination: "LAX",
        departureDate: "2027-02-10",
        adults: 1,
        childAges: [],
        cabinClass: "economy" as const,
      };

      // 1st search fetches OAuth token from pre-prod
      await searchTravelportFlights(testConfig, searchInput);
      expect(oauthCalls).toHaveLength(1);
      expect(oauthCalls[0].url).toBe("https://auth.pp.travelport.net/oauth/token");
      expect(oauthCalls[0].contentType).toBe("application/x-www-form-urlencoded");
      expect(Object.fromEntries(oauthCalls[0].body.entries())).toEqual({
        grant_type: "password",
        username: "TP77215479",
        password: "tp-test-password",
        client_id: "tp-test-client-id",
        client_secret: "tp-test-client-secret",
        scope: "openid",
      });

      // 2nd search reuses cached token (no second OAuth call)
      await searchTravelportFlights(testConfig, searchInput);
      expect(oauthCalls).toHaveLength(1);

      // 3rd search receives 401 -> clears cached token -> fetches fresh token -> retries successfully
      const refreshedResult = await searchTravelportFlights(testConfig, searchInput);
      expect(refreshedResult.offers).toHaveLength(1);
      expect(oauthCalls).toHaveLength(2);
      expect(catalogAttempts).toBe(4);

      // Live mode uses production OAuth endpoint & separate cache entry
      const liveConfig = makeConfig({ travelportMode: "live" });
      const liveResult = await searchTravelportFlights(liveConfig, searchInput);
      expect(liveResult.offers).toHaveLength(1);
      expect(oauthCalls).toHaveLength(3);
      expect(oauthCalls[2].url).toBe("https://auth.travelport.net/oauth/token");
      expect(oauthCalls[2].body.get("username")).toBe("TP99887766");
    });

    it("sends mandatory v11 headers and gives XAUTH_TRAVELPORT_ACCESSGROUP precedence over TVP-PCC-Core", async () => {
      const capturedHeaders: Headers[] = [];

      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        if (url.endsWith("/oauth/token")) {
          return Response.json({ access_token: "hdr-token", expires_in: 86400 });
        }
        capturedHeaders.push(new Headers(init.headers));
        return Response.json(makeOneWayCatalogPayload());
      });

      const searchInput = {
        origin: "JFK",
        destination: "LAX",
        departureDate: "2027-02-10",
        adults: 1,
        childAges: [],
        cabinClass: "economy" as const,
      };

      // Case 1: PCC only -> sends TVP-PCC-Core, no XAUTH_TRAVELPORT_ACCESSGROUP
      await searchTravelportFlights(
        makeConfig({ travelportTestPcc: "7K99_1G", travelportTestAccessGroup: "" }),
        searchInput,
      );
      expect(capturedHeaders).toHaveLength(1);
      const h1 = capturedHeaders[0];
      expect(h1.get("Authorization")).toBe("Bearer hdr-token");
      expect(h1.get("Accept-Encoding")).toBe("gzip, deflate");
      expect(h1.get("Accept")).toBe("application/json");
      expect(h1.get("Cache-Control")).toBe("no-cache");
      expect(h1.get("Accept-Version")).toBe("11");
      expect(h1.get("Content-Version")).toBe("11");
      expect(h1.get("Content-Type")).toBe("application/json");
      expect(h1.get("TVP-PCC-Core")).toBe("7K99_1G");
      expect(h1.get("XAUTH_TRAVELPORT_ACCESSGROUP")).toBeNull();
      const traceId = h1.get("TraceId") ?? "";
      expect(traceId.length).toBeGreaterThanOrEqual(16);
      expect(traceId.length).toBeLessThanOrEqual(36);

      // Case 2: Both AccessGroup and PCC set -> XAUTH_TRAVELPORT_ACCESSGROUP takes precedence
      await searchTravelportFlights(
        makeConfig({
          travelportTestPcc: "7K99_1G",
          travelportTestAccessGroup: "ag-uuid-1234-5678",
        }),
        searchInput,
      );
      expect(capturedHeaders).toHaveLength(2);
      const h2 = capturedHeaders[1];
      expect(h2.get("XAUTH_TRAVELPORT_ACCESSGROUP")).toBe("ag-uuid-1234-5678");
      expect(h2.get("TVP-PCC-Core")).toBeNull();
    });
  });

  describe("CatalogProductOfferingsResponse parsing & signed tp_ tokens", () => {
    it("parses one-way JFK -> LAX with BestCombinablePrice, ReferenceLists, baggage, penalties, markup, and signed tp_ token", async () => {
      let sentBody: any;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        if (url.endsWith("/oauth/token")) {
          return Response.json({ access_token: "oneway-token", expires_in: 86400 });
        }
        sentBody = JSON.parse(String(init.body));
        return Response.json(makeOneWayCatalogPayload());
      });

      const cfg = makeConfig({
        travelportMarkupPercent: 10,
        serviceFeeNgn: 500,
        rates: { NGN: 1, USD: 1500 },
      });

      const { offers } = await searchTravelportFlights(cfg, {
        origin: "JFK",
        destination: "LAX",
        departureDate: "2027-02-10",
        adults: 1,
        childAges: [7],
        cabinClass: "business",
      });

      // Verify request structure and offersPerPage >= 1
      const reqAir = sentBody.CatalogProductOfferingsQueryRequest.CatalogProductOfferingsRequest;
      expect(reqAir["@type"]).toBe("CatalogProductOfferingsRequestAir");
      expect(reqAir.offersPerPage).toBeGreaterThanOrEqual(1);
      expect(reqAir.contentSourceList).toEqual(["GDS", "NDC"]);
      expect(reqAir.PassengerCriteria).toEqual([
        { "@type": "PassengerCriteria", number: 1, passengerTypeCode: "ADT" },
        { "@type": "PassengerCriteria", number: 1, passengerTypeCode: "CNN", age: 7 },
      ]);
      expect(reqAir.SearchCriteriaFlight).toEqual([
        {
          "@type": "SearchCriteriaFlight",
          departureDate: "2027-02-10",
          From: { value: "JFK" },
          To: { value: "LAX" },
        },
      ]);
      expect(reqAir.SearchModifiersAir.CabinPreference[0].cabins).toEqual(["Business"]);

      // Verify parsed normalized offer
      expect(offers).toHaveLength(1);
      const offer = offers[0];
      expect(offer.id.startsWith(TRAVELPORT_FLIGHT_PREFIX)).toBe(true);
      expect(offer.id.slice(TRAVELPORT_FLIGHT_PREFIX.length).split(".")).toHaveLength(2);
      expect(offer.supplier).toBe("travelport");
      expect(offer.mode).toBe("test");
      expect(offer.owner).toEqual({ name: "American Airlines", iata_code: "AA" });
      expect(offer.total_amount).toBe("420.50");
      expect(offer.total_currency).toBe("USD");
      expect(offer.cabin_class).toBe("business");
      expect(offer.passengers).toEqual([
        { type: "adult", id: "pas_1" },
        { type: "child", age: 7, id: "pas_2" },
      ]);
      expect(offer.slices).toHaveLength(1);
      expect(offer.slices[0]).toMatchObject({
        origin: { iata_code: "JFK", name: "John F. Kennedy International Airport" },
        destination: { iata_code: "LAX", name: "Los Angeles International Airport" },
        duration: "PT6H15M",
      });
      expect(offer.slices[0].segments[0]).toMatchObject({
        departing_at: "2027-02-10T08:30:00",
        arriving_at: "2027-02-10T11:45:00",
        marketing_carrier: { iata_code: "AA", name: "American Airlines" },
        marketing_carrier_flight_number: "117",
        aircraft: { iata_code: "77W" },
        technical_stop_count: 0,
      });
      expect(offer.fare_terms).toMatchObject({
        refundable: false,
        changeable: true,
        has_change_fee: true,
        change_fee: { amount: 75, currency: "USD" },
        notes: ["Fare brand: Main Cabin"],
      });
      expect(offer.baggage_allowances).toMatchObject({
        has_carry_on: true,
        has_checked_bag: true,
      });
      expect(offer.baggage_allowances.included).toEqual([
        { bagType: "cabin", passengerType: "ADT", pieces: 1, weightKg: 10, description: "Carry-on bag" },
        { bagType: "checked", passengerType: "ADT", pieces: 1, weightKg: 23 },
      ]);
      // 420.50 * 1500 = 630,750 NGN = 63,075,000 kobo; +10% markup = 6,307,500; +500 NGN fee = 50,000 -> 69,432,500 kobo
      expect(offer.pricing.supplierKobo).toBe(63_075_000);
      expect(offer.pricing.markupKobo).toBe(6_307_500);
      expect(offer.pricing.feeKobo).toBe(50_000);
      expect(offer.pricing.totalKobo).toBe(69_432_500);
    });

    it("matches CombinabilityCode across round-trip and multi-city legs and excludes non-combinable pairings", async () => {
      const roundTripPayload = {
        CatalogProductOfferingsResponse: {
          CatalogProductOfferings: {
            Identifier: { value: "cpo-rt-1" },
            CatalogProductOffering: [
              {
                id: "out-1",
                sequence: 1,
                ProductBrandOptions: [
                  {
                    ProductBrandOffering: [
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 600 },
                        CombinabilityCode: ["C1"],
                        Product: [{ productRef: "p-out-1" }],
                      },
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 550 },
                        CombinabilityCode: ["UNMATCHED"],
                        Product: [{ productRef: "p-out-1" }],
                      },
                    ],
                  },
                ],
              },
              {
                id: "ret-1",
                sequence: 2,
                ProductBrandOptions: [
                  {
                    ProductBrandOffering: [
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 620 },
                        CombinabilityCode: ["C1"],
                        Product: [{ productRef: "p-ret-1" }],
                      },
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 400 },
                        CombinabilityCode: ["OTHER"],
                        Product: [{ productRef: "p-ret-1" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          ReferenceList: [
            {
              "@type": "ReferenceListFlight",
              Flight: [
                {
                  id: "f-out",
                  carrier: "BA",
                  number: "178",
                  Departure: { location: "JFK", date: "2027-03-01", time: "20:00:00" },
                  Arrival: { location: "LHR", date: "2027-03-02", time: "08:00:00" },
                },
                {
                  id: "f-ret",
                  carrier: "BA",
                  number: "177",
                  Departure: { location: "LHR", date: "2027-03-10", time: "13:00:00" },
                  Arrival: { location: "JFK", date: "2027-03-10", time: "16:30:00" },
                },
              ],
            },
            {
              "@type": "ReferenceListProduct",
              Product: [
                { id: "p-out-1", FlightSegment: [{ Flight: { FlightRef: "f-out" } }] },
                { id: "p-ret-1", FlightSegment: [{ Flight: { FlightRef: "f-ret" } }] },
              ],
            },
          ],
        },
      };

      const multiCityPayload = {
        CatalogProductOfferingsResponse: {
          CatalogProductOfferings: {
            Identifier: { value: "cpo-mc-1" },
            CatalogProductOffering: [
              {
                id: "leg-1",
                sequence: 1,
                ProductBrandOptions: [
                  {
                    ProductBrandOffering: [
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 900 },
                        CombinabilityCode: ["MC_A"],
                        Product: [{ productRef: "p1" }],
                      },
                    ],
                  },
                ],
              },
              {
                id: "leg-2",
                sequence: 2,
                ProductBrandOptions: [
                  {
                    ProductBrandOffering: [
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 900 },
                        CombinabilityCode: ["MC_A"],
                        Product: [{ productRef: "p2" }],
                      },
                    ],
                  },
                ],
              },
              {
                id: "leg-3",
                sequence: 3,
                ProductBrandOptions: [
                  {
                    ProductBrandOffering: [
                      {
                        BestCombinablePrice: { CurrencyCode: { value: "USD", decimalPlace: 2 }, TotalPrice: 925 },
                        CombinabilityCode: ["MC_A"],
                        Product: [{ productRef: "p3" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          ReferenceList: [
            {
              "@type": "ReferenceListFlight",
              Flight: [
                {
                  id: "f1",
                  carrier: "EK",
                  number: "784",
                  Departure: { location: "LOS", date: "2027-04-01", time: "18:00:00" },
                  Arrival: { location: "DXB", date: "2027-04-02", time: "05:00:00" },
                },
                {
                  id: "f2",
                  carrier: "EK",
                  number: "803",
                  Departure: { location: "DXB", date: "2027-04-05", time: "10:00:00" },
                  Arrival: { location: "JED", date: "2027-04-05", time: "12:00:00" },
                },
                {
                  id: "f3",
                  carrier: "EK",
                  number: "783",
                  Departure: { location: "JED", date: "2027-04-12", time: "14:00:00" },
                  Arrival: { location: "LOS", date: "2027-04-12", time: "22:00:00" },
                },
              ],
            },
            {
              "@type": "ReferenceListProduct",
              Product: [
                { id: "p1", FlightSegment: [{ Flight: { FlightRef: "f1" } }] },
                { id: "p2", FlightSegment: [{ Flight: { FlightRef: "f2" } }] },
                { id: "p3", FlightSegment: [{ Flight: { FlightRef: "f3" } }] },
              ],
            },
          ],
        },
      };

      let callNum = 0;
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/oauth/token")) {
          return Response.json({ access_token: "combo-token", expires_in: 86400 });
        }
        callNum += 1;
        return Response.json(callNum === 1 ? roundTripPayload : multiCityPayload);
      });

      const cfg = makeConfig();

      // Round-trip: only C1 + C1 pairs (picks highest leg BestCombinablePrice = 620.00)
      const rt = await searchTravelportFlights(cfg, {
        origin: "JFK",
        destination: "LHR",
        departureDate: "2027-03-01",
        returnDate: "2027-03-10",
        adults: 1,
        childAges: [],
        cabinClass: "economy",
      });
      expect(rt.offers).toHaveLength(1);
      expect(rt.offers[0].total_amount).toBe("620.00");
      expect(rt.offers[0].slices).toHaveLength(2);
      expect(rt.offers[0].slices[0].origin.iata_code).toBe("JFK");
      expect(rt.offers[0].slices[1].origin.iata_code).toBe("LHR");

      // Multi-city routed via searchFlights (verifying flightSuppliers registration + supportsMultiCity)
      const mc = await searchFlights(cfg, {
        origin: "LOS",
        destination: "DXB",
        departureDate: "2027-04-01",
        legs: [
          { origin: "LOS", destination: "DXB", departureDate: "2027-04-01" },
          { origin: "DXB", destination: "JED", departureDate: "2027-04-05" },
          { origin: "JED", destination: "LOS", departureDate: "2027-04-12" },
        ],
        adults: 1,
        childAges: [],
        cabinClass: "economy",
      });
      expect(mc.offers).toHaveLength(1);
      expect(mc.offers[0].trip_type).toBe("multi_city");
      expect(mc.offers[0].total_amount).toBe("925.00");
      expect(mc.offers[0].slices).toHaveLength(3);
    });
  });

  describe("AirPrice verification and expired/tampered token rejection", () => {
    it("verifies via buildfromcatalogproductofferings, strips _travelport in verifyTravelportOffer, retains it in prepareTravelportCheckout, and rejects tampered/expired tokens", async () => {
      let airPriceBody: any;
      let airPriceHeaders: Headers | null = null;

      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/oauth/token") {
          return Response.json({ access_token: "price-token", expires_in: 86400 });
        }
        if (parsed.pathname === "/11/air/catalog/search/catalogproductofferings") {
          return Response.json(makeOneWayCatalogPayload());
        }
        if (parsed.pathname === "/11/air/price/offers/buildfromcatalogproductofferings") {
          airPriceBody = JSON.parse(String(init.body));
          airPriceHeaders = new Headers(init.headers);
          return Response.json(makeAirPricePayload({ totalPrice: 435.0, offerId: "airprice-77" }));
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const cfg = makeConfig();
      const { offers } = await searchTravelportFlights(cfg, {
        origin: "JFK",
        destination: "LAX",
        departureDate: "2027-02-10",
        adults: 1,
        childAges: [],
        cabinClass: "economy",
      });
      const token = offers[0].id;

      // Tampered token -> 400
      await expect(verifyTravelportOffer(cfg, `${token}tampered`)).rejects.toMatchObject({
        status: 400,
      });
      await expect(verifyTravelportOffer(cfg, "off_wrong_prefix")).rejects.toMatchObject({
        status: 400,
      });

      // Valid signature but expired payload -> 409 flight_offer_unavailable
      const expiredPayload = Buffer.from(
        JSON.stringify({
          mode: "test",
          catalogProductOfferingsId: "cpo-expired",
          selections: [{ offeringId: "o1", productIds: ["p1"] }],
          contentSource: "GDS",
          adults: 1,
          childAges: [],
          cabinClass: "economy",
          expiresAt: Date.now() - 5_000,
        }),
      ).toString("base64url");
      const expiredSig = createHmac("sha256", Buffer.from(TEST_ENCRYPTION_KEY, "hex"))
        .update("ota-travelport-flight:v1:" + expiredPayload)
        .digest("base64url");
      const expiredToken = `${TRAVELPORT_FLIGHT_PREFIX}${expiredPayload}.${expiredSig}`;

      await expect(verifyTravelportOffer(cfg, expiredToken)).rejects.toMatchObject({
        status: 409,
        code: "flight_offer_unavailable",
      });

      // Mode mismatch (test token verified under live config) -> 409
      await expect(
        verifyTravelportOffer(makeConfig({ travelportMode: "live" }), token),
      ).rejects.toMatchObject({
        status: 409,
        code: "flight_offer_unavailable",
      });

      // Valid AirPrice verification
      const verified = await verifyTravelportOffer(cfg, token);
      expect(airPriceHeaders?.get("Accept-Version")).toBe("11");
      expect(airPriceHeaders?.get("Content-Version")).toBe("11");
      expect(
        airPriceBody.OfferQueryBuildFromCatalogProductOfferings
          .BuildFromCatalogProductOfferingsRequest,
      ).toMatchObject({
        "@type": "BuildFromCatalogProductOfferingsRequestAir",
        validateInventoryInd: true,
        CatalogProductOfferingsIdentifier: {
          Identifier: { value: "cpo-oneway-123" },
        },
        CatalogProductOfferingSelection: [
          {
            CatalogProductOfferingIdentifier: { Identifier: { value: "o1" } },
            ProductIdentifier: [{ Identifier: { value: "p1" } }],
          },
        ],
      });
      expect(verified.sourceOfferId).toBe("airprice-77");
      expect(verified.offer.total_amount).toBe("435.00");
      expect("_travelport" in verified.offer).toBe(false);

      // prepareTravelportCheckout retains internal _travelport metadata for DB storage
      const prepared = await prepareTravelportCheckout(cfg, token);
      expect(prepared.offer._travelport).toMatchObject({
        catalogProductOfferingsId: "cpo-oneway-123",
        selections: [{ offeringId: "o1", productIds: ["p1"] }],
        contentSource: "GDS",
        mode: "test",
        airPriceOfferId: "airprice-77",
      });
      // publicTravelportOffer strips _travelport cleanly
      const sanitized = publicTravelportOffer(prepared.offer);
      expect("_travelport" in sanitized).toBe(false);
      expect(sanitized.id).toBe(token);
      expect(sanitized.total_amount).toBe("435.00");

      // prepareTravelportCheckout rejected when travelportSalesEnabled is false
      await expect(
        prepareTravelportCheckout(makeConfig({ travelportSalesEnabled: false }), token),
      ).rejects.toMatchObject({ status: 503 });
    });

    it("maps AirPrice 404/410 and error payloads to 409 flight_offer_unavailable", async () => {
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/oauth/token")) {
          return Response.json({ access_token: "err-token", expires_in: 86400 });
        }
        if (url.endsWith("/catalogproductofferings")) {
          return Response.json(makeOneWayCatalogPayload());
        }
        return Response.json({ error: "Offer expired" }, { status: 410 });
      });

      const cfg = makeConfig();
      const { offers } = await searchTravelportFlights(cfg, {
        origin: "JFK",
        destination: "LAX",
        departureDate: "2027-02-10",
        adults: 1,
        childAges: [],
        cabinClass: "economy",
      });

      await expect(verifyTravelportOffer(cfg, offers[0].id)).rejects.toMatchObject({
        status: 409,
        code: "flight_offer_unavailable",
      });
    });
  });

  describe("Booking Workbench lifecycle, lookup, cancel, places, and connection check", () => {
    it("checks ticket issuance after workbench commit, lookup and held GDS cancellation", async () => {
      const steps: Array<{ method: string; path: string; headers: Headers; body: any }> = [];
      let tickets = ["0012345678901", "0012345678902"];
      let cancelledLocator = "AB9X2K";
      let supplierError = false;
      let lookupCancelled = false;
      let addOfferPrice = 420.5;

      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/oauth/token") {
          return Response.json({ access_token: "wb-token", expires_in: 86400 });
        }

        const headers = new Headers(init.headers);
        const body = init.body ? JSON.parse(String(init.body)) : undefined;

        steps.push({ method: init.method ?? "GET", path: parsed.pathname, headers, body });

        if (parsed.pathname === "/11/air/book/session/reservationworkbench") {
          return Response.json({
            ReservationResponse: {
              Reservation: { Identifier: { value: "wb-session-001" } },
            },
          });
        }
        if (
          parsed.pathname ===
          "/11/air/book/airoffer/reservationworkbench/wb-session-001/offers/buildfromcatalogproductofferings"
        ) {
          return Response.json({
            OfferListResponse: {
              OfferID: [
                {
                  Identifier: { value: "wb-offer-002" },
                  Price: {
                    CurrencyCode: { value: "USD", decimalPlace: 2 },
                    TotalPrice: addOfferPrice,
                  },
                },
              ],
            },
          });
        }
        if (
          parsed.pathname ===
          "/11/air/book/traveler/reservationworkbench/wb-session-001/travelers/list"
        ) {
          return Response.json({ TravelerListResponse: { TravelerID: [{ id: "t1" }] } });
        }
        if (parsed.pathname === "/11/air/book/reservation/reservations/wb-session-001") {
          return Response.json({
            ReservationResponse: {
              Reservation: {
                Offer: [
                  {
                    Price: {
                      CurrencyCode: { value: "USD", decimalPlace: 2 },
                      TotalPrice: 420.5,
                    },
                  },
                ],
                Receipt: [
                  {
                    "@type": "ReceiptConfirmation",
                    ConfirmationHold: { Locator: { value: "ab9x2k" } },
                    Document: [
                      ...tickets.map(Number => ({ Number })),
                      { Number: "0012345678903", type: "EMD" },
                      { Number: "0012345678904", status: "Voided" },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (parsed.pathname === "/11/air/book/reservation/reservations/AB9X2K") {
          return Response.json({
            ReservationResponse: {
              Reservation: {
                Offer: [
                  {
                    Price: {
                      CurrencyCode: { value: "USD", decimalPlace: 2 },
                      TotalPrice: 420.5,
                    },
                  },
                ],
                Receipt: [
                  {
                    "@type": lookupCancelled ? "ReceiptCancellation" : "ReceiptConfirmation",
                    ConfirmationHold: { Locator: { value: "AB9X2K" } },
                    Document: [
                      ...tickets.map(Number => ({ Number })),
                      { Number: "0012345678903", type: "EMD" },
                      { Number: "0012345678904", status: "Voided" },
                    ],
                  },
                ],
              },
            },
          });
        }
        if (parsed.pathname === "/11/air/receipt/reservations/AB9X2K/receipts") {
          return Response.json({
            ReceiptListResponse: {
              ...(supplierError ? { Result: { Error: { StatusCode: 500 } } } : {}),
              ReceiptID: [{ "@type": "ReceiptCancellation", id: "rcpt-cancel-1",
                Cancellation: { Locator: { value: cancelledLocator } } }],
            },
          });
        }
        throw new Error(`Unexpected request: ${parsed.pathname}`);
      });

      const cfg = makeConfig();
      const bookingRow: TravelportBookingRow = {
        id: "booking-tp-1",
        mode: "test",
        reference: "OTA-TP-001",
        providerOfferId: "airprice-77",
        providerBookingId: null,
        supplierAmount: "420.50",
        supplierCurrency: "USD",
        offer: {
          passengers: [
            { id: "pas_1", type: "adult" },
            { id: "pas_2", type: "child", age: 8 },
          ],
          _travelport: {
            catalogProductOfferingsId: "cpo-oneway-123",
            selections: [{ offeringId: "o1", productIds: ["p1"] }],
            contentSource: "GDS",
            mode: "test",
          },
        },
        contact: {
          email: "lead@raudah.test",
          phone: "+2348012345678",
          phoneCountryCode: "234",
        },
        travellers: [
          {
            id: "pas_1",
            title: "mr",
            given_name: "Ahmad",
            family_name: "Musa",
            born_on: "1988-05-12",
            gender: "m",
            nationality: "NG",
            identity_documents: [
              {
                unique_identifier: "A12345678",
                expires_on: "2030-05-12",
                issuing_country_code: "NG",
              },
            ],
          },
          {
            id: "pas_2",
            title: "miss",
            given_name: "Amina",
            family_name: "Musa",
            born_on: "2019-03-04",
            gender: "f",
            nationality: "NG",
          },
        ],
      };

      // Guard: fare increase at workbench add-offer aborts before travelers/commit with 409
      addOfferPrice = 499.0;
      await expect(bookTravelportFlight(cfg, bookingRow)).rejects.toMatchObject({
        status: 409,
      });
      expect(steps.map((s) => s.path)).toEqual([
        "/11/air/book/session/reservationworkbench",
        "/11/air/book/airoffer/reservationworkbench/wb-session-001/offers/buildfromcatalogproductofferings",
      ]);

      // Full happy-path booking workbench flow
      steps.length = 0;
      addOfferPrice = 420.5;
      const booked = await bookTravelportFlight(cfg, bookingRow);
      expect(booked).toEqual({
        id: "AB9X2K",
        booking_reference: "AB9X2K",
        status: "confirmed",
        total_amount: "420.50",
        total_currency: "USD",
        workbench_id: "wb-session-001",
        offer_id: "wb-offer-002",
        documents: tickets.map(unique_identifier => ({ type: "electronic_ticket", unique_identifier })),
      });
      expect(steps).toHaveLength(4);
      // Workbench requests send Content-Version: 11 and omit Accept-Version
      for (const s of steps) {
        expect(s.headers.get("Content-Version")).toBe("11");
        expect(s.headers.get("Accept-Version")).toBeNull();
      }
      // Verify traveler mapping (ADT + CNN, passport TravelDocument, phone split)
      const travelersPayload = steps[2].body.TravelerListRequest.Traveler;
      expect(travelersPayload).toHaveLength(2);
      expect(travelersPayload[0]).toMatchObject({
        "@type": "Traveler",
        passengerTypeCode: "ADT",
        gender: "Male",
        PersonName: { Prefix: "MR", Given: "Ahmad", Surname: "Musa" },
        Telephone: [{ countryAccessCode: "234", phoneNumber: "8012345678", role: "Mobile" }],
        Email: [{ value: "lead@raudah.test" }],
        TravelDocument: [
          {
            docNumber: "A12345678",
            docType: "Passport",
            expireDate: "2030-05-12",
            issueCountry: "NG",
            birthCountry: "NG",
          },
        ],
      });
      expect(travelersPayload[1]).toMatchObject({
        passengerTypeCode: "CNN",
        gender: "Female",
        PersonName: { Prefix: "MISS", Given: "Amina", Surname: "Musa" },
      });
      // Verify commit payload
      expect(steps[3].body.ReservationQueryCommitReservation).toMatchObject({
        errorWhenOfferPriceChangesInd: true,
        ReceivedFrom: "RAUDAH_OTA",
        ReservationComment: [
          { Comment: [{ name: "RAUDAH_BOOKING", value: "booking-tp-1" }] },
        ],
      });

      // Lookup confirmed reservation (GET without Content-Type)
      steps.length = 0;
      const confirmedLookup = await lookupTravelportFlight(cfg, {
        mode: "test",
        providerBookingId: "AB9X2K",
        supplierAmount: "420.50",
        supplierCurrency: "USD",
      });
      expect(confirmedLookup).toMatchObject({
        id: "AB9X2K",
        booking_reference: "AB9X2K",
        status: "confirmed",
        documents: tickets.map(unique_identifier => ({ type: "electronic_ticket", unique_identifier })),
      });
      expect(steps[0].headers.get("Content-Type")).toBeNull();

      // Lookup returns null when providerBookingId is absent
      expect(
        await lookupTravelportFlight(cfg, {
          mode: "test",
          providerBookingId: null,
          supplierAmount: "420.50",
          supplierCurrency: "USD",
        }),
      ).toBeNull();

      // A locator alone, duplicated ticket or unrelated document cannot confirm two people.
      tickets = ["0012345678901", "0012345678901", "not-a-ticket"];
      const held = await bookTravelportFlight(cfg, bookingRow);
      expect(held).toMatchObject({ status: "requires_review", awaitingTickets: true });
      expect(held.documents).toHaveLength(1);
      tickets = [];
      const target = { ...bookingRow, providerBookingId: "AB9X2K" };
      expect(await lookupTravelportFlight(cfg, target)).toMatchObject({
        status: "requires_review", awaitingTickets: true,
      });
      await expect(lookupTravelportFlight(cfg, target, { requireMatch: true }))
        .rejects.toMatchObject({ status: 409 });
      steps.length = 0;
      const gds = { mode: "test", providerBookingId: "AB9X2K", offer: { _travelport: { contentSource: "GDS" } } };
      await expect(cancelTravelportFlight(cfg, { ...gds, providerResult: booked }))
        .rejects.toMatchObject({ status: 409 });
      await expect(cancelTravelportFlight(cfg, { ...gds, offer: { _travelport: { contentSource: "NDC" } } }))
        .rejects.toMatchObject({ status: 409 });
      expect(steps).toHaveLength(0);
      cancelledLocator = "OTHER";
      await expect(cancelTravelportFlight(cfg, gds)).rejects.toMatchObject({ status: 502 });
      cancelledLocator = "AB9X2K";
      supplierError = true;
      await expect(cancelTravelportFlight(cfg, gds)).rejects.toMatchObject({ status: 502 });
      supplierError = false;
      expect(await cancelTravelportFlight(cfg, gds)).toMatchObject({
        id: "AB9X2K", status: "cancelled", receipt_id: "rcpt-cancel-1",
      });
      expect(steps[2].body).toBeUndefined();
      expect(steps[2].headers.get("Content-Type")).toBeNull();

      // Lookup after cancellation detects cancelled status
      lookupCancelled = true;
      const cancelledLookup = await lookupTravelportFlight(cfg, {
        mode: "test",
        providerBookingId: "AB9X2K",
        supplierAmount: "420.50",
        supplierCurrency: "USD",
      });
      expect(cancelledLookup?.status).toBe("cancelled");

      // Cancel without locator -> 400
      await expect(
        cancelTravelportFlight(cfg, { mode: "test", providerBookingId: null, offer: {} }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it("supports built-in airport directory search and checkTravelportConnection", async () => {
      let sentOffersPerPage = 0;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
        if (url.endsWith("/oauth/token")) {
          return Response.json({ access_token: "chk-token", expires_in: 86400 });
        }
        const body = JSON.parse(String(init.body));
        sentOffersPerPage =
          body.CatalogProductOfferingsQueryRequest.CatalogProductOfferingsRequest.offersPerPage;
        return Response.json(makeOneWayCatalogPayload());
      });

      const cfg = makeConfig();
      const places = await travelportFlightPlaces(cfg, "Jeddah");
      expect(places[0]).toMatchObject({ iata_code: "JED", city_name: "Jeddah" });

      const check = await checkTravelportConnection(cfg, "test");
      expect(check).toEqual({ ok: true, mode: "test", offersFound: 1 });
      expect(sentOffersPerPage).toBe(5);
    });
  });

  describe("Config validation, Paystack key resolution, and encryption round-trip", () => {
    it("validates PCC format, enforces credentials + encryption readiness, and resolves Travelport Paystack keys", async () => {
      const valid = makeConfig();
      expect(travelportCredentialsForMode(valid, "test")).toEqual({
        clientId: "tp-test-client-id",
        clientSecret: "tp-test-client-secret",
        username: "TP77215479",
        password: "tp-test-password",
        pcc: "7K99_1G",
        accessGroup: "",
      });
      expect(travelportFlightSearchReady(valid)).toBe(true);
      expect(travelportFlightCheckoutReady(valid)).toBe(true);

      // Invalid PCC rejected
      expect(
        travelportCredentialsForMode(makeConfig({ travelportTestPcc: "INVALID-PCC" }), "test"),
      ).toBeNull();
      // AccessGroup alone without PCC is valid
      expect(
        travelportCredentialsForMode(
          makeConfig({ travelportTestPcc: "", travelportTestAccessGroup: "ag-uuid-only" }),
          "test",
        ),
      ).toMatchObject({ accessGroup: "ag-uuid-only", pcc: "" });
      // Missing both PCC and AccessGroup -> null
      expect(
        travelportCredentialsForMode(
          makeConfig({ travelportTestPcc: "", travelportTestAccessGroup: "" }),
          "test",
        ),
      ).toBeNull();

      // Missing encryption key disables search/checkout readiness
      vi.stubEnv("SETTINGS_ENCRYPTION_KEY", "not-hex");
      expect(travelportFlightSearchReady(valid)).toBe(false);
      expect(travelportFlightCheckoutReady(valid)).toBe(false);
      vi.stubEnv("SETTINGS_ENCRYPTION_KEY", TEST_ENCRYPTION_KEY);

      // Travelport dedicated Paystack key takes precedence over platform key
      vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_platform");
      expect(await paystackKey("test", "travelport")).toBe("sk_test_platform");
      vi.stubEnv("TRAVELPORT_PAYSTACK_TEST_SECRET_KEY", "sk_test_travelport_dedicated");
      expect(await paystackKey("test", "travelport")).toBe("sk_test_travelport_dedicated");
      vi.stubEnv("TRAVELPORT_PAYSTACK_LIVE_SECRET_KEY", "sk_live_travelport_dedicated");
      expect(await paystackKey("live", "travelport")).toBe("sk_live_travelport_dedicated");
    });

    it("encrypts Travelport secrets on saveOtaConfig, masks them in response/safeConfig, retains on blank update, and decrypts via getOtaConfig", async () => {
      vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_test_platform_key");

      // Invalid PCC fails validation
      await expect(
        saveOtaConfig(
          {
            primaryFlightsEnabled: false,
            bilalFlightsEnabled: false,
            travelportFlightsEnabled: true,
            travelportTestClientId: "cid-1",
            travelportTestClientSecret: "super-secret-1",
            travelportTestUsername: "TP12345",
            travelportTestPassword: "super-password-1",
            travelportTestPcc: "BAD_PCC_FORMAT",
          },
          "admin-1",
        ),
      ).rejects.toMatchObject({ status: 400 });

      // Valid save encrypts secrets in DB and returns masked safeConfig
      const saved = await saveOtaConfig(
        {
          flightsEnabled: true,
          primaryFlightsEnabled: false,
          bilalFlightsEnabled: false,
          travelportFlightsEnabled: true,
          travelportSalesEnabled: true,
          travelportMode: "test",
          travelportMarkupPercent: 12,
          travelportContentSources: ["GDS", "NDC"],
          travelportTestClientId: "cid-1",
          travelportTestClientSecret: "super-secret-1",
          travelportTestUsername: "TP12345",
          travelportTestPassword: "super-password-1",
          travelportTestPcc: "7K99_1G",
          supportEmail: "support@raudah.test",
        },
        "admin-1",
      );

      expect(saved).toMatchObject({
        travelportFlightsEnabled: true,
        travelportSalesEnabled: true,
        travelportTestClientId: "cid-1",
        travelportTestClientSecret: "",
        travelportTestClientSecretSet: true,
        travelportTestUsername: "TP12345",
        travelportTestPassword: "",
        travelportTestPasswordSet: true,
        travelportTestPcc: "7K99_1G",
      });
      expect(JSON.stringify(saved)).not.toContain("super-secret-1");
      expect(JSON.stringify(saved)).not.toContain("super-password-1");

      // Stored DB payload contains v1 AES-256-GCM ciphertext, not plaintext
      const rawStored = settingsStore.get("ota_config")?.value as Record<string, unknown>;
      expect(String(rawStored.travelportTestClientSecret)).toMatch(/^v1:[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/);
      expect(String(rawStored.travelportTestPassword)).toMatch(/^v1:[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/);
      expect(JSON.stringify(rawStored)).not.toContain("super-secret-1");
      expect(JSON.stringify(rawStored)).not.toContain("super-password-1");

      // getOtaConfig decrypts secrets back cleanly
      const decrypted = await getOtaConfig();
      expect(decrypted.travelportTestClientSecret).toBe("super-secret-1");
      expect(decrypted.travelportTestPassword).toBe("super-password-1");

      // safeConfig masks both test and live secrets
      expect(safeConfig(decrypted)).toMatchObject({
        travelportTestClientSecret: "",
        travelportTestClientSecretSet: true,
        travelportTestPassword: "",
        travelportTestPasswordSet: true,
        travelportLiveClientSecret: "",
        travelportLiveClientSecretSet: false,
        travelportLivePassword: "",
        travelportLivePasswordSet: false,
      });

      // Blank secret update retains previously encrypted secrets
      await saveOtaConfig(
        {
          travelportMarkupPercent: 15,
          travelportTestClientSecret: "",
          travelportTestPassword: "",
        },
        "admin-1",
      );
      const afterRetain = await getOtaConfig();
      expect(afterRetain.travelportMarkupPercent).toBe(15);
      expect(afterRetain.travelportTestClientSecret).toBe("super-secret-1");
      expect(afterRetain.travelportTestPassword).toBe("super-password-1");
    });
  });
});
