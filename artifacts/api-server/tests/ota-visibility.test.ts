// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const state = vi.hoisted(() => ({
  // Frontend routing / API mock state
  path: "/flights",
  search: "",
  navigate: vi.fn(),
  api: vi.fn(),
  signedIn: true,
  frontendRole: "user",
  // Backend auth / DB mock state
  authUserId: "clerk_super_admin",
  profileRole: "super_admin" as "user" | "staff" | "super_admin",
  storedRow: null as {
    id: string;
    key: string;
    value: Record<string, unknown>;
  } | null,
  bookings: [] as any[],
  auditEvents: [] as any[],
  travelportFlightCheck: vi.fn(async () => ({
    connected: true,
    mode: "test",
    offersFound: 2,
  })),
  travelportHotelCheck: vi.fn(async () => ({
    connected: true,
    mode: "test",
    propertiesFound: 3,
  })),
}));

vi.mock("@clerk/express", () => ({
  getAuth: (req: any) => ({
    userId:
      req.headers["x-test-user"] !== undefined
        ? String(req.headers["x-test-user"]) || null
        : state.authUserId,
  }),
  clerkClient: { users: { getUser: vi.fn() } },
}));

vi.mock("@workspace/db", async () => {
  const schema = await import("../../../lib/db/src/schema/index");

  const db = {
    query: {
      siteSettingsTable: {
        findFirst: vi.fn(async () => state.storedRow ?? undefined),
      },
      profilesTable: {
        findFirst: vi.fn(async () => ({
          id: "11111111-1111-4111-8111-111111111111",
          clerkUserId: state.authUserId,
          email: "admin@flyraudah.test",
          fullName: "Super Admin",
          phone: "+2348012345678",
          role: state.profileRole,
          accountStatus: "active",
        })),
      },
      otaBookingsTable: {
        findMany: vi.fn(async () => state.bookings),
        findFirst: vi.fn(async () => state.bookings[0] ?? undefined),
      },
    },
    insert: vi.fn((table: any) => ({
      values: (row: any) => {
        if (table === schema.otaEventsTable) {
          state.auditEvents.push(row);
          return Promise.resolve([]);
        }
        return {
          onConflictDoUpdate: (opts: any) => ({
            returning: async () => {
              const value = opts?.set?.value ?? row.value;
              const id = state.storedRow?.id ?? row.id;
              state.storedRow = { id, key: row.key, value };
              return [{ id }];
            },
          }),
          onConflictDoNothing: () => ({
            returning: async () => [row],
          }),
        };
      },
    })),
    execute: vi.fn(async () => ({
      rows: [{ confirmed: state.bookings.length, pending: 0, attention: 0 }],
    })),
  };

  return {
    ...schema,
    db,
  };
});

vi.mock("../src/services/ota/travelport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/ota/travelport")>()),
  checkTravelportConnection: (...args: any[]) =>
    state.travelportFlightCheck(...(args as [])),
}));

vi.mock("../src/services/ota/travelportHotels", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../src/services/ota/travelportHotels")
  >()),
  checkTravelportHotelsConnection: (...args: any[]) =>
    state.travelportHotelCheck(...(args as [])),
}));

vi.mock("wouter", () => ({
  useLocation: () => [state.path, state.navigate],
  useSearch: () => state.search,
  useRoute: (pattern: string) => [
    pattern === "/" ? state.path === "/" : false,
    {},
  ],
  Link: ({ children, href, ...props }: any) =>
    h("a", { href, ...props }, children),
}));

vi.mock("@clerk/react", () => ({
  useUser: () => ({
    isLoaded: true,
    isSignedIn: state.signedIn,
    user: state.signedIn
      ? {
          id: "customer-a",
          primaryEmailAddress: { emailAddress: "traveller@example.test" },
        }
      : null,
  }),
  SignInButton: ({ children }: any) => children,
  UserButton: () => h("div", { "data-testid": "clerk-user-button" }, "User"),
}));

vi.mock("@workspace/api-client-react", () => ({
  useGetProfile: () => ({ data: { id: "profile-a", role: state.frontendRole } }),
  getGetProfileQueryKey: () => ["profile"],
}));

vi.mock("@/components/layout/Footer", () => ({
  Footer: () => h("footer", {}, "Footer"),
}));

vi.mock("@/components/ota/ExchangeRates", () => ({
  default: () => h("div", {}, "Exchange rates"),
}));

vi.mock("@/components/ota/FlightResults", () => ({
  default: () => h("div", {}, "Available flight options"),
  SearchLoading: () => h("div", {}, "Searching"),
}));

vi.mock("@/lib/ota", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  ota: (...args: any[]) => state.api(...args),
}));

