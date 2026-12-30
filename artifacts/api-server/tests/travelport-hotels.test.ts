import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  db: {},
  siteSettingsTable: {},
}));

import {
  configSchema,
  travelportHotelCheckoutReady,
  travelportHotelSearchReady,
} from "../src/services/ota/config";
import { clearTravelportTokenCache } from "../src/services/ota/travelport";
import {
  TRAVELPORT_HOTEL_QUOTE_PREFIX,
  TRAVELPORT_HOTEL_RATE_PREFIX,
  TRAVELPORT_HOTEL_SEARCH_PREFIX,
  bookTravelportHotel,
  lookupTravelportHotelBooking,
  cancelTravelportHotelBooking,
  createTravelportHotelQuote,
  getTravelportHotelRates,
  readTravelportHotelQuote,
  searchTravelportHotels,
  verifyTravelportHotelQuote,
} from "../src/services/ota/travelportHotels";

const TEST_ENC_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function buildConfig(overrides: Record<string, unknown> = {}) {
  return configSchema.parse({
    travelportMode: "test",
    travelportHotelsEnabled: true,
    travelportHotelSalesEnabled: true,
    travelportHotelMarkupPercent: 10,
    travelportTestClientId: "client-id",
    travelportTestClientSecret: "client-secret",
    travelportTestUsername: "TP77215479",
    travelportTestPassword: "secret-password",
    travelportTestPcc: "7K99_1G",
    ...overrides,
  });
}