import {
  configSchema,
  saveOtaConfig,
  travelPublicStatusSchema,
  type OtaConfig,
} from "../src/services/ota/config";
import {
  flightSearchReady,
  multiCityFlightSearchReady,
} from "../src/services/ota/flightSuppliers";
import { featuredHotelAvailability } from "../src/services/ota/featuredHotels";
import otaRouter, { resetOtaBurstState } from "../src/routes/ota";

import TravelSearchForm from "../../raudah-travels/src/components/ota/TravelSearchForm";
import TravelSearchPage from "../../raudah-travels/src/components/ota/TravelSearchPage";
import FeaturedHotelDestinations from "../../raudah-travels/src/components/home/FeaturedHotelDestinations";
import AppSection from "../../raudah-travels/src/components/home/AppSection";
import { Navbar } from "../../raudah-travels/src/components/layout/Navbar";
import TravelVisibilityControl from "../../raudah-travels/src/components/ota/TravelVisibilityControl";
import { DEFAULT_COMING_SOON_MESSAGE } from "../../raudah-travels/src/lib/otaVisibility";

const ENCRYPTION_KEY = "a".repeat(64);

function apiRequest(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Accept: "application/json",
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: any = text;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            // Keep raw text when response is not JSON.
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function configuredSuppliersFixture(
  overrides: Partial<OtaConfig> = {},
): OtaConfig {
  return configSchema.parse({
    flightsEnabled: true,
    primaryFlightsEnabled: true,
    duffelToken: "duffel_test_fixture",
    duffelTestToken: "duffel_test_fixture",
    hotelsEnabled: true,
    salesEnabled: true,
    travelportMode: "live",
    travelportFlightsEnabled: true,
    travelportSalesEnabled: true,
    travelportHotelsEnabled: true,
    travelportHotelSalesEnabled: true,
    travelportLiveClientId: "tp-live-client-id",
    travelportLiveClientSecret: "tp-live-client-secret",
    travelportLiveUsername: "tp-live-user",
    travelportLivePassword: "tp-live-password",
    travelportLivePcc: "7K99_1G",
    nuiteeMode: "live",
    nuiteeHotelsEnabled: true,
    nuiteeSalesEnabled: true,
    nuiteeLiveToken: "prod_live_token_123",
    supportEmail: "travel@flyraudah.com",
    ...overrides,
  });
}

describe("OTA public visibility config & supplier gating", () => {
  beforeEach(() => {
    vi.stubEnv("SETTINGS_ENCRYPTION_KEY", ENCRYPTION_KEY);
    state.storedRow = null;
    state.auditEvents = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("defaults flightsPublicStatus and hotelsPublicStatus to live and validates allowed statuses", () => {
    const defaults = configSchema.parse({});
    expect(defaults.flightsPublicStatus).toBe("live");
    expect(defaults.hotelsPublicStatus).toBe("live");
    expect(defaults.travelComingSoonMessage).toBe("");

    for (const status of ["live", "coming_soon", "disabled"] as const) {
      expect(travelPublicStatusSchema.parse(status)).toBe(status);
      const parsed = configSchema.parse({
        flightsPublicStatus: status,
        hotelsPublicStatus: status,
        travelComingSoonMessage: "  Verifying Travelport Production  ",
      });
      expect(parsed.flightsPublicStatus).toBe(status);
      expect(parsed.hotelsPublicStatus).toBe(status);
      expect(parsed.travelComingSoonMessage).toBe(
        "Verifying Travelport Production",
      );
    }

    expect(() =>
      configSchema.parse({ flightsPublicStatus: "paused" }),
    ).toThrow();
    expect(() =>
      configSchema.parse({ hotelsPublicStatus: "" }),
    ).toThrow();
    expect(() =>
      configSchema.parse({ travelComingSoonMessage: "x".repeat(321) }),
    ).toThrow();
  });

  it("gates flightSearchReady and multiCityFlightSearchReady on flightsPublicStatus === live", () => {
    const duffelLive = configSchema.parse({
      flightsEnabled: true,
      primaryFlightsEnabled: true,
      duffelToken: "duffel_test_fixture",
      flightsPublicStatus: "live",
    });
    expect(flightSearchReady(duffelLive)).toBe(true);
    expect(multiCityFlightSearchReady(duffelLive)).toBe(true);

    const tpLive = configuredSuppliersFixture({
      primaryFlightsEnabled: false,
      bilalFlightsEnabled: false,
      flightsPublicStatus: "live",
    });
    expect(flightSearchReady(tpLive)).toBe(true);
    expect(multiCityFlightSearchReady(tpLive)).toBe(true);

    for (const status of ["coming_soon", "disabled"] as const) {
      expect(
        flightSearchReady({ ...duffelLive, flightsPublicStatus: status }),
      ).toBe(false);
      expect(
        multiCityFlightSearchReady({
          ...duffelLive,
          flightsPublicStatus: status,
        }),
      ).toBe(false);
      expect(
        flightSearchReady({ ...tpLive, flightsPublicStatus: status }),
      ).toBe(false);
      expect(
        multiCityFlightSearchReady({ ...tpLive, flightsPublicStatus: status }),
      ).toBe(false);
    }
  });

  it("returns null immediately from featuredHotelAvailability when hotelsPublicStatus !== live", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);

    const base = configuredSuppliersFixture({
      hotelsPublicStatus: "coming_soon",
    });
    expect(featuredHotelAvailability(base)).toBeNull();
    expect(
      featuredHotelAvailability({ ...base, hotelsPublicStatus: "disabled" }),
    ).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();

    fetcher.mockResolvedValue(Response.json({ data: [] }));
    const livePending = featuredHotelAvailability({
      ...base,
      hotelsPublicStatus: "live",
    });
    expect(livePending).not.toBeNull();
    await livePending;
  });

  it("preserves underlying Travelport/Nuitee settings and encrypted secrets on visibility-only saves", async () => {
    vi.stubEnv("APP_URL", "https://flyraudah.com.ng");
    // Seed an already-configured OTA row with encrypted Travelport + Nuitee credentials.
    const initialStored = await saveOtaConfig(
      {
        flightsEnabled: true,
        primaryFlightsEnabled: false,
        bilalFlightsEnabled: false,
        hotelsEnabled: false,
        travelportMode: "live",
        travelportFlightsEnabled: true,
        travelportHotelsEnabled: true,
        travelportLiveClientId: "tp-live-id",
        travelportLiveClientSecret: "tp-secret-value",
        travelportLiveUsername: "tp-user",
        travelportLivePassword: "tp-password-value",
        travelportLivePcc: "7K99_1G",
        nuiteeMode: "test",
        nuiteeHotelsEnabled: true,
        nuiteeTestToken: "sand_test_token_123",
      },
      "admin-1",
    );
    expect(initialStored.travelportLiveClientSecretSet).toBe(true);
    expect(initialStored.travelportLivePasswordSet).toBe(true);
    expect(initialStored.nuiteeTestTokenSet).toBe(true);
    const encryptedSecretBefore = state.storedRow?.value
      .travelportLiveClientSecret as string;
    const encryptedPasswordBefore = state.storedRow?.value
      .travelportLivePassword as string;
    expect(encryptedSecretBefore).toMatch(/^v1:/);
    expect(encryptedPasswordBefore).toMatch(/^v1:/);

    // Toggle both to coming_soon without sending any supplier fields.
    const comingSoon = await saveOtaConfig(
      {
        flightsPublicStatus: "coming_soon",
        hotelsPublicStatus: "coming_soon",
        travelComingSoonMessage: "Travelport verification in progress.",
      },
      "admin-1",
    );
    expect(comingSoon.flightsPublicStatus).toBe("coming_soon");
    expect(comingSoon.hotelsPublicStatus).toBe("coming_soon");
    expect(comingSoon.travelComingSoonMessage).toBe(
      "Travelport verification in progress.",
    );
    expect(comingSoon.travelportFlightsEnabled).toBe(true);
    expect(comingSoon.travelportHotelsEnabled).toBe(true);
    expect(comingSoon.travelportLiveClientId).toBe("tp-live-id");
    expect(comingSoon.travelportLivePcc).toBe("7K99_1G");
    expect(comingSoon.travelportLiveClientSecretSet).toBe(true);
    expect(comingSoon.travelportLivePasswordSet).toBe(true);
    expect(comingSoon.nuiteeHotelsEnabled).toBe(true);
    expect(comingSoon.nuiteeTestTokenSet).toBe(true);
    expect(state.storedRow?.value.travelportLiveClientSecret).toBe(
      encryptedSecretBefore,
    );
    expect(state.storedRow?.value.travelportLivePassword).toBe(
      encryptedPasswordBefore,
    );

    // Flip back to live in one patch.
    const liveAgain = await saveOtaConfig(
      { flightsPublicStatus: "live", hotelsPublicStatus: "live" },
      "admin-1",
    );
    expect(liveAgain.flightsPublicStatus).toBe("live");
    expect(liveAgain.hotelsPublicStatus).toBe("live");
    expect(liveAgain.travelportFlightsEnabled).toBe(true);
    expect(liveAgain.travelportHotelsEnabled).toBe(true);
    expect(liveAgain.travelportLiveClientSecretSet).toBe(true);
  });
});

describe("OTA HTTP route visibility gating and admin visibility endpoint", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use("/api", otaRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  beforeEach(async () => {
    vi.stubEnv("SETTINGS_ENCRYPTION_KEY", ENCRYPTION_KEY);
    vi.stubEnv("APP_URL", "https://flyraudah.com.ng");
    resetOtaBurstState();
    state.authUserId = "clerk_super_admin";
    state.profileRole = "super_admin";
    state.storedRow = null;
    state.auditEvents = [];
    state.travelportFlightCheck.mockClear();
    state.travelportHotelCheck.mockClear();
    state.bookings = [
      {
        id: "22222222-2222-4222-8222-222222222222",
        clerkUserId: "clerk_super_admin",
        kind: "flight",
        mode: "test",
        supplier: "travelport",
        status: "confirmed",
        revision: 1,
        reference: "OTA-EXISTING-1",
        amountKobo: 25000000,
        pricing: { totalKobo: 25000000, currency: "NGN" },
        offer: { slices: [] },
        contact: { email: "traveller@example.test", phone: "+2348012345678" },
        travellers: [],
        expiresAt: new Date(Date.now() + 600_000),
        createdAt: new Date(),
        updatedAt: new Date(),
        paidAt: new Date(),
        previousPaymentReferences: [],
      },
    ];
    await saveOtaConfig(
      {
        flightsEnabled: true,
        primaryFlightsEnabled: false,
        bilalFlightsEnabled: false,
        hotelsEnabled: false,
        travelportMode: "test",
        travelportFlightsEnabled: true,
        travelportHotelsEnabled: true,
        travelportTestClientId: "tp-test-id",
        travelportTestClientSecret: "tp-test-secret",
        travelportTestUsername: "tp-test-user",
        travelportTestPassword: "tp-test-password",
        travelportTestPcc: "7K99_1G",
        nuiteeMode: "test",
        nuiteeHotelsEnabled: true,
        nuiteeTestToken: "sand_test_key",
      },
      "11111111-1111-4111-8111-111111111111",
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const validBookingPayload = (kind: "flight" | "hotel") => ({
    kind,
    offerId: kind === "flight" ? "off_test123" : "quo_test123",
    contact: { email: "traveller@example.test", phone: "+2348012345678" },
    travellers: [{ given_name: "Amina", family_name: "Bello" }],
    acceptedTerms: true,
    expectedTotalKobo: 100000,
  });

  it.each([
    ["coming_soon", "travel_coming_soon"],
    ["disabled", "travel_disabled"],
  ] as const)(
    "blocks all public flight & hotel search/quote/new-booking routes with 503 (%s) while keeping existing bookings and admin Travelport checks working",
    async (status, expectedCode) => {
      const toggle = await apiRequest(port, "PUT", "/api/ota/admin/visibility", {
        flightsPublicStatus: status,
        hotelsPublicStatus: status,
        travelComingSoonMessage: "Coming shortly",
      });
      expect(toggle.status).toBe(200);
      expect(toggle.body.settings.flightsPublicStatus).toBe(status);
      expect(toggle.body.settings.hotelsPublicStatus).toBe(status);
      expect(toggle.body.settings.travelportFlightsEnabled).toBe(true);
      expect(toggle.body.settings.travelportHotelsEnabled).toBe(true);
      expect(toggle.body.settings.travelportTestClientSecretSet).toBe(true);

      // Public config & capabilities reflect gated state
      const cfg = await apiRequest(port, "GET", "/api/ota/config");
      expect(cfg.status).toBe(200);
      expect(cfg.body).toMatchObject({
        flightsPublicStatus: status,
        hotelsPublicStatus: status,
        travelComingSoonMessage: "Coming shortly",
        flightsEnabled: false,
        multiCityFlightSearchEnabled: false,
        hotelsEnabled: false,
        nuiteeCheckoutEnabled: false,
        travelportHotelCheckoutEnabled: false,
        bilalCheckoutEnabled: false,
        nuiteeFlightCheckoutEnabled: false,
        travelportFlightCheckoutEnabled: false,
        salesEnabled: false,
      });

      const caps = await apiRequest(port, "GET", "/api/ota/capabilities");
      expect(caps.status).toBe(200);
      expect(caps.body.features).toMatchObject({
        flightSearch: false,
        hotelSearch: false,
        onlineCheckout: false,
        multiCity: false,
      });

      // Flight endpoints reject with 503 and expected code
      const flightChecks = [
        await apiRequest(port, "GET", "/api/ota/places?q=Lagos"),
        await apiRequest(port, "POST", "/api/ota/flights/search", {
          origin: "LOS",
          destination: "JED",
          departureDate: "2099-01-10",
          adults: 1,
        }),
        await apiRequest(port, "GET", "/api/ota/flights/offers/off_test123"),
        await apiRequest(port, "POST", "/api/ota/flights/estimates/check", {
          token: "t".repeat(48),
        }),
        await apiRequest(
          port,
          "POST",
          "/api/ota/bookings",
          validBookingPayload("flight"),
        ),
      ];
      for (const res of flightChecks) {
        expect(res.status).toBe(503);
        expect(res.body.code).toBe(expectedCode);
      }

      // Hotel endpoints reject with 503 and expected code, featured-destinations returns null
      const hotelChecks = [
        await apiRequest(port, "POST", "/api/ota/hotels/search", {
          latitude: 21.4225,
          longitude: 39.8262,
          checkIn: "2099-01-10",
          checkOut: "2099-01-12",
          rooms: 1,
          adults: 1,
        }),
        await apiRequest(port, "POST", "/api/ota/hotels/rates/nst_test123", {}),
        await apiRequest(port, "POST", "/api/ota/hotels/quotes", {
          rateId: "nrt_test123",
        }),
        await apiRequest(port, "GET", "/api/ota/hotels/quotes/nqt_test123"),
        await apiRequest(
          port,
          "POST",
          "/api/ota/bookings",
          validBookingPayload("hotel"),
        ),
      ];
      for (const res of hotelChecks) {
        expect(res.status).toBe(503);
        expect(res.body.code).toBe(expectedCode);
      }

      const featured = await apiRequest(
        port,
        "GET",
        "/api/ota/hotels/featured-destinations",
      );
      expect(featured.status).toBe(200);
      expect(featured.body).toEqual({ availability: null });

      // Existing customer bookings remain accessible
      const listBookings = await apiRequest(port, "GET", "/api/ota/bookings");
      expect(listBookings.status).toBe(200);
      expect(listBookings.body.bookings).toHaveLength(1);
      expect(listBookings.body.bookings[0].reference).toBe("OTA-EXISTING-1");

      const singleBooking = await apiRequest(
        port,
        "GET",
        "/api/ota/bookings/22222222-2222-4222-8222-222222222222",
      );
      expect(singleBooking.status).toBe(200);
      expect(singleBooking.body.booking.reference).toBe("OTA-EXISTING-1");

      // Admin Travelport connection checks remain functional
      const tpFlightCheck = await apiRequest(
        port,
        "POST",
        "/api/ota/admin/suppliers/travelport/check",
        { mode: "test" },
      );
      expect(tpFlightCheck.status).toBe(200);
      expect(tpFlightCheck.body.connected).toBe(true);
      expect(state.travelportFlightCheck).toHaveBeenCalledOnce();

      const tpHotelCheck = await apiRequest(
        port,
        "POST",
        "/api/ota/admin/suppliers/travelport/hotels/check",
        { mode: "test" },
      );
      expect(tpHotelCheck.status).toBe(200);
      expect(tpHotelCheck.body.connected).toBe(true);
      expect(state.travelportHotelCheck).toHaveBeenCalledOnce();
    },
  );

  it("enforces super_admin authorization and strict validation on PUT /api/ota/admin/visibility", async () => {
    state.profileRole = "user";
    const forbidden = await apiRequest(
      port,
      "PUT",
      "/api/ota/admin/visibility",
      { flightsPublicStatus: "coming_soon" },
    );
    expect(forbidden.status).toBe(403);

    state.profileRole = "super_admin";
    const empty = await apiRequest(port, "PUT", "/api/ota/admin/visibility", {});
    expect(empty.status).toBe(400);

    const extraField = await apiRequest(
      port,
      "PUT",
      "/api/ota/admin/visibility",
      { flightsPublicStatus: "coming_soon", flightsEnabled: false },
    );
    expect(extraField.status).toBe(400);

    const ok = await apiRequest(port, "PUT", "/api/ota/admin/visibility", {
      flightsPublicStatus: "coming_soon",
    });
    expect(ok.status).toBe(200);
    expect(ok.body.settings.flightsPublicStatus).toBe("coming_soon");
    expect(ok.body.settings.hotelsPublicStatus).toBe("live");
    expect(
      state.auditEvents.some((event) => event.action === "visibility_updated"),
    ).toBe(true);
  });
});

describe("Public & Admin visibility UI components", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  async function flush() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  async function render(element: any) {
    await act(async () =>
      root.render(h(QueryClientProvider, { client }, element)),
    );
    await flush();
  }

  const findButton = (text: string) =>
    Array.from(container.querySelectorAll("button")).find((item) =>
      item.textContent?.includes(text),
    );

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    state.path = "/flights";
    state.search = "";
    state.signedIn = true;
    state.frontendRole = "user";
    state.navigate.mockReset();
    state.api.mockReset();
    window.scrollTo = vi.fn();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    vi.unstubAllGlobals();
  });

  it("puts Packages first on landing when Coming Soon, renders Coming Soon cards on Flights/Hotels, and restores live form when live", async () => {
    client.setQueryData(["ota", "public-config"], {
      flightsPublicStatus: "coming_soon",
      hotelsPublicStatus: "coming_soon",
      travelComingSoonMessage: "",
      multiCityFlightSearchEnabled: false,
    });

    await render(h(TravelSearchForm, { variant: "landing" }));

    const packagesTab = findButton("Packages");
    const flightTab = findButton("Flights");
    const hotelTab = findButton("Hotels");
    expect(packagesTab).toBeTruthy();
    expect(flightTab?.textContent).toContain("Soon");
    expect(hotelTab?.textContent).toContain("Soon");
    // Packages tab comes first before Flights and Hotels
    expect(
      Boolean(
        packagesTab!.compareDocumentPosition(flightTab!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    // Defaults to Packages panel on landing when both Flights & Hotels are coming soon
    expect(
      container.querySelector('[data-testid="landing-packages-panel"]'),
    ).not.toBeNull();
    expect(container.querySelector('a[href="/packages"]')).not.toBeNull();

    // Clicking Flights tab shows clean Coming Soon card with no default partner-verification paragraph
    await act(async () => flightTab!.click());
    const card = container.querySelector(
      '[data-testid="travel-coming-soon-card"]',
    );
    expect(card).not.toBeNull();
    expect(card?.getAttribute("data-kind")).toBe("flight");
    expect(card?.getAttribute("data-status")).toBe("coming_soon");
    expect(container.textContent).toContain("Raudah Flights — Coming Soon");
    expect(container.textContent).not.toContain("completing verification");
    expect(container.querySelector('a[href="/packages"]')).not.toBeNull();
    expect(container.querySelector('a[href="/contact"]')).not.toBeNull();
    expect(container.querySelector("form")).toBeNull();

    // Switching to Hotels tab displays Hotel Coming Soon card
    await act(async () => hotelTab!.click());
    expect(container.textContent).toContain("Raudah Hotels — Coming Soon");
    expect(container.querySelector("form")).toBeNull();

    // Switching config back to live restores the full live search form
    await act(async () => {
      client.setQueryData(["ota", "public-config"], {
        flightsPublicStatus: "live",
        hotelsPublicStatus: "live",
        flightsEnabled: true,
        hotelsEnabled: true,
        multiCityFlightSearchEnabled: true,
      });
    });
    await flush();
    expect(
      container.querySelector('[data-testid="travel-coming-soon-card"]'),
    ).toBeNull();
    expect(container.querySelector("form")).not.toBeNull();
    expect(findButton("Flights")?.textContent).not.toContain("Soon");
    expect(findButton("Hotels")?.textContent).not.toContain("Soon");
    expect(findButton("Search hotels")).toBeTruthy();
  });

  it("shows Coming Soon / Disabled views on TravelSearchPage and NEVER calls /flights/search or /hotels/search (even on cold load)", async () => {
    // 1. Flights coming_soon with cold async /config fetch and deep-linked search query
    state.path = "/flights/search";
    state.search =
      "origin=LOS&destination=JED&departureDate=2099-01-10&adults=1";
    state.api.mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({
          flightsPublicStatus: "coming_soon",
          hotelsPublicStatus: "live",
          travelComingSoonMessage: "Flight partner onboarding underway.",
        });
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    await render(h(TravelSearchPage, { kind: "flight" }));
    expect(container.textContent).toContain("Raudah Flights — Coming Soon");
    expect(container.textContent).toContain(
      "Flight partner onboarding underway.",
    );
    expect(
      container.querySelector('a[href="/dashboard/my-trips"]'),
    ).not.toBeNull();
    expect(
      state.api.mock.calls.filter(([path]) => path === "/flights/search"),
    ).toHaveLength(0);

    // 2. Flights disabled on fresh client
    client.clear();
    state.api.mockReset().mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({
          flightsPublicStatus: "disabled",
          hotelsPublicStatus: "live",
        });
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await render(h(TravelSearchPage, { kind: "flight" }));
    expect(container.textContent).toContain(
      "Raudah Flights — Currently Unavailable",
    );
    expect(
      state.api.mock.calls.filter(([path]) => path === "/flights/search"),
    ).toHaveLength(0);

    // 3. Hotels coming_soon with cold async /config fetch and deep-linked hotel search query
    client.clear();
    state.path = "/hotels/search";
    state.search =
      "city=0&checkIn=2099-01-10&checkOut=2099-01-12&rooms=1&adults=1";
    state.api.mockReset().mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({
          flightsPublicStatus: "live",
          hotelsPublicStatus: "coming_soon",
        });
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await render(h(TravelSearchPage, { kind: "hotel" }));
    expect(container.textContent).toContain("Raudah Hotels — Coming Soon");
    expect(container.textContent).not.toContain("completing verification");
    expect(
      state.api.mock.calls.filter(([path]) => path === "/hotels/search"),
    ).toHaveLength(0);

    // 4. Hotels disabled on fresh client
    client.clear();
    state.api.mockReset().mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({
          flightsPublicStatus: "live",
          hotelsPublicStatus: "disabled",
        });
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await render(h(TravelSearchPage, { kind: "hotel" }));
    expect(container.textContent).toContain(
      "Raudah Hotels — Currently Unavailable",
    );
    expect(
      state.api.mock.calls.filter(([path]) => path === "/hotels/search"),
    ).toHaveLength(0);
  });

  it("hides FeaturedHotelDestinations on disabled and shows Coming Soon without fetching featured-destinations on coming_soon", async () => {
    // 1. Disabled -> returns null and never fetches /hotels/featured-destinations
    state.api.mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({ hotelsPublicStatus: "disabled" });
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await render(h(FeaturedHotelDestinations));
    expect(container.innerHTML).toBe("");
    expect(
      state.api.mock.calls.filter(
        ([path]) => path === "/hotels/featured-destinations",
      ),
    ).toHaveLength(0);

    // 2. Coming Soon -> shows Coming Soon badge & links to /hotels without fetching featured-destinations
    client.clear();
    state.api.mockReset().mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({ hotelsPublicStatus: "coming_soon" });
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    await render(h(FeaturedHotelDestinations));
    expect(container.textContent).toContain("Top hotel destinations");
    expect(container.textContent).toContain("Coming Soon");
    expect(container.textContent).toContain("Coming soon");
    expect(container.textContent).not.toContain("Browse stays");
    const links = Array.from(container.querySelectorAll("a"));
    expect(links.length).toBeGreaterThanOrEqual(3);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe("/hotels");
    }
    expect(
      state.api.mock.calls.filter(
        ([path]) => path === "/hotels/featured-destinations",
      ),
    ).toHaveLength(0);

    // 3. Live -> fetches /hotels/featured-destinations and links cards to /hotels/search
    client.clear();
    state.api.mockReset().mockImplementation((path: string) => {
      if (path === "/config") {
        return Promise.resolve({ hotelsPublicStatus: "live" });
      }
      if (path === "/hotels/featured-destinations") {
        return Promise.resolve({
          availability: {
            checkIn: "2099-01-10",
            checkOut: "2099-01-12",
            destinations: [
              { city: 0, count: 14 },
              { city: 1, count: 8 },
            ],
          },
        });
      }
      return Promise.resolve({});
    });
    await render(h(FeaturedHotelDestinations));
    // Config and destinations arrive in separate React Query updates.
    // Wait for the rendered count before checking the final request count.
    await vi.waitFor(async () => {
      await flush();
      expect(container.textContent).toContain("14 hotels found");
    }, { timeout: 3000 });
    expect(
      state.api.mock.calls.filter(
        ([path]) => path === "/hotels/featured-destinations",
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('a[href^="/hotels/search?"]'),
    ).not.toBeNull();
  });

  it("updates Navbar and AppSection visibility badges and links cleanly", async () => {
    client.setQueryData(["ota", "public-config"], {
      flightsPublicStatus: "coming_soon",
      hotelsPublicStatus: "disabled",
    });

    await render(h("div", {}, h(Navbar), h(AppSection)));
    const nav = container.querySelector("header nav")!;
    const navHrefs = Array.from(nav.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(navHrefs.indexOf("/packages")).toBeLessThan(
      navHrefs.indexOf("/flights"),
    );
    const flightsNav = nav.querySelector('a[href="/flights"]');
    const hotelsNav = nav.querySelector('a[href="/hotels"]');
    expect(flightsNav?.textContent).toContain("Flights");
    expect(flightsNav?.textContent).toContain("Soon");
    expect(hotelsNav).toBeNull();

    const appLinks = Array.from(container.querySelectorAll("section a"));
    const flyCard = appLinks.find((a) => a.getAttribute("href") === "/flights");
    const stayCard = appLinks.find((a) => a.getAttribute("href") === "/hotels");
    const tripsCard = appLinks.find(
      (a) => a.getAttribute("href") === "/dashboard/my-trips",
    );
    expect(flyCard?.textContent).toContain("Coming soon");
    expect(flyCard?.textContent).toContain("View status");
    expect(stayCard?.textContent).toContain("Unavailable");
    expect(stayCard?.textContent).toContain("View status");
    expect(tripsCard?.textContent).toContain("Open my trips");
  });

  it("triggers one-click master presets, individual Flight/Hotel toggles, and custom message save/reset in TravelVisibilityControl", async () => {
    const onApply = vi.fn().mockResolvedValue(undefined);

    // Start with both Live
    await render(
      h(TravelVisibilityControl, {
        flightsStatus: "live",
        hotelsStatus: "live",
        comingSoonMessage: "",
        onApply,
      }),
    );

    const statusBar = container.querySelector('[role="status"]');
    expect(statusBar?.textContent).toContain("Flights: Live");
    expect(statusBar?.textContent).toContain("Hotels: Live");
    expect(findButton("Turn Both On (Live)")?.disabled).toBe(true);

    // 1. One-click "Set Both to Coming Soon"
    await act(async () => findButton("Set Both to Coming Soon")!.click());
    expect(onApply).toHaveBeenLastCalledWith(
      {
        flightsPublicStatus: "coming_soon",
        hotelsPublicStatus: "coming_soon",
      },
      "Flight and hotel search set to Coming Soon.",
    );

    // 2. One-click "Turn Both Off"
    await act(async () => findButton("Turn Both Off")!.click());
    expect(onApply).toHaveBeenLastCalledWith(
      {
        flightsPublicStatus: "disabled",
        hotelsPublicStatus: "disabled",
      },
      "Flight and hotel search turned Off.",
    );

    // 3. Re-render as both Coming Soon and test "Turn Both On (Live)"
    await render(
      h(TravelVisibilityControl, {
        flightsStatus: "coming_soon",
        hotelsStatus: "coming_soon",
        comingSoonMessage: "Saved custom copy",
        onApply,
      }),
    );
    expect(findButton("Set Both to Coming Soon")?.disabled).toBe(true);
    expect(findButton("Turn Both On (Live)")?.disabled).toBe(false);
    await act(async () => findButton("Turn Both On (Live)")!.click());
    expect(onApply).toHaveBeenLastCalledWith(
      { flightsPublicStatus: "live", hotelsPublicStatus: "live" },
      "Flight and hotel search are now Live.",
    );

    // 4. Individual Flight Search and Hotel Search segmented controls
    const flightGroup = container.querySelector(
      '[role="group"][aria-label="Flight Search visibility"]',
    )!;
    const hotelGroup = container.querySelector(
      '[role="group"][aria-label="Hotel Search visibility"]',
    )!;
    const segBtn = (group: Element, text: string) =>
      Array.from(group.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === text,
      )!;

    // Clicking already-active segment ("Coming Soon") does not trigger onApply
    onApply.mockClear();
    await act(async () => segBtn(flightGroup, "Coming Soon").click());
    expect(onApply).not.toHaveBeenCalled();

    await act(async () => segBtn(flightGroup, "On (Live)").click());
    expect(onApply).toHaveBeenLastCalledWith(
      { flightsPublicStatus: "live" },
      "Flight search is now Live.",
    );

    await act(async () => segBtn(flightGroup, "Off").click());
    expect(onApply).toHaveBeenLastCalledWith(
      { flightsPublicStatus: "disabled" },
      "Flight search turned Off.",
    );

    await act(async () => segBtn(hotelGroup, "On (Live)").click());
    expect(onApply).toHaveBeenLastCalledWith(
      { hotelsPublicStatus: "live" },
      "Hotel search is now Live.",
    );

    await act(async () => segBtn(hotelGroup, "Off").click());
    expect(onApply).toHaveBeenLastCalledWith(
      { hotelsPublicStatus: "disabled" },
      "Hotel search turned Off.",
    );

    // 5. Custom Coming Soon message editor: Save & Reset default
    await act(async () => findButton("Customize Coming Soon message")!.click());
    const textarea = container.querySelector("textarea")!;
    expect(textarea.value).toBe("Saved custom copy");

    const setValue = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      setValue.call(textarea, "Launching live flights soon!");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => findButton("Save message")!.click());
    expect(onApply).toHaveBeenLastCalledWith(
      { travelComingSoonMessage: "Launching live flights soon!" },
      "Coming Soon message saved.",
    );

    await act(async () => findButton("Reset default")!.click());
    expect(onApply).toHaveBeenLastCalledWith(
      { travelComingSoonMessage: "" },
      "Coming Soon message reset to default.",
    );
  });
});