describe("Travelport JSON Hotel API v11", () => {
  const originalKey = process.env.SETTINGS_ENCRYPTION_KEY;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.SETTINGS_ENCRYPTION_KEY = TEST_ENC_KEY;
    clearTravelportTokenCache();
  });

  afterEach(() => {
    process.env.SETTINGS_ENCRYPTION_KEY = originalKey;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("evaluates travelportHotelSearchReady and travelportHotelCheckoutReady independently from flights", () => {
    const cfg = buildConfig({
      travelportFlightsEnabled: false,
      travelportSalesEnabled: false,
      nuiteeHotelsEnabled: true,
      nuiteeFlightsEnabled: false,
    });
    expect(travelportHotelSearchReady(cfg)).toBe(true);
    expect(travelportHotelCheckoutReady(cfg)).toBe(true);

    const searchOnly = buildConfig({ travelportHotelSalesEnabled: false });
    expect(travelportHotelSearchReady(searchOnly)).toBe(true);
    expect(travelportHotelCheckoutReady(searchOnly)).toBe(false);

    const disabled = buildConfig({ travelportHotelsEnabled: false });
    expect(travelportHotelSearchReady(disabled)).toBe(false);
    expect(travelportHotelCheckoutReady(disabled)).toBe(false);
  });

  it("executes full hotel search -> rates -> rules quote -> verify -> book lifecycle", async () => {
    let hotelConfirmed = true;
    let cancellationConfirmed = false;
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes("/oauth/token")) {
        return new Response(
          JSON.stringify({ access_token: "jwt-hotel-token", expires_in: 86400 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (target.includes("/hotel/search/properties/search")) {
        return new Response(
          JSON.stringify({
            PropertiesResponse: {
              Properties: {
                PropertyInfo: [
                  {
                    availability: "Close",
                    Property: {
                      PropertyKey: { chainCode: "XX", propertyCode: "1" },
                      name: "Closed Hotel",
                    },
                  },
                  {
                    availability: "Open",
                    LowestAvailableRate: { value: 700, code: "SAR" },
                    Property: {
                      PropertyKey: { chainCode: "MD", propertyCode: "67913" },
                      name: "Le Meridien Makkah",
                      Rating: [{ value: 5, provider: "NTM" }],
                      Image: [
                        { value: "https://example.com/le-meridien.jpg" },
                      ],
                      Address: {
                        AddressLine: ["King Abdulaziz Road"],
                        City: "Makkah",
                        Country: { value: "SA" },
                      },
                    },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (target.includes("/hotel/availability/catalogofferingshospitality")) {
        return new Response(
          JSON.stringify({
            CatalogOfferingsHospitalityResponse: {
              CatalogOfferings: {
                CatalogOffering: [
                  {
                    Identifier: { value: "cat-offer-1:hash1", authority: "TVPT" },
                    ProductOptions: [
                      {
                        Product: [
                          {
                            bookingCode: "700PK17",
                            RoomType: {
                              Description: {
                                value: "Classic Guest Room, 1 Queen",
                              },
                            },
                          },
                        ],
                      },
                    ],
                    Price: {
                      CurrencyCode: { value: "SAR" },
                      Base: 2100,
                      TotalTaxes: 300,
                      TotalPrice: 2400,
                    },
                    TermsAndConditions: {
                      MealsIncluded: { breakfastInd: true },
                      Guarantee: [{ guaranteeType: "GuaranteeRequired" }],
                      Description: ["Flexible Bed and Breakfast"],
                    },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        target.includes("/hotel/rules/offershospitality/buildfromcatalogoffering")
      ) {
        return new Response(
          JSON.stringify({
            OfferHospitalityResponse: {
              Offer: {
                Price: {
                  CurrencyCode: { value: "SAR" },
                  Base: 2100,
                  TotalTaxes: 300,
                  TotalPrice: 2400,
                },
                TermsAndConditionsFull: [
                  {
                    Guarantee: [{ guaranteeType: "GuaranteeRequired" }],
                    CancelPenalty: [{ nonRefundableInd: false }],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (target.includes("/hotel/book/reservations/HTLPNR99")) {
        return Response.json({ ReservationResponse: { Reservation: {
          Identifier: { value: "HTLPNR99" },
          Receipt: cancellationConfirmed ? [{ "@type": "ReceiptCancellation" }] : [],
        } } });
      }
      if (target.includes("/hotel/book/reservations/build")) {
        return new Response(
          JSON.stringify({
            ReservationResponse: {
              Reservation: {
                Identifier: { value: "HTLPNR99" },
                Receipt: [
                  hotelConfirmed ? { Confirmation: { Locator: { value: "CONF-8899" } } } : {},
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const cfg = buildConfig();
    const results = await searchTravelportHotels(cfg, {
      latitude: 21.4225,
      longitude: 39.8262,
      checkIn: "2027-01-15",
      checkOut: "2027-01-18",
      rooms: 1,
      adults: 2,
      childAges: [],
      guestNationality: "NG",
    });

    expect(results).toHaveLength(1);
    expect(results[0].id.startsWith(TRAVELPORT_HOTEL_SEARCH_PREFIX)).toBe(true);
    expect(results[0].accommodation.name).toBe("Le Meridien Makkah");
    expect(results[0].cheapest_rate_total_amount).toBe("2100.00");
    expect(results[0].cheapest_rate_currency).toBe("SAR");

    const ratesRes = await getTravelportHotelRates(cfg, results[0].id);
    const rates = ratesRes.accommodation.rooms[0].rates;
    expect(rates).toHaveLength(1);
    expect(rates[0].id.startsWith(TRAVELPORT_HOTEL_RATE_PREFIX)).toBe(true);
    expect(rates[0].board_type).toBe("Breakfast Included");
    expect(rates[0].total_amount).toBe("2400.00");

    const quoted = await createTravelportHotelQuote(cfg, rates[0].id, "user_1");
    expect(quoted.quote.id.startsWith(TRAVELPORT_HOTEL_QUOTE_PREFIX)).toBe(true);
    expect(quoted.quote.total_amount).toBe("2400.00");

    const readBack = await readTravelportHotelQuote(
      cfg,
      quoted.quote.id,
      "user_1",
    );
    expect(readBack.quote.id).toBe(quoted.quote.id);

    await expect(
      readTravelportHotelQuote(cfg, quoted.quote.id, "other_user"),
    ).rejects.toThrow(/another session/i);

    const verified = await verifyTravelportHotelQuote(
      cfg,
      quoted.quote.id,
      "user_1",
    );
    expect(verified.providerOfferId).toBe("cat-offer-1:hash1");

    const book = () => bookTravelportHotel(
      cfg,
      {
        id: "bk_1",
        mode: "test",
        reference: "OTA-HTL-1",
        providerOfferId: verified.providerOfferId,
        providerBookingId: null,
        supplierAmount: verified.supplierAmount,
        supplierCurrency: verified.supplierCurrency,
        offer: verified.quote,
      },
      [{ given_name: "Amina", family_name: "Yusuf" }],
      { email: "amina@example.com", phone: "+2348030000000" },
    );
    const booked = await book();
    expect(booked).not.toHaveProperty("raw");
    expect(booked.status).toBe("confirmed");
    expect(booked.locator).toBe("HTLPNR99");
    expect(booked.booking_reference).toBe("CONF-8899");
    hotelConfirmed = false;
    expect(await book()).toMatchObject({ status: "requires_review" });
    const row = { mode: "test", providerBookingId: "HTLPNR99", reference: "OTA-HTL-1" };
    expect(await lookupTravelportHotelBooking(cfg, row)).toMatchObject({ status: "requires_review" });
    await expect(cancelTravelportHotelBooking(cfg, row)).rejects.toMatchObject({ status: 502 });
    cancellationConfirmed = true;
    expect(await cancelTravelportHotelBooking(cfg, row)).toMatchObject({ status: "cancelled" });
  });
});
