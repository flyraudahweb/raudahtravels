import { trackTestPool } from "./helpers/test-pool";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import express from "express";
import { validateOtaResponse } from "./helpers/ota-contract";
import EmbeddedPostgres from "embedded-postgres";
import { eq, sql } from "drizzle-orm";
import {
  price,
  validatePayment,
  sameSupplierAmount,
  duffelRequest,
} from "../src/services/ota/provider";

vi.mock("@clerk/express", () => ({
  getAuth: (req: any) => ({ userId: req.headers["x-test-user"] }),
  clerkClient: {
    users: {
      getUser: vi.fn(async (id: string) => ({
        id,
        firstName: "Native",
        lastName: "Traveller",
        primaryEmailAddress: {
          emailAddress: "native@example.test",
          verification: {
            status: id === "unverified" ? "unverified" : "verified",
          },
        },
      })),
    },
  },
}));
vi.mock("../src/utils/email", () => ({
  sendEmail: vi.fn().mockResolvedValue(true),
  sendPaymentReceipt: vi.fn().mockResolvedValue(true),
  sendAgentApprovalEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock("../src/lib/r2", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/lib/r2")>();
  const files = new Map<string, { buffer: Buffer; contentType: string; ownerId?: string }>();
  return {
    ...original,
    isR2Configured: async () => true,
    r2Client: {
      send: vi.fn(async (command: { input: { Key?: string } }) => {
        const file = files.get(command.input.Key || "");
        if (file && command.constructor.name === "HeadObjectCommand") {
          return { Metadata: { owner: file.ownerId }, ContentType: file.contentType, ContentLength: file.buffer.length };
        }
        if (command.input.Key?.startsWith("document-library/")) files.delete(command.input.Key);
        return {};
      }),
    },
    uploadToR2: vi.fn(async (key: string, buffer: Buffer, contentType: string, metadata?: Record<string, string>) => {
      files.set(key, { buffer, contentType, ownerId: metadata?.owner });
      return key;
    }),
    getFromR2: vi.fn(async (key: string) => {
      const file = files.get(key);
      if (!file) throw new Error("Object not found");
      return { body: Readable.from([file.buffer]), contentLength: file.buffer.length, contentType: file.contentType, ownerId: file.ownerId };
    }),
  };
});
vi.mock("../src/services/ota/exchangeRates", () => ({
  referenceRates: async () => ({
    provider: "Frankfurter",
    frequency: "daily",
    sourceUrl: "https://frankfurter.dev/",
    stale: false,
    status: "current",
    fetchedAt: "2026-10-29T12:00:00Z",
    rates: { GBP: { ngnPerUnit: 900, date: "2026-10-29" } },
  }),
}));
let pg: EmbeddedPostgres,
  directory: string,
  module: typeof import("@workspace/db"),
  baseUrl: string;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let configSchema: typeof import("../src/services/ota/config").configSchema;
const httpFetch = globalThis.fetch;
let booking: any,
  supplierCalls = 0,
  amount = 10000000,
  failSupplier = false;
let supplierCancelled = false,
  confirmationWinsRace = false;
let changeDuringSupplierRead = false,
  changeDuringRefundRead = false;
let newerSupplierSnapshot = false;
let gatewayPatch: Record<string, unknown> = {};
let refundTransaction: string | number = 101;
let changeDuringInitialization = false;
let supplierSnapshotPatch: Record<string, unknown> = {};
let hotelBookingStatus = 201;
let hotelQuotePayNow = true;
let paystackReferenceMismatch = false;
function hotelReservation() {
  return {
    id: "bok_test",
    status: "confirmed",
    reference: "HOTEL123",
    metadata: { ota_booking_id: booking.id },
    accommodation: {
      rooms: [{ rates: [{ total_amount: "100.00", total_currency: "GBP" }] }],
    },
    ...supplierSnapshotPatch,
  };
}
let testClientId = 0;
const offer = () => ({
  id: "off_test",
  total_amount: "100.00",
  total_currency: "GBP",
  expires_at: new Date(Date.now() + 600000).toISOString(),
  passengers: [{ id: "pas_test", type: "adult" }],
  slices: [
    {
      origin: { iata_code: "LOS" },
      destination: { iata_code: "JED" },
      segments: [
        {
          departing_at: `${new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)}T10:00:00`,
          arriving_at: `${new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10)}T16:00:00`,
        },
      ],
    },
  ],
});
const setupTrace = (phase: string) => {
  if (process.env.OTA_TEST_DEBUG === "1")
    console.info(`[OTA test database] ${phase}`);
};
let closeTestPool: (() => Promise<void>) | undefined;

beforeAll(async () => {
  setupTrace("selecting local port");
  const port = await new Promise<number>((resolve) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const p = (socket.address() as any).port;
      socket.close(() => resolve(p));
    });
  });
  directory = await mkdtemp(path.join(tmpdir(), "raudah-ota-test-"));
  setupTrace("initializing disposable PostgreSQL");
  pg = new EmbeddedPostgres({
    databaseDir: path.join(directory, "pg"),
    port,
    user: "postgres",
    password: "test-only",
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    postgresFlags: ["-h", "127.0.0.1"],
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  setupTrace("starting disposable PostgreSQL");
  await pg.start();
  setupTrace("creating database");
  await pg.createDatabase("ota_test");
  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/ota_test`;
  process.env.SETTINGS_ENCRYPTION_KEY = "34".repeat(32);
  process.env.DUFFEL_API_TOKEN = "duffel_test_fake";
  process.env.PAYSTACK_SECRET_KEY = "sk_test_fake";
  process.env.APP_URL = "https://example.test";
  module = await import("@workspace/db");
  closeTestPool = trackTestPool(module.pool);
  setupTrace("exporting schema");
  configSchema = (await import("../src/services/ota/config")).configSchema;
  const root = path.resolve(process.cwd(), "../..");
  const schema = execFileSync(
    process.execPath,
    [
      path.join(root, "lib/db/node_modules/drizzle-kit/bin.cjs"),
      "export",
      "--config=./drizzle.config.ts",
    ],
    {
      cwd: path.join(root, "lib/db"),
      env: { ...process.env },
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  setupTrace("applying exported schema");
  await module.pool.query(schema);
  await module.pool.query("DROP TABLE wallet_approvals");
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0030_wallet_approvals.sql"), "utf8"));
  await module.pool.query("DROP TABLE ota_api_keys");
  await module.pool.query("DROP TABLE ground_staff_checks");
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0029_ground_staff_checks.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0036_ground_room_review.sql"), "utf8"));
  await module.pool.query(
    await readFile(
      path.join(root, "lib/db/drizzle/0012_ota_api_keys.sql"),
      "utf8",
    ),
  );
  await module.pool.query("DROP TABLE ehajj_registrations, ehajj_grants, ehajj_connections");
  await module.pool.query(
    await readFile(path.join(root, "lib/db/drizzle/0013_ehajj.sql"), "utf8"),
  );
  setupTrace("applying checked-in migrations");
  // Verify the checked-in migration, including its database constraints.
  await module.pool.query(
    "DROP TABLE ota_prebook_claims, ota_payment_credentials, ota_duffel_events, ota_payment_jobs, ota_events, ota_bookings CASCADE",
  );
  await module.pool.query(
    await readFile(path.join(root, "lib/db/drizzle/0009_ota.sql"), "utf8"),
  );
  await module.pool.query(
    await readFile(
      path.join(root, "lib/db/drizzle/0010_duffel_webhooks.sql"),
      "utf8",
    ),
  );
  await module.pool.query(
    await readFile(
      path.join(root, "lib/db/drizzle/0011_ota_revision.sql"),
      "utf8",
    ),
  );
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0014_ota_booking_supplier.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0015_ota_nuitee_hotels.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0016_ota_nuitee_flights.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0017_ota_checkout_claims.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0018_booking_consistency.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0019_checkout_recovery.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0020_paystack_settlement_guards.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0021_booking_review_guards.sql"), "utf8"));
  await module.pool.query("DROP TABLE ota_followups");
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0022_ota_followups.sql"), "utf8"));
  await module.pool.query("DROP TABLE ota_reservation_desk");
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0023_ota_reservation_desk.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0024_document_library.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0026_ota_travelport_supplier.sql"), "utf8"));
  await module.pool.query(await readFile(path.join(root, "lib/db/drizzle/0028_ota_travelport_hotels.sql"), "utf8"));
  await module.db.insert(module.profilesTable).values([
    {
      id: "user",
      clerkUserId: "user",
      email: "user@example.test",
      fullName: "Test User",
      role: "user",
    },
    {
      id: "admin",
      clerkUserId: "admin",
      email: "admin@example.test",
      fullName: "Admin",
      role: "admin",
    },
    {
      id: "super",
      clerkUserId: "super",
      email: "super@example.test",
      fullName: "Super",
      role: "super_admin",
    },
    {
      id: "other",
      clerkUserId: "other",
      email: "other@example.test",
      fullName: "Other",
      role: "user",
    },
  ]);
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  const otaRouter = (await import("../src/routes/ota")).default;
  app.use(
    "/api/ota/v1",
    (await import("../src/services/ota/mobileRoutes")).mobileOtaRouter(
      otaRouter,
    ),
  );
  app.use("/api", otaRouter);
  app.use("/api", (await import("../src/routes/notifications")).default);
  app.use("/api", (await import("../src/routes/payments")).default);
  app.use("/api", (await import("../src/routes/packages")).default);
  app.use("/api", (await import("../src/routes/bookings")).default);
  app.use("/api", (await import("../src/routes/agents")).default);
  app.use("/api", (await import("../src/routes/auth")).default);
  app.use("/api", (await import("../src/routes/ehajj")).default);
  app.use("/api", (await import("../src/routes/documents")).default);
  app.use("/api", (await import("../src/routes/documentLibrary")).default);
  app.use("/api", (await import("../src/routes/upload")).default);
  app.use("/api", (await import("../src/middlewares/activeAccount")).activeAccount);
  app.use("/api", (await import("../src/routes/dashboard")).default);
  app.use("/api", (await import("../src/routes/admin")).default);
  app.use("/api", (await import("../src/routes/backup")).default);
  app.use((await import("../src/services/ota/mobileRoutes")).mobileOtaError);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.on("listening", r));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/api/ota`;
}, Number(process.env.OTA_TEST_SETUP_TIMEOUT_MS ?? 120000));
afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((r) => server?.close(() => r()) || r());
  await closeTestPool?.();
  await pg?.stop();
  if (directory)
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
}, 30000);
beforeEach(async () => {
  (await import("../src/routes/ota")).resetOtaBurstState();
  testClientId++;
  await module.db.delete(module.notificationsTable);
  await module.db.delete(module.otaApiKeysTable);
  await module.pool.query(
    "TRUNCATE payments, visa_applications, user_activity, bookings, packages, agents CASCADE",
  );
  await module.db
    .delete(module.profilesTable)
    .where(eq(module.profilesTable.clerkUserId, "native"));
  supplierCalls = 0;
  amount = 10000000;
  failSupplier = false;
  supplierCancelled = false;
  confirmationWinsRace = false;
  changeDuringSupplierRead = false;
  changeDuringRefundRead = false;
  newerSupplierSnapshot = false;
  gatewayPatch = {};
  refundTransaction = 101;
  changeDuringInitialization = false;
  supplierSnapshotPatch = {};
  hotelBookingStatus = 201;
  hotelQuotePayNow = true;
  paystackReferenceMismatch = false;
  await module.db.delete(module.otaDuffelEventsTable);
  await module.db.delete(module.paystackSettlementsTable);
  await module.db.delete(module.otaPaymentJobsTable);
  await module.db.delete(module.otaFollowupsTable);
  await module.db.delete(module.otaDeskTable);
  await module.db.delete(module.otaEventsTable);
  await module.db.delete(module.otaPrebookClaimsTable);
  await module.db.delete(module.otaBookingsTable);
  await module.db.delete(module.siteSettingsTable);
  await module.db.insert(module.siteSettingsTable).values({
    id: randomUUID(),
    key: "ota_config",
    value: {
      flightsEnabled: true,
      hotelsEnabled: true,
      salesEnabled: true,
      mode: "test",
      flightMarkupPercent: 0,
      rates: { NGN: 1, GBP: 1000 },
      supportEmail: "help@example.test",
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return httpFetch(input, init);
      if (url.endsWith("api.paystack.co/integration/payment_session_timeout"))
        return Response.json({ status: true, data: { payment_session_timeout: 120 } });
      if (url.endsWith("api.paystack.co/transaction/initialize")) {
        if (changeDuringInitialization)
          await module.db
            .update(module.otaBookingsTable)
            .set({
              status: "confirmed",
              revision: sql`${module.otaBookingsTable.revision}+1`,
            })
            .where(eq(module.otaBookingsTable.id, booking.id));
        return Response.json({
          status: true,
          data: {
            authorization_url: "https://checkout.paystack.com/test-session",
            reference: paystackReferenceMismatch ? "OTA-other" : booking.reference,
            access_code: "test-access",
          },
        });
      }
      if (url.includes("api.paystack.co/transaction/verify/"))
        return Response.json({
          status: true,
          data: {
            id: url.endsWith("/part-two") ? 102 : 101,
            status: "success",
            currency: "NGN",
            amount,
            reference: decodeURIComponent(
              new URL(url).pathname.split("/").at(-1)!,
            ),
            domain: "test",
            metadata: { otaBookingId: booking?.id, type: "ota_booking" },
            ...gatewayPatch,
          },
        });
      if (url.includes("api.duffel.com/air/offers/"))
        return Response.json({ data: offer() });
      if (url.includes("/places/suggestions"))
        return Response.json({
          data: [
            {
              id: "arp_test",
              name: "Lagos",
              iata_code: "LOS",
              type: "airport",
            },
          ],
        });
      if (url.includes("/air/offer_requests?"))
        return Response.json({ data: { offers: [offer()] } });
      if (url.endsWith("/stays/search"))
        return Response.json({
          data: {
            results: [
              {
                id: "srr_test",
                cheapest_rate_total_amount: "100.00",
                cheapest_rate_currency: "GBP",
                accommodation: { name: "Test Hotel" },
              },
            ],
          },
        });
      if (url.endsWith("/stays/quotes"))
        return Response.json({
          data: {
            id: "quo_test",
            total_amount: "100.00",
            total_currency: "GBP",
            guests: [{ type: "adult" }],
            accommodation: {
              rooms: [
                {
                  rates: [
                    {
                      payment_type: "pay_now",
                      available_payment_methods: [["balance"]],
                    },
                  ],
                },
              ],
            },
          },
        });
      if (url.includes("api.duffel.com/air/orders/ord_test")) {
        if (newerSupplierSnapshot)
          await module.db
            .update(module.otaBookingsTable)
            .set({
              revision: sql`${module.otaBookingsTable.revision}+1`,
              providerNotice: "A newer supplier update was saved.",
            })
            .where(eq(module.otaBookingsTable.id, booking.id));
        if (changeDuringSupplierRead)
          await module.db
            .update(module.otaBookingsTable)
            .set({ status: "refunded" })
            .where(eq(module.otaBookingsTable.id, booking.id));
        return Response.json({
          data: {
            id: "ord_test",
            booking_reference: "ABC123",
            total_amount: "100.00",
            total_currency: "GBP",
            metadata: { ota_booking_id: booking.id },
            cancelled_at: supplierCancelled ? new Date().toISOString() : null,
            slices: [],
            ...supplierSnapshotPatch,
          },
        });
      }
      if (url.includes("api.paystack.co/refund/")) {
        if (changeDuringRefundRead)
          await module.db
            .update(module.otaBookingsTable)
            .set({ status: "confirmed" })
            .where(eq(module.otaBookingsTable.id, booking.id));
        return Response.json({
          status: true,
          data: {
            id: 77,
            status: "processed",
            transaction: refundTransaction,
            domain: "test",
            currency: "NGN",
            amount,
          },
        });
      }
      if (url.endsWith("/air/orders")) {
        supplierCalls++;
        if (confirmationWinsRace) {
          await module.db
            .update(module.otaBookingsTable)
            .set({ status: "confirmed", providerBookingId: "ord_test" })
            .where(eq(module.otaBookingsTable.id, booking.id));
          throw new Error(
            "Connection failed after webhook confirmation committed",
          );
        }
        if (failSupplier) throw new Error("Ambiguous network failure");
        return Response.json({
          data: {
            id: "ord_test",
            booking_reference: "ABC123",
            total_amount: "100.00",
            total_currency: "GBP",
            metadata: { ota_booking_id: booking.id },
          },
        });
      }
      if (url.includes("/stays/search_results/"))
        return Response.json({
          data: {
            id: "srr_test",
            accommodation: {
              name: "Test Hotel",
              rooms: [
                {
                  name: "Double",
                  rates: [
                    {
                      id: "rat_prepaid",
                      payment_type: "pay_now",
                      total_amount: "100.00",
                      total_currency: "GBP",
                      available_payment_methods: [["balance"]],
                    },
                    {
                      id: "rat_property",
                      payment_type: "pay_at_accommodation",
                      total_amount: "100.00",
                      total_currency: "GBP",
                      available_payment_methods: [["balance"]],
                    },
                    {
                      id: "rat_card",
                      payment_type: "pay_now",
                      total_amount: "100.00",
                      total_currency: "GBP",
                      available_payment_methods: [["card"]],
                    },
                  ],
                },
              ],
            },
          },
        });
      if (url.includes("/stays/quotes/"))
        return Response.json({
          data: {
            id: "quo_test",
            total_amount: "100.00",
            total_currency: "GBP",
            rooms: 1,
            guests: [{ type: "adult" }],
            accommodation: {
              name: "Test Hotel",
              rooms: [
                {
                  rates: [
                    {
                      payment_type: hotelQuotePayNow ? "pay_now" : "pay_at_accommodation",
                      available_payment_methods: [["balance"]],
                    },
                  ],
                },
              ],
            },
          },
        });
      if (url.endsWith("/stays/bookings/bok_test"))
        return Response.json({ data: hotelReservation() });
      if (url.endsWith("/air/webhooks"))
        return Response.json({
          data: [
            {
              id: "end_test",
              url: "https://example.test/api/ota/duffel/webhook/test",
              active: false,
              live_mode: false,
              events: ["order.created"],
            },
          ],
        });
      if (url.endsWith("/air/webhooks/end_test"))
        return Response.json({ data: { id: "end_test", active: true } });
      if (url === "https://example.test/api/ota/duffel/webhook/test")
        return Response.json({
          receiver: "raudah-duffel-v1",
          mode: "test",
          storageReady: true,
          signatureConfigured: true,
        });
      if (url.endsWith("/stays/bookings")) {
        supplierCalls++;
        return Response.json(
          { data: hotelReservation() },
          { status: hotelBookingStatus, headers: { "x-request-id": "hotel-request" } },
        );
      }
      throw new Error("Unexpected test request");
    }),
  );
});
async function request(
  path: string,
  user?: string,
  body?: unknown,
  method?: string,
) {
  return httpFetch(`${baseUrl}${path}`, {
    method: method || (body === undefined ? "GET" : "POST"),
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": `203.0.113.${testClientId}`,
      ...(user ? { "x-test-user": user } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

it("makes callback requests and stale bookings visible only to authorized follow-up staff", async () => {
  await create();
  const path = "/admin/follow-ups";
  const staff = randomUUID();
  await module.db.insert(module.profilesTable).values({
    id: staff, clerkUserId: staff, email: "travel-staff@example.test", fullName: "Travel Staff", role: "staff",
  });
  expect((await request(path, "user")).status).toBe(403);
  expect((await request(path, staff)).status).toBe(403);
  await module.db.insert(module.staffPermissionsTable).values({ id: randomUUID(), userId: staff, permission: "ota_followups" });
  expect((await request(`/admin/bookings/${booking.id}`, staff)).status).toBe(403);
  expect((await request("/callbacks", "other", { source: "booking", bookingId: booking.id })).status).toBe(404);
  const callback = { source: "checkout", kind: "hotel", offerId: "hotel_1", trip: "Makkah stay", phone: "+2348012345678" };
  const saved = await Promise.all([request("/callbacks", "user", callback), request("/callbacks", "user", callback)]);
  expect(saved.map((response) => response.status)).toEqual([200, 200]);
  const requests = (await (await request(path + "?kind=hotel", staff)).json()).cases;
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ reason: "callback", phone: callback.phone });
  await module.db.update(module.otaBookingsTable).set({ mode: "live" }).where(eq(module.otaBookingsTable.id, booking.id));
  const { trackCheckoutBlocker } = await import("../src/services/ota/followups");
  await Promise.all([trackCheckoutBlocker(booking.id, booking.revision, "fare_changed"),
    trackCheckoutBlocker(booking.id, booking.revision, "fare_changed")]);
  expect((await (await request(path + "?reason=fare_changed", staff)).json()).cases).toMatchObject([
    { id: booking.id, reason: "fare_changed", revision: 0 },
  ]);
  await module.db.update(module.otaBookingsTable).set({ mode: "live", expiresAt: new Date(Date.now() - 1000),
    revision: booking.revision + 1,
    updatedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(module.otaBookingsTable.id, booking.id));
  const candidates = (await (await request(path + "?reason=expired", staff)).json()).cases;
  expect(candidates).toHaveLength(1);
  expect(candidates[0]).toMatchObject({ id: booking.id, reference: booking.reference, reason: "expired", assigned: false });
  expect(candidates[0]).not.toHaveProperty("ownerId");
  const claims = await Promise.all([request(`${path}/${booking.id}`, staff, { action: "claim", revision: 0 }),
    request(`${path}/${booking.id}`, staff, { action: "claim", revision: 0 })]);
  expect(claims.map((response) => response.status).sort()).toEqual([200, 409]);
  const result = await request(`${path}/${booking.id}`, staff, { action: "outcome", revision: 1, outcome: "resolved", note: "Guided customer" });
  expect(result.status).toBe(200);
  expect((await (await request(path + "?state=resolved", staff)).json()).cases[0]).toMatchObject({
    outcome: "resolved", note: "Guided customer", assignedToMe: true,
  });
});

it("runs the reservations desk, safeguarding assignment, servicing, documents, and verified finances", async () => {
  await create();
  const path = `/admin/reservations/${booking.id}`;
  const staff = randomUUID();
  await module.db.insert(module.profilesTable).values({
    id: staff, clerkUserId: staff, email: "desk@example.test", fullName: "Reservations Operator", role: "staff",
  });
  expect((await request(path, staff)).status).toBe(403);
  await module.db.insert(module.staffPermissionsTable).values({ id: randomUUID(), userId: staff, permission: "ota_reservations" });
  await module.db.update(module.otaBookingsTable).set({ paidAt: new Date(), status: "confirmed", providerBookingId: "ord_test",
    providerResult: { booking_reference: "PNRDESK" } }).where(eq(module.otaBookingsTable.id, booking.id));
  const result = await request("/admin/reservations?mode=test&task=tickets&search=pnrdesk", staff);
  expect(result.status).toBe(200);
  expect((await result.json()).rows).toMatchObject([{ id: booking.id, document: null }]);
  const detail = (await (await request(path, staff)).json());
  expect(detail.booking).not.toHaveProperty("travellers");
  expect(detail.booking).not.toHaveProperty("amountKobo");
  expect((await request(path + "/send-documents", staff, {})).status).toBe(403);
  expect((await request(path + "/finance", staff, { action: "refresh", revision: 0 })).status).toBe(403);
  const claims = await Promise.all([request(path + "/case", staff, { action: "claim", revision: 0 }), request(path + "/case", "super", { action: "claim", revision: 0 })]);
  expect(claims.map((response) => response.status).sort()).toEqual([200, 409]);
  const proposal = { stage: "proposed", revision: 1, kind: "cancellation", fee: 0, refund: 80, currency: "GBP", note: "Supplier terms verified" };
  expect((await request(path + "/service", "super", proposal)).status).toBe(200);
  expect((await request(path + "/service", "super", { stage: "approved", revision: 1, note: "Approved", customerApproved: true })).status).toBe(409);
  expect((await request(path + "/service", "super", { stage: "approved", revision: 2, note: "Approved", customerApproved: true })).status).toBe(200);
  expect((await request(path + "/service", "super", { stage: "supplier_submitted", revision: 3, note: "Submitted", supplierReference: "CASE-5" })).status).toBe(200);
  gatewayPatch = { fees: 50000 };
  expect((await request(path + "/finance", "super", { action: "supplier_cost", revision: 4, supplierKobo: 9000000, invoice: "SUP-99" })).status).toBe(200);
  const fallback = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.paystack.co" && url.pathname === "/refund/99") return Response.json({ status: true, data: {
      id: 99, domain: "test", status: "processed", currency: "NGN", amount: 100000, transaction: { id: 101 },
    } });
    if (url.hostname === "api.paystack.co" && url.pathname === "/settlement") return Response.json({ status: true, data: [
      { id: 88, domain: "test", status: "success", currency: "NGN", settlement_date: "2026-11-24T00:00:00Z" },
    ] });
    if (url.hostname === "api.paystack.co" && url.pathname === "/settlement/88/transactions") return Response.json({ status: true, data: [
      { id: 101, reference: booking.reference },
    ] });
    return fallback(input, init);
  });
  expect((await request(path + "/finance", "super", { action: "refund", revision: 5, refundId: "99" })).status).toBe(200);
  expect((await request(path + "/finance", "super", { action: "refund", revision: 6, refundId: "99" })).status).toBe(200);
  expect((await request(path + "/finance", "super", { action: "settlement", revision: 7, settlementId: "88", date: "2026-11-24" })).status).toBe(200);
  expect((await (await request(path, "super")).json()).case.finance).toMatchObject({
    marginKobo: 850000, refundedKobo: 100000, feesKobo: 50000, settlement: { id: "88" },
  });
  await module.db.update(module.otaBookingsTable).set({ paidPaymentReference: "part-two" }).where(eq(module.otaBookingsTable.id, booking.id));
  expect((await request(path + "/finance", "super", { action: "refresh", revision: 8 })).status).toBe(200);
  const finance = (await (await request(path, "super")).json()).case.finance;
  expect(finance).toMatchObject({ refundedKobo: 0, refunds: [], supplierInvoice: "SUP-99" });
  expect(finance).not.toHaveProperty("settlement");
  expect((await request(`/bookings/${booking.id}/service-request`, "user", { message: "Please help change my trip." })).status).toBe(200);
  expect((await request(path + "/case", "super", { action: "resolve", revision: 9, note: "Internal handling completed", customerMessage: "We reviewed your request and contacted you." })).status).toBe(200);
  const resolved = (await (await request(path, "super")).json());
  expect(resolved.booking.serviceRequest).toBeNull();
  const timeline = (await (await request(`/bookings/${booking.id}/timeline`, "user")).json()).events;
  expect(timeline.some((item: any) => item.response === "We reviewed your request and contacted you.")).toBe(true);
  expect(JSON.stringify(timeline)).not.toContain("Internal handling completed");
  expect((await request(path + "/service", "super", { ...proposal, revision: 10, kind: "change" })).status).toBe(200);
  // A sandbox booking cannot send documents to the live email address.
  expect((await request(path + "/send-documents", "super", {})).status).toBe(409);
  await module.db.update(module.otaBookingsTable).set({ mode: "live" }).where(eq(module.otaBookingsTable.id, booking.id));
  const { sendEmail } = await import("../src/utils/email");
  vi.mocked(sendEmail).mockClear();
  await module.db.update(module.otaBookingsTable).set({ providerResult: { itineraryReview: true } }).where(eq(module.otaBookingsTable.id, booking.id));
  expect((await request(path + "/send-documents", "super", {})).status).toBe(409);
  expect(sendEmail).not.toHaveBeenCalled();
  await module.db.update(module.otaBookingsTable).set({ providerResult: { booking_reference: "PNRDESK" } }).where(eq(module.otaBookingsTable.id, booking.id));
  const delivery = () => module.db.query.otaDeskTable.findFirst({where: eq(module.otaDeskTable.bookingId, booking.id)});
  const sentEvents = async () => (await module.db.query.otaEventsTable.findMany({
    where: eq(module.otaEventsTable.bookingId, booking.id),
  })).filter(event => event.action === "desk_document_link_sent");
  vi.mocked(sendEmail).mockResolvedValueOnce(false);
  expect((await request(path + "/send-documents", "super", {})).status).toBe(502);
  expect((await delivery())?.documentSentAt).toBeNull();
  expect(await sentEvents()).toHaveLength(0);
  expect((await request(path + "/send-documents", "super", {})).status).toBe(409);
  await module.db.update(module.otaDeskTable).set({ documentAttemptAt: new Date(Date.now() - 360000) })
    .where(eq(module.otaDeskTable.bookingId, booking.id));
  vi.mocked(sendEmail).mockClear();
  const mails = await Promise.all([request(path + "/send-documents", "super", {}), request(path + "/send-documents", "super", {})]);
  expect(mails.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(sendEmail).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendEmail).mock.calls[0][0].text).toContain(`/travel/bookings/${booking.id}`);
  expect((await delivery())?.documentSentAt).toBeInstanceOf(Date);
  expect(await sentEvents()).toMatchObject([{ actor: "super" }]);
});

describe("Nuitee hotel checkout", () => {
  function date(days: number) {
    return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  }
  const checkin = date(20);
  const checkout = date(22);
  const rates = [1, 2].map((occupancyNumber) => ({
    occupancyNumber,
    name: "Double room",
    boardName: "Breakfast",
    paymentTypes: ["NUITEE_PAY"],
    retailRate: {
      taxesAndFees: [
        {
          included: false,
          amount: 10,
          currency: "USD",
          description: "Resort fee",
        },
      ],
    },
    cancellationPolicies: {
      refundableTag: "RFN",
      cancelPolicyInfos: [
        {
          cancelTime: checkin + " 10:00:00",
          amount: 50,
          currency: "USD",
          timezone: "GMT",
        },
      ],
    },
  }));
  const prebook = {
    hotelId: "lp123",
    prebookId: "test_prehotel",
    checkin,
    checkout,
    price: 100,
    currency: "USD",
    roomTypes: [{ rates }],
    suggestedSellingPrice: { amount: 120, currency: "USD" },
  };

  async function setup() {
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig(
      {
        salesEnabled: false,
        hotelsEnabled: false,
        nuiteeHotelsEnabled: true,
        nuiteeSalesEnabled: true,
        nuiteeTestToken: "sand_testfixture",
        rates: { NGN: 1, GBP: 1000, USD: 1000 },
        nuiteeMarkupPercent: 10,
      },
      "super",
    );
    const fallback = globalThis.fetch;
    let upstream: any;
    const state = {
      orders: 0,
      loseResponse: false,
      quoteChanged: false,
      noAvailability: false,
      nextPrebook: 0,
      concurrentRevision: false,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (
          !["api.liteapi.travel", "book.liteapi.travel"].includes(url.hostname)
        )
          return fallback(input, init);
        expect(new Headers(init?.headers).get("x-api-key")).toBe(
          "sand_testfixture",
        );
        switch (url.pathname) {
          case "/v3.0/data/hotel":
            expect(url.searchParams.get("hotelId")).toBe("lp123");
            return Response.json({
              data: { id: "lp123", hotelDescription: "Close to the marina." },
            });
          case "/v3.0/hotels/rates": {
            const query = JSON.parse(String(init?.body));
            expect(query.occupancies).toEqual([
              { adults: 2, children: [4] },
              { adults: 1, children: [] },
            ]);
            expect(query.guestNationality).toBe("NG");
            if (state.noAvailability)
              return Response.json({ error: { code: 2001 } });
            return Response.json({
              sandbox: true,
              hotels: [
                {
                  id: "lp123",
                  name: "Marina Suites",
                  address: "Marina Road",
                  rating: 4,
                },
              ],
              data: [
                {
                  hotelId: "lp123",
                  roomTypes: [
                    {
                      offerId: "supplier_rate",
                      rates,
                      offerRetailRate: { amount: 100, currency: "USD" },
                      suggestedSellingPrice: { amount: 120, currency: "USD" },
                    },
                  ],
                },
              ],
            });
          }
          case "/v3.0/rates/prebook":
            expect(JSON.parse(String(init?.body))).toEqual({
              offerId: "supplier_rate",
              usePaymentSdk: false,
            });
            return Response.json({
              data: {
                ...prebook,
                prebookId: `test_prehotel_${++state.nextPrebook}`,
              },
            });
          case "/v3.0/prebooks/test_prehotel_1":
          case "/v3.0/prebooks/test_prehotel_2":
            return Response.json({
              data: {
                ...prebook,
                prebookId: url.pathname.split("/").at(-1),
                price: state.quoteChanged ? 101 : 100,
              },
            });
          case "/v3.0/rates/book": {
            state.orders++;
            const order = JSON.parse(String(init?.body));
            expect(order.clientReference).toBe(booking.reference);
            expect(order.payment).toEqual({ method: "ACC_CREDIT_CARD" });
            expect(order.guests.map((g: any) => g.occupancyNumber)).toEqual([
              1, 2,
            ]);
            upstream = {
              ...prebook,
              prebookId: order.prebookId,
              bookingId: "test_booking_nuitee",
              clientReference: order.clientReference,
              status: "CONFIRMED",
              hotelConfirmationCode: "HOTEL123",
              sandbox: 1,
            };
            if (state.concurrentRevision)
              await module.db
                .update(module.otaBookingsTable)
                .set({
                  revision: sql`${module.otaBookingsTable.revision} + 1`,
                  serviceRequest: "Please confirm the check-in time.",
                })
                .where(eq(module.otaBookingsTable.id, booking.id));
            if (state.loseResponse) throw new Error("Connection lost");
            return Response.json({ data: upstream });
          }
          case "/v3.0/bookings":
            expect(url.searchParams.get("clientReference")).toBe(
              booking.reference,
            );
            return Response.json({ data: upstream ? [upstream] : [] });
          case "/v3.0/bookings/test_booking_nuitee":
            return Response.json({ data: upstream });
          default:
            throw new Error("Unexpected Nuitee request");
        }
      }),
    );
    return state;
  }

  const search = () =>
    request("/hotels/search", undefined, {
      latitude: 6.45,
      longitude: 3.4,
      rooms: 2,
      adults: 3,
      childAges: [4],
      checkIn: checkin,
      checkOut: checkout,
    });
  async function prepare() {
    const result = (await (await search()).json()).results[0];
    expect(result.accommodation.name).toBe("Marina Suites");
    const rooms = (
      await (await request(`/hotels/rates/${result.id}`, undefined, {})).json()
    ).result.accommodation.rooms;
    const rate = rooms[0].rates[0];
    expect(rate.conditions).toContainEqual({
      title: "Pay at the property",
      description: "Resort fee · USD 10",
    });
    expect(rate.conditions).toContainEqual({
      title: "Cancellation fee",
      description: `Room 2 · From ${checkin} 10:00:00 (GMT) · USD 50`,
    });
    const res = await request("/hotels/quotes", "user", { rateId: rate.id });
    expect(res.status).toBe(200);
    return res.json();
  }

  async function createHotel(quote: any, totalKobo: number, changes = {}) {
    return request("/bookings", "user", {
      kind: "hotel",
      offerId: quote.id,
      expectedTotalKobo: totalKobo,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [
        { given_name: "Room", family_name: "One" },
        { given_name: "Room", family_name: "Two" },
      ],
      ...changes,
    });
  }

  it("advertises N hotel sales on web only, independently from flight visibility", async () => {
    await setup();
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig({ flightsPublicStatus: "disabled" }, "super");
    expect((await (await request("/capabilities")).json()).features)
      .toMatchObject({ flightSearch: false, hotelSearch: true, onlineCheckout: true });
    expect((await (await nativeRequest("/capabilities")).json()).features)
      .toMatchObject({ flightSearch: false, hotelSearch: false, onlineCheckout: false });
    await saveOtaConfig({ nuiteeSalesEnabled: false }, "super");
    expect((await (await request("/capabilities")).json()).features)
      .toMatchObject({ hotelSearch: true, onlineCheckout: false });
  });

  it("binds the prebook to its owner and sends just one supplier purchase after verified payment", async () => {
    const state = await setup();
    const { quote, pricing } = await prepare();
    const duplicateQuote = (await prepare()).quote;
    expect(duplicateQuote.id).not.toBe(quote.id);
    expect(pricing).toMatchObject({
      supplierKobo: 10000000,
      markupKobo: 2000000,
      totalKobo: 12000000,
    });
    expect((await request(`/hotels/quotes/${quote.id}`, "other")).status).toBe(
      404,
    );
    const checkouts = await Promise.all([
      createHotel(quote, pricing.totalKobo),
      createHotel(duplicateQuote, pricing.totalKobo),
    ]);
    expect(checkouts.map((item) => item.status)).toEqual([201, 201]);
    const [first, duplicate] = await Promise.all(
      checkouts.map((item) => item.json()),
    );
    booking = first.booking;
    expect(duplicate.booking.id).toBe(booking.id);
    expect(booking.providerOfferId).toBeNull();
    expect(booking.checkoutKey).toBeUndefined();
    expect(booking.offer.nuiteeStay).toBeUndefined();
    expect(state.orders).toBe(0);
    expect(
      (await request(`/bookings/${booking.id}/pay`, "user", {})).status,
    ).toBe(200);
    amount = pricing.totalKobo;
    state.concurrentRevision = true;
    await Promise.all([
      request(`/bookings/${booking.id}/complete`, "user", {}),
      request(`/bookings/${booking.id}/complete`, "user", {}),
    ]);
    expect(state.orders).toBe(1);
    const result = await request(`/bookings/${booking.id}`, "user");
    expect((await result.json()).booking).toMatchObject({
      status: "confirmed",
      supplier: "nuitee",
      providerResult: { booking_reference: "HOTEL123" },
    });
    const { sendEmail } = await import("../src/utils/email");
    vi.mocked(sendEmail).mockClear();
    await (await import("../src/services/ota/maintenance")).maintainOta();
    expect(vi.mocked(sendEmail).mock.calls[0]?.[0].text).toContain(
      "Supplier reference: HOTEL123",
    );
  });

  it("updates an unpaid hotel draft in place and rejects stale edits", async () => {
    await setup();
    const { quote, pricing } = await prepare();
    booking = (await (await createHotel(quote, pricing.totalKobo)).json())
      .booking;
    expect(booking.editableOfferId).toBe(quote.id);
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig({ nuiteeMarkupPercent: 30 }, "super");
    const edit = {
      editBookingId: booking.id,
      editRevision: booking.revision,
      contact: { ...booking.contact, email: "corrected@example.test" },
      travellers: [
        { given_name: "Corrected", family_name: "One" },
        booking.travellers[1],
      ],
    };
    const response = await createHotel(quote, 13000000, edit);
    expect(response.status).toBe(201);
    const updated = (await response.json()).booking;
    expect(updated).toMatchObject({
      id: booking.id,
      reference: booking.reference,
      amountKobo: 13000000,
      contact: { email: "corrected@example.test" },
    });
    expect(await module.db.select().from(module.otaBookingsTable)).toHaveLength(
      1,
    );
    const stale = await createHotel(quote, 13000000, {
      ...edit,
      contact: { ...edit.contact, email: "stale@example.test" },
    });
    expect(stale.status).toBe(409);
  });

  it("initializes Paystack once and keeps the URL through an unrelated booking update", async () => {
    await setup();
    const { quote, pricing } = await prepare();
    booking = (await (await createHotel(quote, pricing.totalKobo)).json())
      .booking;
    const path = `/bookings/${booking.id}/pay`;
    const previousFetch = globalThis.fetch;
    let calls = 0;
    let signalStart!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStart = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith("api.paystack.co/transaction/initialize")) {
        calls++;
        signalStart();
        await blocked;
      }
      return previousFetch(input, init);
    });
    const first = request(path, "user", {});
    try {
      await started;
      expect((await request(path, "user", {})).status).toBe(409);
      expect(
        (
          await createHotel(quote, pricing.totalKobo, {
            editBookingId: booking.id,
            editRevision: booking.revision,
            contact: { ...booking.contact, email: "too-late@example.test" },
          })
        ).status,
      ).toBe(409);
      await module.db
        .update(module.otaBookingsTable)
        .set({ revision: sql`${module.otaBookingsTable.revision} + 1` })
        .where(eq(module.otaBookingsTable.id, booking.id));
    } finally {
      finish();
    }
    const result = await first;
    expect(result.status).toBe(200);
    const link = (await result.json()).authorizationUrl;
    gatewayPatch = { status: "abandoned", amount: pricing.totalKobo };
    expect(
      (await (await request(path, "user", {})).json()).authorizationUrl,
    ).toBe(link);
    expect(calls).toBe(1);
  });

  it("includes Raudah Travels & Tours merchant and booking custom_fields when initializing OTA Paystack checkout", async () => {
    await setup();
    const { quote, pricing } = await prepare();
    booking = (await (await createHotel(quote, pricing.totalKobo)).json())
      .booking;
    const previousFetch = globalThis.fetch;
    let initPayload: any = null;
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith("api.paystack.co/transaction/initialize")) {
        initPayload = JSON.parse(String(init?.body || "{}"));
      }
      return previousFetch(input, init);
    });
    const res = await request(`/bookings/${booking.id}/pay`, "user", {});
    expect(res.status).toBe(200);
    expect(initPayload?.metadata).toMatchObject({
      otaBookingId: booking.id,
      type: "ota_booking",
      merchantName: "Raudah Travels & Tours",
    });
    expect(initPayload?.metadata).not.toHaveProperty("bookingId");
    expect(initPayload?.metadata?.custom_fields).toEqual(
      expect.arrayContaining([
        {
          display_name: "Merchant",
          variable_name: "merchant_name",
          value: "Raudah Travels & Tours",
        },
        {
          display_name: "Booking Reference",
          variable_name: "booking_reference",
          value: booking.reference,
        },
        {
          display_name: "Service",
          variable_name: "service_type",
          value: "Hotel Booking",
        },
      ]),
    );
  });

  it("treats HTTP 200 no-availability correctly and blocks changed prebook totals", async () => {
    const state = await setup();
    state.noAvailability = true;
    expect(await (await search()).json()).toEqual({ results: [] });
    state.noAvailability = false;
    const { quote, pricing } = await prepare();
    state.quoteChanged = true;
    expect((await createHotel(quote, pricing.totalKobo)).status).toBe(409);
    expect(state.orders).toBe(0);
  });

  it("recovers an ambiguous booking by the original client reference without a second purchase", async () => {
    const state = await setup();
    const { quote, pricing } = await prepare();
    booking = (await (await createHotel(quote, pricing.totalKobo)).json())
      .booking;
    amount = pricing.totalKobo;
    state.loseResponse = true;
    const path = `/bookings/${booking.id}`;
    const uncertain = await request(path + "/complete", "user", {});
    expect((await uncertain.json()).booking.status).toBe("requires_review");
    const refreshed = await request(path + "/refresh", "user", {});
    expect((await refreshed.json()).booking.status).toBe("confirmed");
    expect(state.orders).toBe(1);
  });
});

it.each([
  { trip: "one-way", multiCity: false },
  { trip: "multi-city", multiCity: true },
])("runs N $trip checkout through Paystack and the account card with one order for repeated submissions", async ({ multiCity }) => {
  const date = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  const secondDate = new Date(Date.now() + 23 * 86400000).toISOString().slice(0, 10);
  const legs = [{ origin: "LOS", destination: "ABV", departureDate: date }];
  if (multiCity) legs.push({ origin: "ABV", destination: "KAN", departureDate: secondDate });
  const currency = multiCity ? "GBP" : "USD";
  const fare = {
    offerId: "n-flight-offer",
    expiration: new Date(Date.now() + 600_000).toISOString(),
    pricing: { display: { total: 100, currency } },
  };
  const journey = {
    journeyKey: "flight-1",
    segments: legs.map((leg, index) => ({
      originCode: leg.origin,
      destinationCode: leg.destination,
      direction: "OUTBOUND",
      ...(multiCity ? { legIndex: index } : {}),
      departureTime: leg.departureDate + "T08:00:00",
      arrivalTime: leg.departureDate + "T09:10:00",
      carrier: { marketingCode: "P4", marketingName: "Air Peace" },
      flight: { marketingNumber: "7001" },
    })),
  };
  let prebookReadPrice = 100, prebookDisplayPrice = 100;
  let prebookMissing = false;
  let pendingPrebook: Promise<void> | undefined;
  const { workers } = await import("../src/services/workerActivity");
  const wakeForClaim = vi.spyOn(workers, "wakeMaintenance");
  let searchJourney = journey;
  let prebooks = 0;
  let updatedJourney = journey;
  let purchases = 0;
  let paymentSessions = 0;
  let searchedLegs: unknown;
  const fallback = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "api.liteapi.travel") {
      if (url.hostname === "api.paystack.co" && url.pathname === "/transaction/initialize") paymentSessions++;
      return fallback(input, init);
    }
    expect(new Headers(init?.headers).get("X-API-Key")).toBe(
      "sand_testfixture",
    );
    const data = (record: unknown) => Response.json({ data: [record] });
    const prebook = {
      price: multiCity ? fare.pricing.display.total : fare.pricing.display.total - 0.01,
      currency,
      booking: { journey: { ...searchJourney, pricing: fare.pricing } },
    };
    switch (url.pathname) {
      case "/v3.0/flights/rates":
        searchedLegs = JSON.parse(String(init?.body)).legs;
        return data({ journeys: [{ ...searchJourney, offers: [fare] }] });
      case "/v3.0/flights/verify":
        return data({ journey: { ...searchJourney, ...fare } });
      case "/v3.0/flights/prebooks":
        if (prebooks === 0) expect(wakeForClaim).toHaveBeenCalled();
        if (pendingPrebook) await pendingPrebook;
        return data({
          ...prebook,
          prebookId: `019d0674-834d-7db7-9c8b-93fe8e46e7b${++prebooks}`,
          paymentTypes: ["ACC_CREDIT_CARD"],
        });
      case "/v3.0/flights/bookings":
        purchases++;
        expect(JSON.parse(String(init?.body))).toMatchObject({
          payment: { method: "ACC_CREDIT_CARD" },
          customTags: { RAUDAH_BOOKING: booking.id },
        });
        return data({
          booking: {
            journey,
            status: "PENDING_CONFIRMATION",
            bookingId: "n-flight-1",
            customTags: { RAUDAH_BOOKING: booking.id },
          },
        });
      case "/v3.0/flights/bookings/n-flight-1":
        return data({
          booking: {
            journey: updatedJourney,
            status: "CONFIRMED",
            bookingId: "n-flight-1",
            bookingRef: "TICKETED",
            payment: { amount: prebookReadPrice, currency },
            customTags: { RAUDAH_BOOKING: booking.id },
          },
        });
      default:
        if (url.pathname.startsWith("/v3.0/flights/prebooks/")) {
          if (prebookMissing) return Response.json({ error: { message: "Prebook not found" } }, { status: 404 });
          return data({
            ...prebook,
            price: prebookReadPrice,
            booking: { journey: { ...journey, pricing: { display: { total: prebookDisplayPrice, currency } } } },
            prebookId: url.pathname.split("/").at(-1),
          });
        }
        throw new Error("Unexpected N flight request");
    }
  });
  const { saveOtaConfig } = await import("../src/services/ota/config");
  await saveOtaConfig(
    {
      primaryFlightsEnabled: false,
      bilalFlightsEnabled: false,
      hotelsEnabled: false,
      salesEnabled: false,
      nuiteeFlightsEnabled: true,
      nuiteeFlightSalesEnabled: true,
      nuiteeTestToken: "sand_testfixture",
      rates: { NGN: 1, GBP: 1000, USD: 1000 },
    },
    "super",
  );
  const search = await request("/flights/search", undefined, {
    ...(multiCity ? { legs } : legs[0]),
    adults: 1,
    childAges: [],
    cabinClass: "economy",
  });
  expect(search.status).toBe(200);
  const { offers: [offer] } = await search.json();
  expect(searchedLegs).toEqual(legs.map(({ origin, destination, departureDate }) => ({
    origin, destination, date: departureDate,
  })));
  const payload = {
    kind: "flight",
    offerId: offer.id,
    expectedTotalKobo: offer.pricing.totalKobo,
    acceptedTerms: true,
    contact: {
      email: "user@example.test",
      phone: "+2348012345678",
      phoneCountryCode: "234",
    },
    travellers: [
      {
        id: "pas_1",
        given_name: "Test",
        family_name: "Traveller",
        born_on: "1990-01-01",
        title: "mr",
        gender: "m",
        nationality: "NG",
        email: "user@example.test",
        phone_number: "+2348012345678",
      },
    ],
  };
  wakeForClaim.mockClear();
  const created = await Promise.all([
    request("/bookings", "user", payload),
    request("/bookings", "user", payload),
  ]);
  expect(created.map((result) => result.status)).toEqual([201, 201]);
  const [first, repeat] = await Promise.all(
    created.map((result) => result.json()),
  );
  booking = first.booking;
  expect(repeat.booking.id).toBe(booking.id);
  expect(prebooks).toBe(1);
  wakeForClaim.mockRestore();
  expect(booking.offer.slices).toHaveLength(legs.length);
  expect(booking.offer.checkoutSelectionId).toBeUndefined();
  const corrected = await request("/bookings", "user", {
    ...payload,
    editBookingId: booking.id,
    editRevision: booking.revision,
    travellers: [{ ...payload.travellers[0], given_name: "Corrected" }],
  });
  expect(corrected.status).toBe(201);
  const { booking: edited } = await corrected.json();
  expect(edited).toMatchObject({
    id: booking.id,
    reference: booking.reference,
    travellers: [{ given_name: "Corrected" }],
  });
  expect(await module.db.select().from(module.otaBookingsTable)).toHaveLength(
    1,
  );
  const path = `/bookings/${booking.id}`;
  let payable = edited.amountKobo;
  if (multiCity) {
    const previous = (await module.db.query.otaBookingsTable.findFirst())!;
    await module.db.update(module.otaBookingsTable).set({
      expiresAt: new Date(Date.now() - 1000),
      offer: { ...(previous.offer as object), cabin_class: undefined },
    })
      .where(eq(module.otaBookingsTable.id, booking.id));
    expect((await request(path + "/pay", "user", {})).status).toBe(409);
    const cabin = { cabinClass: "economy" };
    expect((await request(path + "/flight-fare", "other", cabin)).status).toBe(404);
    expect((await request(path + "/flight-fare", "user", {})).status).toBe(400);
    searchJourney = { ...journey, segments: journey.segments.map((segment) => ({
      ...segment, flight: { marketingNumber: "7002" },
    })) };
    expect((await request(path + "/flight-fare", "user", cabin)).status).toBe(409);
    searchJourney = journey;
    fare.offerId = "current-n-flight-offer";
    fare.pricing.display.total = 115;
    prebookReadPrice = prebookDisplayPrice = 115;
    const recovered = await request(path + "/flight-fare", "user", cabin);
    expect(recovered.status).toBe(200);
    const quote = await recovered.json();
    expect(quote.revision).toBe(edited.revision);
    expect(quote.pricing.totalKobo).toBeGreaterThan(payable);
    expect(searchedLegs).toEqual(legs.map(({ origin, destination, departureDate }) => ({
      origin, destination, date: departureDate,
    })));
    const accept = {
      ...payload, editBookingId: booking.id, editRevision: quote.revision,
      refreshFlightFare: true, offerId: quote.offer.id, travellers: edited.travellers,
      expectedTotalKobo: quote.pricing.totalKobo,
    };
    expect((await request("/bookings", "user", { ...accept, expectedTotalKobo: payable })).status).toBe(409);
    expect((await request("/bookings", "user", { ...accept, travellers: payload.travellers })).status).toBe(409);
    expect(paymentSessions).toBe(0);
    // A concurrent pay for the old draft must be blocked even when the old fare still verifies.
    await module.db.update(module.otaBookingsTable).set({ expiresAt: previous.expiresAt })
      .where(eq(module.otaBookingsTable.id, booking.id));
    prebookReadPrice = prebookDisplayPrice = 100;
    let releasePrebook!: () => void;
    pendingPrebook = new Promise<void>((resolve) => { releasePrebook = resolve; });
    const count = prebooks;
    const saving = Promise.all([
      request("/bookings", "user", accept),
      request("/bookings", "user", accept),
    ]);
    try {
      await vi.waitFor(async () => expect((await module.db.query.otaBookingsTable.findFirst())!.checkoutEditClaim).toBeTruthy());
      expect((await request(path + "/pay", "user", {})).status).toBe(409);
      expect(paymentSessions).toBe(0);
    } finally {
      prebookReadPrice = prebookDisplayPrice = 115;
      releasePrebook();
    }
    const saved = await saving;
    expect(saved.some((result) => result.status === 201)).toBe(true);
    expect(saved.every((result) => [201, 409].includes(result.status))).toBe(true);
    const updated = (await (await request(path, "user")).json()).booking;
    expect(updated).toMatchObject({
      id: booking.id, reference: booking.reference, travellers: edited.travellers,
      amountKobo: quote.pricing.totalKobo, revision: edited.revision + 1,
    });
    expect(prebooks).toBe(count + 1);
    payable = updated.amountKobo;
  } else {
    prebookMissing = true;
    const missing = await request(path + "/pay", "user", {});
    expect(missing.status).toBe(409);
    expect((await missing.json()).code).toBe("flight_offer_unavailable");
    prebookMissing = false;
    for (const [returned, displayed] of [[100.01, 100], [99.99, 100.01], [99.98, 100]]) {
      prebookReadPrice = returned;
      prebookDisplayPrice = displayed;
      const blocked = await request(path + "/pay", "user", {});
      expect(blocked.status).toBe(409);
      expect((await blocked.json()).code).toBe("flight_fare_changed");
      expect(await module.db.query.otaBookingsTable.findFirst()).toMatchObject({
        authorizationUrl: null, paymentInitializationAt: null, paidAt: null,
      });
    }
    prebookReadPrice = 99.99;
    prebookDisplayPrice = 100;
  }
  const payments = await Promise.all([
    request(path + "/pay", "user", {}), request(path + "/pay", "user", {}),
  ]);
  expect(payments.some((result) => result.status === 200)).toBe(true);
  expect(paymentSessions).toBe(1);
  expect((await request(path + "/flight-fare", "user", {})).status).toBe(409);
  expect(purchases).toBe(0);
  amount = payable - 1;
  expect((await request(path + "/complete", "user", {})).status).toBe(409);
  expect(purchases).toBe(0);
  amount = payable;
  await Promise.all([
    request(path + "/complete", "user", {}),
    request(path + "/complete", "user", {}),
  ]);
  expect(purchases).toBe(1);
  expect((await (await request(path, "user")).json()).booking.status).toBe(
    "processing",
  );
  const confirmedBooking = (await (await request(path + "/refresh", "user", {})).json()).booking;
  expect(confirmedBooking).toMatchObject({
    status: "confirmed",
    providerResult: { booking_reference: "TICKETED" },
  });
  expect((await (await request(path + "/refresh", "user", {})).json()).booking).toMatchObject({
    revision: confirmedBooking.revision, updatedAt: confirmedBooking.updatedAt,
  });
  const { sendEmail } = await import("../src/utils/email");
  vi.mocked(sendEmail).mockClear();
  await (await import("../src/services/ota/maintenance")).maintainOta();
  expect(vi.mocked(sendEmail).mock.calls[0]?.[0].text).toContain(
    `LOS ${date}T08:00:00 → ABV ${date}T09:10:00`,
  );
  if (multiCity) {
    expect(vi.mocked(sendEmail).mock.calls[0]?.[0].text).toContain(
      `ABV ${secondDate}T08:00:00 → KAN ${secondDate}T09:10:00`,
    );
  }
  updatedJourney = { ...journey, journeyKey: "flight-1-rescheduled", segments: journey.segments.map((segment) => ({
    ...segment, departureTime: segment.departureTime.replace("08:00", "10:00"),
    arrivalTime: segment.arrivalTime.replace("09:10", "11:10"),
  })) };
  const changed = await request(path + "/refresh", "user", {});
  expect(changed.status).toBe(200);
  expect((await changed.json()).booking.providerResult.slices[0].segments[0].departing_at).toContain("10:00");
  expect(await module.db.query.otaEventsTable.findMany({
    where: eq(module.otaEventsTable.action, "itinerary_changed"),
  })).toHaveLength(1);

  updatedJourney = { ...updatedJourney, journeyKey: "flight-1-unverified-update", segments: [] };
  const unresolved = (await (await request(path + "/refresh", "user", {})).json()).booking;
  expect(unresolved.providerResult.itineraryReview).toBe(true);
  vi.mocked(sendEmail).mockClear();
  await (await import("../src/services/ota/maintenance")).maintainOta();
  const notice = vi.mocked(sendEmail).mock.calls[0]?.[0].text;
  expect(notice).toContain("confirm your latest flight schedule");
  expect(notice).not.toContain("T10:00");

});

async function create(native = false, expectedTotalKobo = 10000000) {
  const response = await (native ? nativeRequest : request)(
    "/bookings",
    "user",
    {
      kind: "flight",
      offerId: "off_test",
      expectedTotalKobo,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [
        {
          id: "pas_test",
          given_name: "Test",
          family_name: "User",
          born_on: "1990-01-01",
          title: "mr",
          gender: "m",
          email: "user@example.test",
          phone_number: "+2348012345678",
        },
      ],
    },
  );
  expect(response.status).toBe(201);
  booking = (await response.json()).booking;
  return booking;
}
async function nativeRequest(
  path: string,
  user?: string,
  body?: unknown,
  key?: string,
) {
  return httpFetch(`${baseUrl}/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(user ? { "x-test-user": user } : {}),
      ...(key ? { "X-OTA-API-Key": key } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
describe("OTA native contract and integration keys", () => {
  it("provides the complete developer kit only to super admins", async () => {
    expect(
      (await request("/admin/developer/downloads/postman-collection")).status,
    ).toBe(401);
    expect(
      (await request("/admin/developer/downloads/postman-collection", "admin"))
        .status,
    ).toBe(403);
    for (const asset of [
      "postman-collection",
      "postman-environment",
      "flyraudah-client.ts",
      "flyraudah-api.d.ts",
      "README.md",
    ]) {
      const response = await request(
        `/admin/developer/downloads/${asset}`,
        "super",
      );
      expect(response.status, asset).toBe(200);
      expect(response.headers.get("content-disposition")).toContain(
        "attachment;",
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect((await response.text()).length).toBeGreaterThan(100);
    }
    expect(
      (await request("/admin/developer/downloads/package.json", "super"))
        .status,
    ).toBe(404);
    expect(
      (
        await nativeRequest(
          "/admin/developer/downloads/postman-collection",
          "super",
        )
      ).status,
    ).toBe(404);
  });
  it("rolls back a support message if its durable audit cannot be saved", async () => {
    await create();
    await module.db.execute(
      sql`ALTER TABLE ota_events ADD CONSTRAINT ota_test_reject_service CHECK (action <> 'service_requested')`,
    );
    try {
      const response = await nativeRequest(
        `/bookings/${booking.id}/service-request`,
        "user",
        { message: "Please help me change my departure date." },
      );
      expect(response.status).toBe(503);
      const row = await module.db.query.otaBookingsTable.findFirst({
        where: eq(module.otaBookingsTable.id, booking.id),
      });
      expect(row?.serviceRequest).toBeNull();
      expect(row?.revision).toBe(booking.revision);
    } finally {
      await module.db.execute(
        sql`ALTER TABLE ota_events DROP CONSTRAINT ota_test_reject_service`,
      );
    }
  });
  it("protects and validates header settings and saves concurrent first writes", async () => {
    const url = `${baseUrl.replace(/\/ota$/, "")}/admin/settings/landing_hero`;
    const save = (value: unknown, user?: string) =>
      httpFetch(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          ...(user ? { "x-test-user": user } : {}),
        },
        body: JSON.stringify({ value }),
      });
    expect(
      (await save({ slideshowEnabled: true, aircraftEnabled: false })).status,
    ).toBe(401);
    expect(
      (await save({ slideshowEnabled: true, aircraftEnabled: false }, "user"))
        .status,
    ).toBe(403);
    for (const value of [
      null,
      {},
      { slideshowEnabled: "false", aircraftEnabled: true },
      { slideshowEnabled: true, aircraftEnabled: false, extra: true },
    ])
      expect((await save(value, "super")).status).toBe(400);
    const writes = await Promise.all([
      save({ slideshowEnabled: false, aircraftEnabled: true }, "admin"),
      save({ slideshowEnabled: true, aircraftEnabled: false }, "super"),
    ]);
    expect(writes.map((response) => response.status)).toEqual([200, 200]);
    const rows = await module.db
      .select()
      .from(module.siteSettingsTable)
      .where(eq(module.siteSettingsTable.key, "landing_hero"));
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toMatchObject({
      slideshowEnabled: expect.any(Boolean),
      aircraftEnabled: expect.any(Boolean),
    });
  });
  it("rejects null quote/support input with 400 rather than reporting an outage", async () => {
    const quote = await nativeRequest("/hotels/quotes", "user", null);
    expect(quote.status).toBe(400);
    await create();
    const support = await nativeRequest(
      `/bookings/${booking.id}/service-request`,
      "user",
      null,
    );
    expect(support.status).toBe(400);
  });
  it("distinguishes database outages from a missing key migration", async () => {
    const spy = vi
      .spyOn(module.db, "execute")
      .mockRejectedValueOnce(new Error("database connection interrupted"));
    try {
      const response = await request("/admin/developer/keys", "super");
      expect(response.status).toBe(503);
      expect((await response.json()).error).toBe(
        "Integration key storage is temporarily unavailable",
      );
    } finally {
      spy.mockRestore();
    }
  });
  it("validates real v1 discovery and search responses against OpenAPI", async () => {
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const later = new Date(Date.now() + 3 * 86400000)
      .toISOString()
      .slice(0, 10);
    for (const [path, template, body, user] of [
      ["/config", "/config"],
      ["/capabilities", "/capabilities"],
      ["/exchange-rates", "/exchange-rates"],
      ["/places?q=Lagos", "/places"],
      [
        "/flights/search",
        "/flights/search",
        {
          origin: "LOS",
          destination: "JED",
          departureDate: tomorrow,
          adults: 1,
        },
      ],
      ["/flights/offers/off_test", "/flights/offers/{id}"],
      [
        "/hotels/search",
        "/hotels/search",
        {
          latitude: 21.42,
          longitude: 39.82,
          checkIn: tomorrow,
          checkOut: later,
          rooms: 1,
          adults: 1,
        },
      ],
      ["/hotels/rates/srr_test", "/hotels/rates/{id}", {}],
      ["/hotels/quotes", "/hotels/quotes", { rateId: "rat_prepaid" }, "user"],
      ["/hotels/quotes/quo_test", "/hotels/quotes/{id}", undefined, "user"],
      ["/me/bootstrap", "/me/bootstrap", {}, "user"],
      ["/me", "/me", undefined, "user"],
    ] as [string, string, unknown?, string?][]) {
      const response = await nativeRequest(path, user, body);
      expect(response.status, path).toBe(200);
      validateOtaResponse(
        template,
        body === undefined ? "GET" : "POST",
        response.status,
        await response.json(),
      );
    }
  });
  it("validates native checkout, payment recovery and trip lifecycle contracts", async () => {
    await create(true);
    validateOtaResponse("/bookings", "POST", 201, { booking });
    const actions: [string, string, unknown?][] = [
      ["/bookings", "/bookings"],
      [`/bookings/${booking.id}`, "/bookings/{id}"],
      [`/bookings/${booking.id}/pay`, "/bookings/{id}/pay", {}],
      [`/bookings/${booking.id}/complete`, "/bookings/{id}/complete", {}],
      [`/bookings/${booking.id}/refresh`, "/bookings/{id}/refresh", {}],
      [
        `/bookings/${booking.id}/service-request`,
        "/bookings/{id}/service-request",
        { message: "Please review a change of departure date." },
      ],
      [`/bookings/${booking.id}/timeline`, "/bookings/{id}/timeline"],
      ["/updates", "/updates"],
      ["/updates/read-all", "/updates/read-all", {}],
    ];
    for (const [path, template, body] of actions) {
      const response = await nativeRequest(path, "user", body);
      expect(response.status, path).toBe(200);
      validateOtaResponse(
        template,
        body === undefined ? "GET" : "POST",
        200,
        await response.json(),
      );
    }
    expect(supplierCalls).toBe(1);
  });
  it("returns JSON errors for wrong methods, malformed bodies and malformed encoding", async () => {
    for (const path of ["/config", "/flights/search", "/bookings/id/refresh"]) {
      const response = await httpFetch(`${baseUrl}/v1${path}`, {
        method: "DELETE",
      });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBeTruthy();
      expect((await response.json()).error).toBeTruthy();
    }
    const malformed = await httpFetch(`${baseUrl}/v1/flights/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).not.toContain("SyntaxError");
    const encoding = await nativeRequest("/bookings/%E0%A4%A", "user");
    expect(encoding.status).toBe(400);
    expect((await encoding.json()).error).toBeTruthy();
  });
  it("accepts scoped search keys consistently with trailing slashes and HEAD", async () => {
    const created = await (
      await request("/admin/developer/keys", "super", {
        name: "Canonical paths",
        mode: "test",
        scopes: ["config:read"],
      })
    ).json();
    expect(
      (await nativeRequest("/config/", undefined, undefined, created.secret))
        .status,
    ).toBe(200);
    const head = await httpFetch(`${baseUrl}/v1/config`, {
      method: "HEAD",
      headers: { "X-OTA-API-Key": created.secret },
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
  it("serves a protected OTA-only contract and customer-only v1 alias", async () => {
    expect((await request("/admin/developer/openapi")).status).toBe(401);
    expect((await request("/admin/developer/openapi", "admin")).status).toBe(
      403,
    );
    const response = await request("/admin/developer/openapi", "super");
    expect(response.status).toBe(200);
    const spec = await response.json();
    expect(spec.openapi).toBe("3.0.3");
    expect(spec.paths["/bookings"].post.security).toEqual([
      { CustomerSession: [] },
    ]);
    expect(
      Object.keys(spec.paths).some(
        (path) => path.includes("admin") || path.includes("webhook"),
      ),
    ).toBe(false);
    expect(
      (await request("/admin/developer/guide", "super")).headers.get(
        "content-type",
      ),
    ).toContain("text/markdown");
    expect((await nativeRequest("/capabilities")).status).toBe(200);
    expect((await nativeRequest("/admin/settings", "super")).status).toBe(404);
    expect(
      (await nativeRequest("/payments/webhook", undefined, {})).status,
    ).toBe(404);
    expect(
      (await nativeRequest("/unknown")).headers.get("content-type"),
    ).toContain("application/json");
  });
  it("bootstraps only the verified session identity and cannot set privileged roles", async () => {
    expect(
      (
        await nativeRequest("/me/bootstrap", undefined, {
          clerkUserId: "super",
        })
      ).status,
    ).toBe(401);
    const response = await nativeRequest("/me/bootstrap", "native", {
      clerkUserId: "super",
      role: "super_admin",
      email: "attacker@example.test",
    });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.profile.role).toBe("user");
    expect(result.profile.email).toBe("native@example.test");
    expect((await nativeRequest("/me", "native")).status).toBe(200);
    await nativeRequest("/me/bootstrap", "native", {});
    expect(
      (
        await module.db.query.profilesTable.findMany({
          where: eq(module.profilesTable.clerkUserId, "native"),
        })
      ).length,
    ).toBe(1);
    expect(
      (await nativeRequest("/me/bootstrap", "unverified", {})).status,
    ).toBe(400);
    expect(
      (
        await module.db.query.profilesTable.findFirst({
          where: eq(module.profilesTable.clerkUserId, "super"),
        })
      )?.role,
    ).toBe("super_admin");
  });
  it("never reactivates a blocked account through native bootstrap", async () => {
    await module.db
      .update(module.profilesTable)
      .set({ accountStatus: "blocked" })
      .where(eq(module.profilesTable.clerkUserId, "other"));
    try {
      expect((await nativeRequest("/me/bootstrap", "other", {})).status).toBe(
        403,
      );
      expect((await nativeRequest("/me", "other")).status).toBe(403);
    } finally {
      await module.db
        .update(module.profilesTable)
        .set({ accountStatus: "active" })
        .where(eq(module.profilesTable.clerkUserId, "other"));
    }
  });
  it("keeps native booking access owner-only", async () => {
    await create();
    expect((await nativeRequest(`/bookings/${booking.id}`)).status).toBe(401);
    expect(
      (await nativeRequest(`/bookings/${booking.id}`, "other")).status,
    ).toBe(404);
    expect(
      (await nativeRequest(`/bookings/${booking.id}`, "user")).status,
    ).toBe(200);
    expect(supplierCalls).toBe(0);
  });
  it("creates hashed, scoped keys only for super admins and never lists secrets", async () => {
    const body = {
      name: "Mobile BFF search",
      mode: "test",
      scopes: ["config:read", "flights:read"],
      expiresInDays: 30,
      requestsPerMinute: 30,
    };
    expect((await request("/admin/developer/keys", "admin", body)).status).toBe(
      403,
    );
    const response = await request("/admin/developer/keys", "super", body);
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(created.secret).toMatch(/^otak_test_/);
    const stored = await module.db.query.otaApiKeysTable.findFirst();
    expect(stored?.tokenHash).not.toBe(created.secret);
    expect(stored?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    const listed = await (
      await request("/admin/developer/keys", "super")
    ).json();
    expect(listed.storageReady).toBe(true);
    expect(listed.keys).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.secret);
    expect(JSON.stringify(listed)).not.toContain("tokenHash");
    expect(
      (await nativeRequest("/config", undefined, undefined, created.secret))
        .status,
    ).toBe(200);
    expect(
      (await nativeRequest("/hotels/search", undefined, {}, created.secret))
        .status,
    ).toBe(403);
    expect(
      (await nativeRequest("/bookings", "user", undefined, created.secret))
        .status,
    ).toBe(403);
    expect(
      (
        await request("/admin/developer/keys", "super", {
          ...body,
          scopes: ["bookings:write"],
        })
      ).status,
    ).toBe(400);
  });
  it("enforces expiry, revocation, mode and invalid-key rejection", async () => {
    const createKey = async (mode = "test") =>
      await (
        await request("/admin/developer/keys", "super", {
          name: "Scoped server",
          mode,
          scopes: ["config:read"],
        })
      ).json();
    const first = await createKey(),
      second = await createKey(),
      live = await createKey("live");
    expect(
      (await nativeRequest("/config", undefined, undefined, "not-a-real-key"))
        .status,
    ).toBe(401);
    expect(
      (await nativeRequest("/config", undefined, undefined, live.secret))
        .status,
    ).toBe(403);
    expect(
      (
        await request(
          `/admin/developer/keys/${first.key.id}/revoke`,
          "admin",
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await request(
          `/admin/developer/keys/${first.key.id}/revoke`,
          "super",
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (await nativeRequest("/config", undefined, undefined, first.secret))
        .status,
    ).toBe(401);
    expect(
      (await nativeRequest("/config", undefined, undefined, second.secret))
        .status,
    ).toBe(200);
    await module.db
      .update(module.otaApiKeysTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(module.otaApiKeysTable.id, second.key.id));
    expect(
      (await nativeRequest("/config", undefined, undefined, second.secret))
        .status,
    ).toBe(401);
  });
  it("uses an atomic database counter for concurrent key requests", async () => {
    const created = await (
      await request("/admin/developer/keys", "super", {
        name: "Rate limited server",
        mode: "test",
        scopes: ["config:read"],
        requestsPerMinute: 10,
      })
    ).json();
    const responses = await Promise.all(
      Array.from({ length: 15 }, () =>
        nativeRequest("/config", undefined, undefined, created.secret),
      ),
    );
    expect(responses.filter((r) => r.status === 200)).toHaveLength(10);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(5);
    expect(
      responses.find((r) => r.status === 429)?.headers.get("retry-after"),
    ).toBe("60");
    expect(
      (await module.db.query.otaApiKeysTable.findFirst())?.requestCount,
    ).toBe(10);
  });
  it("keeps docs/customer APIs available before optional key migration", async () => {
    await module.pool.query(
      "ALTER TABLE ota_api_keys RENAME TO ota_api_keys_temporarily_absent",
    );
    try {
      expect((await request("/admin/developer/openapi", "super")).status).toBe(
        200,
      );
      const response = await (
        await request("/admin/developer/keys", "super")
      ).json();
      expect(response.storageReady).toBe(false);
      expect((await nativeRequest("/config")).status).toBe(200);
      expect(
        (
          await request("/admin/developer/keys", "super", {
            name: "Unavailable storage",
            mode: "test",
            scopes: ["config:read"],
          })
        ).status,
      ).toBe(503);
    } finally {
      await module.pool.query(
        "ALTER TABLE ota_api_keys_temporarily_absent RENAME TO ota_api_keys",
      );
    }
  });
  it("paginates OTA updates and read actions cannot affect other users or non-OTA records", async () => {
    await module.db.insert(module.notificationsTable).values(
      Array.from({ length: 23 }, (_, index) => ({
        id: `ota:mobile-${String(index).padStart(2, "0")}`,
        userId: "user",
        title: "Trip update",
        message: "Example message",
        type: "booking",
      })),
    );
    await module.db.insert(module.notificationsTable).values([
      {
        id: "ota:other-mobile",
        userId: "other",
        title: "Other",
        message: "Private",
        type: "booking",
      },
      {
        id: "not-ota-mobile",
        userId: "user",
        title: "Other product",
        message: "Not OTA",
        type: "booking",
      },
    ]);
    const page = await (await nativeRequest("/updates", "user")).json();
    validateOtaResponse("/updates", "GET", 200, page);
    expect(page.updates).toHaveLength(20);
    expect(page.nextOffset).toBe(20);
    expect(page.unreadCount).toBe(23);
    const next = await (
      await nativeRequest("/updates?offset=20", "user")
    ).json();
    expect(next.updates).toHaveLength(3);
    expect(
      (
        await nativeRequest(
          `/updates/${encodeURIComponent("ota:other-mobile")}/read`,
          "user",
          {},
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await nativeRequest(
          `/updates/${encodeURIComponent("not-ota-mobile")}/read`,
          "user",
          {},
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await nativeRequest(
          `/updates/${encodeURIComponent("ota:mobile-00")}/read`,
          "user",
          {},
        )
      ).status,
    ).toBe(200);
    await nativeRequest("/updates/read-all", "user", {});
    expect(
      (await (await nativeRequest("/updates", "user")).json()).unreadCount,
    ).toBe(0);
    expect(
      (
        await module.db.query.notificationsTable.findFirst({
          where: eq(module.notificationsTable.id, "ota:other-mobile"),
        })
      )?.isRead,
    ).toBe(false);
    expect(
      (
        await module.db.query.notificationsTable.findFirst({
          where: eq(module.notificationsTable.id, "not-ota-mobile"),
        })
      )?.isRead,
    ).toBe(false);
  });
});
async function legacyRequest(
  path: string,
  user?: string,
  body?: unknown,
  method = "POST",
) {
  return httpFetch(`${baseUrl.replace(/\/ota$/, "")}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user ? { "x-test-user": user } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

it("preserves a pilgrim's saved profile name on subsequent sign-ins", async () => {
  const user = "profile-name-test";
  const syncData = { clerkUserId: user, fullName: "Sign-In Name", email: "profile-name@example.test" };
  const sync = () => legacyRequest("/auth/profile/sync", user, syncData);
  expect((await sync()).status).toBe(200);

  const saved = await legacyRequest("/auth/profile", user, { fullName: "  Amina Bello  " }, "PUT");
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ fullName: "Amina Bello", role: "user" });
  expect((await legacyRequest("/auth/profile", user, { fullName: " " }, "PUT")).status).toBe(400);

  const signedInAgain = await sync();
  expect(await signedInAgain.json()).toMatchObject({ fullName: "Amina Bello" });
  const profile = await legacyRequest("/auth/profile", user, undefined, "GET");
  expect(await profile.json()).toMatchObject({ fullName: "Amina Bello" });
});

describe("package checkout consistency", () => {
  it("keeps maintenance active for an outstanding package hold, notice or queued chat", async () => {
    const { pendingWorkerActivity } = await import("../src/services/ota/maintenance");
    // The notices table comes from SQL rather than the Drizzle schema.
    await module.db.transaction(async tx => {
      await tx.execute(sql`CREATE TEMP TABLE package_notices (outcome text) ON COMMIT DROP`);
      expect(await pendingWorkerActivity(tx)).toEqual({ chat: false, maintenance: false });
      const packageId = await packageWithCapacity(3);
      const result = await legacyRequest("/bookings", "user", { packageId, fullName: "Sample Traveller" });
      expect(result.status).toBe(201);
      expect((await pendingWorkerActivity(tx)).maintenance).toBe(true);
      await tx.execute(sql`UPDATE bookings SET capacity_hold_expires_at = NULL WHERE package_id=${packageId}`);
      expect((await pendingWorkerActivity(tx)).maintenance).toBe(false);
      await tx.execute(sql`INSERT INTO package_notices(outcome) VALUES (NULL)`);
      expect((await pendingWorkerActivity(tx)).maintenance).toBe(true);
      vi.stubEnv("PACKAGE_NOTICES", "off");
      try {
        expect((await pendingWorkerActivity(tx)).maintenance).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
      await tx.execute(sql`INSERT INTO site_settings(id,key,value) VALUES ('chat-qa','ai_registration_config','{"enabled":true}')`);
      await tx.execute(sql`CREATE TEMP TABLE ai_registration_jobs (LIKE public.ai_registration_jobs INCLUDING DEFAULTS INCLUDING IDENTITY) ON COMMIT DROP`);
      await tx.execute(sql`INSERT INTO ai_registration_jobs (dedupe_key,channel,channel_user_id,direction,status,payload) VALUES
        ('failed','whatsapp','one','inbound','failed','{"type":"image"}'),
        ('next','whatsapp','one','inbound','pending','{"type":"text","text":"hello"}')`);
      expect((await pendingWorkerActivity(tx)).chat).toBe(false);
      await tx.execute(sql`UPDATE ai_registration_jobs SET payload='{"type":"text","text":"/human"}' WHERE dedupe_key='next'`);
      expect((await pendingWorkerActivity(tx)).chat).toBe(true);
      await tx.execute(sql`UPDATE ai_registration_jobs SET payload='{}' WHERE dedupe_key='failed'`);
      expect((await pendingWorkerActivity(tx)).chat).toBe(false);
      await tx.execute(sql`UPDATE ai_registration_jobs SET channel_user_id='two' WHERE dedupe_key='next'`);
      expect((await pendingWorkerActivity(tx)).chat).toBe(true);
      await tx.execute(sql`UPDATE site_settings SET value='{"enabled":false}' WHERE key='ai_registration_config'`);
      expect((await pendingWorkerActivity(tx)).chat).toBe(false);
      await tx.execute(sql`DELETE FROM site_settings WHERE key='ai_registration_config'`);
    });
  });

  it("sleeps through an email cooldown and recognizes eligible retries", async () => {
    const { pendingWorkerActivity } = await import("../src/services/ota/maintenance");
    await create();
    await module.db.transaction(async tx => {
      await tx.execute(sql`CREATE TEMP TABLE package_notices (outcome text) ON COMMIT DROP`);
      await tx.execute(sql`UPDATE ota_bookings SET status='cancelled', notification_sent_at=NULL,
        notification_attempt_at=now() - interval '10 minutes' WHERE id=${booking.id}`);
      const cooldown = await pendingWorkerActivity(tx);
      expect(cooldown.maintenance).toBe(false);
      expect(cooldown.retryMs).toBeGreaterThan(19 * 60_000);
      await tx.execute(sql`UPDATE ota_bookings SET notification_attempt_at=now() - interval '31 minutes'`);
      expect((await pendingWorkerActivity(tx)).maintenance).toBe(true);
      await tx.execute(sql`UPDATE ota_bookings SET notification_sent_at=now()`);
      expect((await pendingWorkerActivity(tx)).maintenance).toBe(false);
    });
  });

  it("checks supplied adult and child passport dates before reserving capacity", async () => {
    const packageId = await packageWithCapacity(3);
    const submit = (fields: object) => legacyRequest("/bookings", "user", { packageId, fullName: "Example Traveller", ...fields });
    const child = { firstName: "Junior", lastName: "Traveller", dateOfBirth: new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10) };
    expect((await submit({ passportExpiry: "2020-01-01" })).status).toBe(400);
    expect((await submit({ children: [{ ...child, passportExpiry: "2020-01-01" }] })).status).toBe(400);
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(0);
    expect((await submit({ passportExpiry: "2099-01-01" })).status).toBe(201);
  });

  it.each([false, true])("requires an applicable departure and checks validity from departure (shared %s)", async shared => {
    const packageId = await packageWithCapacity(3);
    const packageDateId = randomUUID();
    await module.db.insert(module.packageDatesTable).values({
      id: packageDateId, packageId: shared ? null : packageId, outbound: "2090-01-01",
      returnDate: "2090-01-07", outboundRoute: "LOS-JED", status: "open", capacity: 1,
    });
    const submit = (fields: object) => legacyRequest("/bookings", "user", { packageId, fullName: "Example Traveller", ...fields });
    expect((await submit({})).status).toBe(409);
    const review = await submit({ packageDateId, passportExpiry: "2090-06-01" });
    expect(review.status).toBe(400);
    expect((await review.json()).error).toMatch(/staff check/);
    expect((await submit({ packageDateId, passportExpiry: "2091-01-01" })).status).toBe(201);
    expect((await submit({})).status).toBe(409);
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(1);
  });

  it("confirms an explicitly free package once and advances visa review without a payment", async () => {
    const packageId = await packageWithCapacity(1);
    const draft = { packageId, fullName: "Example Traveller", checkoutId: randomUUID(), expectedTotal: 0 };
    const submit = () => legacyRequest("/bookings", "user", draft);
    expect((await submit()).status).toBe(409);
    await module.db.update(module.packagesTable).set({ price: "0" }).where(eq(module.packagesTable.id, packageId));
    const replies = await Promise.all([submit(), submit()]);
    const [first, retry] = await Promise.all(replies.map(r => r.json()));
    expect(first.status).toBe("confirmed");
    expect(retry.id).toBe(first.id);
    const rows = await module.db.query.bookingsTable.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].idNumber).toBeTruthy();
    expect(rows[0].capacityHoldExpiresAt).toBeNull();
    expect((await module.db.query.packagesTable.findFirst({ where: eq(module.packagesTable.id, packageId) }))?.currentBookings).toBe(1);
    expect(await module.db.query.visaApplicationsTable.findMany()).toMatchObject([{ bookingId: first.id, status: "pending" }]);
    expect(await module.db.query.paymentsTable.findMany()).toHaveLength(0);
  });

  it("web pilgrim journey from private passport and photo upload through payment, receipt and dashboard", async () => {
    const sharp = (await import("sharp")).default;
    const root = baseUrl.replace(/\/ota$/, "");
    async function upload(folder: string, color: string) {
      const image = await sharp({ create: { width: 320, height: 240, channels: 3, background: color } }).jpeg().toBuffer();
      const form = new FormData();
      form.set("folder", folder);
      form.set("file", new Blob([new Uint8Array(image)], { type: "image/jpeg" }), "sample.jpg");
      const result = await httpFetch(root + "/files/upload", { method: "POST", headers: {"x-test-user":"user"}, body: form });
      expect(result.status).toBe(200);
      const { url } = await result.json();
      const path = url.slice(4);
      const download = await legacyRequest(path, "user", undefined, "GET");
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer()).equals(image)).toBe(true);
      expect(download.headers.get("cache-control")).toBe("private, no-store");
      expect((await legacyRequest(path, "other", undefined, "GET")).ok).toBe(false);
      return url;
    }
    const packageId = await packageWithCapacity(3);
    const passportCopyUrl = await upload("passports", "#2d3199");
    const profilePhotoUrl = await upload("photos", "#f46421");
    const draft = { packageId, passportCopyUrl, profilePhotoUrl, fullName: "Sample Traveller",
      passportNumber: "T1234567", expectedTotal: 200000, checkoutId: randomUUID() };
    expect((await legacyRequest("/bookings", "other", draft)).ok).toBe(false);
    const saved = await Promise.all([1, 2].map(() => legacyRequest("/bookings", "user", draft)));
    const bookings = await Promise.all(saved.map(r => r.json()));
    const bookingId = bookings[0].id;
    expect(bookingId).toBeTruthy();
    expect(bookings[1].id).toBe(bookingId);
    const original = globalThis.fetch;
    const starts: any[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("api.paystack.co/transaction/initialize")) return original(url, options);
      const payload = JSON.parse(String(options?.body));
      starts.push(payload);
      return Response.json({ status: true, data: { reference: payload.reference,
        authorization_url: "https://checkout.paystack.com/fixture", access_code: "fixture" } });
    });
    const start = (user = "user") => legacyRequest("/payments/paystack/initialize", user, { bookingId });
    expect((await start("other")).status).toBe(403);
    const attempts = await Promise.all([start(), start()]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ amount: 20000000, currency: "NGN" });
    const { payment } = await attempts.find(r => r.ok)!.json();
    const { reference, metadata } = starts[0];
    gatewayPatch = { metadata, amount: 20000000 };
    const verify = () => legacyRequest("/payments/paystack/verify", "user", { bookingId, reference });
    const body = JSON.stringify({ event: "charge.success", data: { reference } });
    const hook = () => httpFetch(root + "/payments/paystack/webhook", { method: "POST", body,
      headers: { "Content-Type": "application/json", "x-paystack-signature": createHmac("sha512", "sk_test_fake").update(body).digest("hex") } });
    const results = await Promise.all([verify(), hook(), verify(), hook()]);
    expect(results.map(r => r.status)).toEqual([200, 200, 200, 200]);
    expect(await module.db.query.paystackSettlementsTable.findMany()).toHaveLength(1);
    const detail = await legacyRequest("/bookings/" + bookingId, "user", undefined, "GET");
    expect(await detail.json()).toMatchObject({ status: "confirmed", amountPaid: 200000 });
    expect((await start()).ok).toBe(false);
    const slip = "/payments/receipts/" + payment.id + "/slip.pdf";
    expect((await legacyRequest(slip, "other", undefined, "GET")).ok).toBe(false);
    const receipt = await legacyRequest(slip, "user", undefined, "GET");
    expect(receipt.status).toBe(200);
    expect(Buffer.from(await receipt.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
  });

  async function packageWithCapacity(capacity: number, year = 2027) {
    const id = randomUUID();
    await module.db.insert(module.packagesTable).values({
      id, name: "Group fixture", type: "umrah", description: "Test",
      price: "200000", durationDays: 5, capacity, maxCapacity: capacity,
      departureDate: `${year}-01-01`, returnDate: `${year}-01-06`,
      pricingOverrides: { childPrice: 175000 },
    });
    return id;
  }

  // Run only against this suite's embedded database, in-memory providers and loopback listener.
  if (process.env.FLYRAUDAH_LAUNCH_LOAD === "1") it("launch acceptance under concurrent package traffic", async () => {
    const root = baseUrl.replace(/\/ota$/, "");
    expect(root).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api$/);
    expect(process.env.DATABASE_URL).toMatch(/^postgresql:\/\/postgres:test-only@127\.0\.0\.1:\d+\/ota_test$/);
    expect(process.env.PAYSTACK_SECRET_KEY).toBe("sk_test_fake");

    async function burst(name: string, count: number, concurrency: number, issue: (i: number) => Promise<Response>) {
      const start = performance.now();
      const results: { status: number; data: any; ms: number }[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: concurrency }, async () => {
        while (next < count) {
          const i = next++;
          const sent = performance.now();
          const response = await issue(i);
          const body = await response.text();
          const data = response.headers.get("content-type")?.includes("json") ? JSON.parse(body) : null;
          results.push({ status: response.status, data, ms: performance.now() - sent });
        }
      }));
      const elapsed = performance.now() - start;
      const times = results.map(r => r.ms).sort((a, b) => a - b);
      const percentile = (rank: number) => Math.ceil(times[Math.ceil(rank * times.length) - 1]);
      const statuses: Record<number, number> = {};
      for (const { status } of results) statuses[status] = (statuses[status] || 0) + 1;
      process.stdout.write("launch-load " + JSON.stringify({ name, count, concurrency, statuses,
        elapsedMs: Math.ceil(elapsed), rps: Math.round(count * 1000 / elapsed),
        p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1) }) + "\n");
      expect(results).toHaveLength(count);
      expect(results.every(r => r.status < 500)).toBe(true);
      return results;
    }

    const users = Array.from({ length: 40 }, (_, i) => `load-${i}`);
    await module.db.insert(module.profilesTable).values(users.map(id => ({
      id, clerkUserId: id, email: id + "@example.test", fullName: "Load fixture", role: "user" as const,
    })));
    const year = new Date().getUTCFullYear() + 2;
    const packageId = await packageWithCapacity(8, year);
    const hidden = await packageWithCapacity(1, year);
    await module.db.update(module.packagesTable).set({ status: "draft" }).where(eq(module.packagesTable.id, hidden));
    const route = (i: number) => legacyRequest(i % 2 ? "/packages?available=true" : "/packages/" + packageId, undefined, undefined, "GET");
    const [reads, reservations] = await Promise.all([
      burst("browse", 240, 16, route),
      burst("last-seats", users.length, 20, i => legacyRequest("/bookings", users[i], {
        packageId, fullName: "Traveller " + i, expectedTotal: 200000, checkoutId: randomUUID(),
      })),
    ]);
    for (const r of reads) {
      expect(r.status).toBe(200);
      expect(r.data.packages?.map((p: {id: string}) => p.id) ?? [r.data.id]).toEqual([packageId]);
    }
    expect(reservations.filter(r => r.status === 201)).toHaveLength(8);
    expect(reservations.filter(r => r.status === 409)).toHaveLength(32);
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(8);
    expect((await module.db.query.packagesTable.findFirst({ where: eq(module.packagesTable.id, packageId) }))?.currentBookings).toBe(8);

    const draft = { packageId: await packageWithCapacity(1, year), fullName: "Example Traveller", expectedTotal: 200000, checkoutId: randomUUID() };
    const saved = await burst("booking-replay", 20, 20, () => legacyRequest("/bookings", "user", draft));
    const bookingId = saved[0].data.id;
    expect(bookingId).toBeTruthy();
    expect(saved.every(r => r.status >= 200 && r.status < 300 && r.data.id === bookingId)).toBe(true);
    const stub = globalThis.fetch;
    const starts: any[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
      if (String(url) !== "https://api.paystack.co/transaction/initialize") return stub(url, options);
      const payload = JSON.parse(String(options?.body));
      starts.push(payload);
      // Late contenders can observe the published checkout before this burst ends.
      // Keep it unpaid until the verification and webhook deliveries below.
      gatewayPatch = { status: "ongoing", metadata: payload.metadata, amount: payload.amount };
      await new Promise(resolve => setTimeout(resolve, 100));
      return Response.json({ status: true, data: { reference: payload.reference,
        authorization_url: "https://checkout.paystack.com/fixture", access_code: "fixture" } });
    });
    const attempts = await burst("init", 16, 16, () => legacyRequest("/payments/paystack/initialize", "user", { bookingId }));
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ amount: 20000000, currency: "NGN" });
    expect(attempts.filter(r => r.status === 201)).toHaveLength(1);
    expect(attempts.filter(r => r.status === 409)).toHaveLength(15);
    const ongoing = await legacyRequest("/payments/paystack/initialize", "user", { bookingId });
    expect(ongoing.status).toBe(409);
    expect(starts).toHaveLength(1);
    expect(await module.db.query.paystackSettlementsTable.findMany()).toHaveLength(0);
    const { reference, metadata } = starts[0];
    gatewayPatch = { metadata, amount: 20000000 };
    const body = JSON.stringify({ event: "charge.success", data: { reference } });
    const deliveries = await burst("settlement", 16, 16, i => i % 2
      ? legacyRequest("/payments/paystack/verify", "user", { bookingId, reference })
      : httpFetch(root + "/payments/paystack/webhook", { method: "POST", body,
        headers: { "Content-Type": "application/json", "x-paystack-signature": createHmac("sha512", "sk_test_fake").update(body).digest("hex") } }));
    expect(deliveries.every(r => r.status === 200)).toBe(true);
    expect(await module.db.query.paystackSettlementsTable.findMany()).toHaveLength(1);
    expect(await module.db.query.paymentsTable.findMany({ where: eq(module.paymentsTable.bookingId, bookingId) })).toHaveLength(1);
    const detail = await legacyRequest("/bookings/" + bookingId, "user", undefined, "GET");
    expect(await detail.json()).toMatchObject({ status: "confirmed", amountPaid: 200000 });
    expect((await module.db.query.packagesTable.findFirst({ where: eq(module.packagesTable.id, draft.packageId) }))?.currentBookings).toBe(1);
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(9);
  }, 90000);

  it("keeps unpublished inventory private across catalogue, details, dates, chat and new bookings", async () => {
    const { availablePackages } = await import("../src/services/registration/packages");
    const get = (path: string, user?: string) => legacyRequest(path, user, undefined, "GET");
    const ids = async (suffix = "", user?: string) =>
      (await (await get("/packages" + suffix, user)).json()).packages.map((p: { id: string }) => p.id);
    const id = await packageWithCapacity(4);
    const change = (fields: object) => legacyRequest("/packages/" + id, "super", fields, "PUT");
    const chat = async () => (await availablePackages(2)).some(p => p.id === id);
    expect(await chat()).toBe(true);
    const booking = await legacyRequest("/bookings", "other", { packageId: id, fullName: "Earlier traveller" });
    expect(booking.status).toBe(201);
    const previous = (await booking.json()).id;
    const before = (await (await get("/packages/stats")).json()).totalPackages;
    expect((await change({ isActive: "false" })).status).toBe(400);
    for (const state of [{ status: "draft" }, { status: "archived" }, { status: "active", isActive: false }]) {
      expect((await change(state)).status).toBe(200);
      expect((await change({ expectedStatus: "active", expectedActive: true, status: "active", isActive: true })).status).toBe(409);
      expect(await ids()).not.toContain(id);
      expect(await ids("?status=all&available=false", "user")).not.toContain(id);
      expect(await ids("?available=true", "super")).not.toContain(id);
      expect(await ids("", "super")).toContain(id);
      expect((await get("/packages/" + id)).status).toBe(404);
      expect((await get("/package-dates?packageId=" + id)).status).toBe(404);
      expect((await (await get("/packages/stats")).json()).totalPackages).toBe(before - 1);
      expect(await chat()).toBe(false);
      expect((await legacyRequest("/bookings", "user", { packageId: id, fullName: "Example Traveller" })).ok).toBe(false);
    }
    expect((await get("/bookings/" + previous, "other")).status).toBe(200);
    expect((await change({ isActive: true, countdownEnabled: true, countdownExpiry: "2020-01-01" })).status).toBe(200);
    expect(await ids()).not.toContain(id);
    await change({ countdownAction: "show_closed_badge" });
    expect(await ids()).toContain(id);
    expect((await (await get("/packages/" + id)).json()).isRegistrationClosed).toBe(true);
    expect(await chat()).toBe(false);
    await change({ countdownEnabled: false, capacity: 1 });
    expect(await chat()).toBe(false);
    await change({ capacity: 0 });
    expect(await chat()).toBe(true);
  });

  it("migrates historic flight offers safely and blocks unassigned checkout until reviewed", async () => {
    const packageId = await packageWithCapacity(5,2090);
    const result=await legacyRequest("/bookings","user",{packageId,fullName:"Sample Traveller"});
    expect(result.status).toBe(201);
    const [original]=await module.db.query.bookingsTable.findMany();
    const migration=await readFile(path.resolve(process.cwd(),"../../lib/db/drizzle/0037_package_flights.sql"),"utf8");
    await module.pool.query(migration);
    const packages=async()=> (await (await legacyRequest("/packages?available=true",undefined,undefined,"GET")).json()).packages;
    expect(await packages()).toHaveLength(0);
    const {availablePackages}=await import("../src/services/registration/packages");
    expect(await availablePackages()).toHaveLength(0);
    const detail=async()=> (await legacyRequest("/packages/"+packageId,undefined,undefined,"GET")).json();
    expect(await detail()).toMatchObject({isRegistrationClosed:true,packageDates:[]});
    const bookingDetails=async()=> (await legacyRequest("/bookings/"+original.id,"user",undefined,"GET")).json();
    expect((await bookingDetails()).flightReviewRequired).toBe(true);
    expect((await legacyRequest("/payments/paystack/initialize","user",{bookingId:original.id})).status).toBe(409);
    expect((await legacyRequest("/bookings","user",{packageId,fullName:"Another Traveller"})).status).toBe(409);
    const add=await legacyRequest("/packages/"+packageId,"super",{flightRequired:true,newFlights:[
      {airline:"EgyptAir",flightNumber:"MS880",capacity:30,outboundRoute:"Kano-Jeddah",returnRoute:"Jeddah-Kano"}
    ]},"PUT");
    expect(add.status).toBe(200);
    await module.pool.query(migration);
    expect(await packages()).toHaveLength(1);
    expect(await availablePackages()).toHaveLength(1);
    expect(await module.db.query.bookingsTable.findMany()).toEqual([original]);
    const {awaitingFlight} = await import("../src/services/registration/packageFlights");
    const [flight] = (await detail()).packageDates;
    await module.db.update(module.bookingsTable).set({packageDateId:flight.id}).where(eq(module.bookingsTable.id,original.id));
    await module.db.update(module.packageDatesTable).set({status:"closed"}).where(eq(module.packageDatesTable.id,flight.id));
    expect(await awaitingFlight(module.db,original)).toBe(false);
    expect((await bookingDetails()).flightReviewRequired).toBe(false);
    await module.db.update(module.packageDatesTable).set({outbound:"2089-12-21"}).where(eq(module.packageDatesTable.id,flight.id));
    expect(await awaitingFlight(module.db,original)).toBe(true);
    expect(await bookingDetails()).toMatchObject({
      flightReviewRequired:true, packageDateId:flight.id, packageDate:null,
      package:{departureDate:flight.outbound,returnDate:flight.returnDate},
    });
    expect((await legacyRequest("/payments/paystack/initialize","user",{bookingId:original.id})).status).toBe(409);
    expect(await module.db.query.paymentsTable.findMany()).toHaveLength(0);
  });

  it("keeps custom departure cities paired with their carrier, independently of the package dates", async () => {
    const id=await packageWithCapacity(8,2090);
    const update=(packageAirlines:unknown[],expectedFlightIds?:string[]) =>
      legacyRequest("/packages/"+id,"super",{packageAirlines,expectedFlightIds},"PUT");
    const from=(departureCity:string)=>({airline:"EgyptAir",departureCity});
    const saved=await update([from("Kano"),from("Abuja"),from("Port   Harcourt")]);
    expect(saved.status).toBe(200);
    const pkg=await saved.json();
    expect(pkg.departureCities.sort()).toEqual(["Abuja","Kano","Port Harcourt"]);
    expect(pkg.airlines).toEqual(["EgyptAir"]);
    expect(pkg.packageDates).toHaveLength(3);
    expect(pkg.packageDates.map((d:any)=>d.outboundRoute).sort()).toEqual(pkg.departureCities);
    expect(pkg.packageDates.every((d:any)=>d.capacity===null && d.outbound===pkg.departureDate &&
      d.returnDate===pkg.returnDate && d.placesLeft===8)).toBe(true);
    for(const rows of [[from("Kano"),from(" kano ")],[from("Kano-Abuja")],["EgyptAir",from("Kano")],[from("123")]]){
      expect((await update(rows)).status).toBe(400);
    }
    const legacy=await update(["EgyptAir"],pkg.flightScheduleIds);
    expect((await legacy.json()).flightScheduleIds.sort()).toEqual([...pkg.flightScheduleIds].sort());
    const change=await update([from("Abuja"),from("Yola")]);
    const edited=await change.json();
    expect(edited.departureCities.sort()).toEqual(["Abuja","Yola"]);
    expect(edited.flightScheduleIds).toContain(pkg.packageDates.find((d:any)=>d.outboundRoute==="Abuja").id);
    expect((await update([from("Kano")],pkg.flightScheduleIds)).status).toBe(400);
    expect((await (await update([from("")])).json()).departureCities).toEqual([]);
    const final=await (await update([from("Abuja"),from("Kano")])).json();
    const selected=final.packageDates.find((d:any)=>d.outboundRoute==="Kano");
    const booking=await legacyRequest("/bookings","user",{packageId:id,packageDateId:selected.id,
      departureCity:"Abuja",fullName:"Example Traveller",checkoutId:randomUUID()});
    expect(booking.status).toBe(201);
    expect((await booking.json()).departureCity).toBe("Kano");
    expect((await update([from("Abuja")])).status).toBe(400);
  });

  it("ties airline-only choices to existing package dates with no invented flight seats", async () => {
    const id=await packageWithCapacity(2,2090);
    const update=(body:object)=>legacyRequest("/packages/"+id,"super",body,"PUT");
    const detail=async ()=>(await legacyRequest("/packages/"+id,undefined,undefined,"GET")).json();
    const before=await detail();
    const dates=[before.departureDate,before.returnDate];
    expect((await update({packageAirlines:["EgyptAir","Egypt Air"]})).status).toBe(400);
    expect((await update({packageAirlines:["EgyptAir"],expectedTravelDates:["2090-01-01","2090-02-01"]})).status).toBe(400);
    expect((await update({packageAirlines:["EgyptAir"],expectedTravelDates:dates})).status).toBe(200);
    const edited=await detail();
    expect(edited).toMatchObject({price:before.price,name:before.name,departureDate:dates[0],returnDate:dates[1],airlines:["EgyptAir"],isRegistrationClosed:false});
    const [first]=edited.packageDates;
    expect(first).toMatchObject({airline:"EgyptAir",capacity:null,outboundRoute:null,returnRoute:null,
      outbound:dates[0],returnDate:dates[1],packageId:id,placesScope:"package",placesLeft:2});
    expect((await update({packageAirlines:["EgyptAir","Ethiopian Airlines"]})).status).toBe(200);
    expect((await detail()).flightScheduleIds).toContain(first.id);
    const create=await legacyRequest("/packages","super",{name:"Economy",type:"umrah",price:2700000,capacity:50,
      departureDate:dates[0],returnDate:dates[1],description:"Trip",inclusions:["Flights"],packageAirlines:["EgyptAir"]});
    expect(create.status).toBe(201);
    const other=await create.json();
    expect(other.flightScheduleIds[0]).not.toEqual(first.id);
    expect(other.isRegistrationClosed).toBe(false);
    expect(other.packageDates[0].airline).toBe("EgyptAir");
    const list=await (await legacyRequest("/packages?available=true",undefined,undefined,"GET")).json();
    expect(list.packages).toHaveLength(2);
    const reserve=(flight:string)=>legacyRequest("/bookings","user",{packageId:id,packageDateId:flight,fullName:"Example Traveller",checkoutId:randomUUID()});
    expect((await reserve(other.flightScheduleIds[0])).status).toBe(409);
    expect((await reserve(first.id)).status).toBe(201);
    expect((await update({packageAirlines:["Ethiopian Airlines"]})).status).toBe(400);
    expect((await update({packageAirlines:["EgyptAir"],departureDate:"2091-01-02",returnDate:"2091-01-10"})).status).toBe(400);
    expect((await detail()).packageDates.every((f:any)=>f.placesLeft===1)).toBe(true);
    const move=await legacyRequest("/packages/"+other.id,"super",{packageAirlines:["EgyptAir"],
      departureDate:"2091-01-02",returnDate:"2091-01-10"},"PUT");
    expect(move.status).toBe(200);
    const fresh=await (await legacyRequest("/packages/"+other.id,undefined,undefined,"GET")).json();
    expect(fresh.packageDates).toHaveLength(1);
    expect(fresh.packageDates[0]).toMatchObject({outbound:"2091-01-02",returnDate:"2091-01-10",airline:"EgyptAir"});
  });

  it("publishes only attached flights and separates airlines on identical travel dates", async () => {
    const details = {name:"Umrah Luxury",type:"umrah",price:3000000,capacity:300,description:"Trip",
      departureDate:"2090-01-19",returnDate:"2090-02-02",inclusions:["Return Flights"],flightRequired:true};
    const create = (extra:object) => legacyRequest("/packages","super",{...details,...extra});
    expect((await create({})).status).toBe(400);
    const draft=await create({isActive:false,status:"draft"});
    expect(draft.status).toBe(201);
    const leg={outboundRoute:"KANO-JEDDAH",returnRoute:"JEDDAH-KANO",capacity:2};
    const first={...leg,airline:"EgyptAir",flightNumber:"MS880"};
    const second={...leg,airline:"Ethiopian Airlines",flightNumber:"ET101"};
    const a=await create({newFlights:[first,second]});
    expect(a.status).toBe(201);
    const luxury=await a.json();
    const [egypt,ethiopian]=luxury.flightScheduleIds;
    const economy=await (await create({name:"Economy",flightScheduleIds:[ethiopian]})).json();
    const get=async (path:string)=>(await legacyRequest("/packages"+path,undefined,undefined,"GET")).json();
    const offered=await get("/"+economy.id);
    expect(offered.packageDates.map((f:any)=>f.id)).toEqual([ethiopian]);
    expect(offered.airlines).toEqual(["Ethiopian Airlines"]);
    expect((await get("?available=true")).packages).toHaveLength(2);
    expect((await get("/"+luxury.id)).packageDates).toHaveLength(2);
    expect((await create({newFlights:[first]})).status).toBe(400);
    expect((await create({newFlights:[{...first,flightNumber:""}]})).status).toBe(400);
    const open = await (await legacyRequest("/package-dates?packageId="+economy.id+"&openOnly=true",undefined,undefined,"GET")).json();
    expect(open.dates.map((d:any)=>d.id)).toEqual([ethiopian]);
    expect((await create({returnDate:"2090-02-03",flightScheduleIds:[egypt]})).status).toBe(400);
    const reserve=(id:string,flight?:string)=>legacyRequest("/bookings","user",{packageId:id,packageDateId:flight,fullName:"Sample Traveller",checkoutId:randomUUID()});
    expect((await reserve(economy.id)).status).toBe(409);
    expect((await reserve(economy.id,egypt)).status).toBe(409);
    expect((await reserve(luxury.id,ethiopian)).status).toBe(201);
    expect((await reserve(economy.id,ethiopian)).status).toBe(201);
    expect((await get("?available=true")).packages.map((x:any)=>x.id)).toEqual([luxury.id]);
    expect((await get("/"+economy.id)).isRegistrationClosed).toBe(true);
    expect((await legacyRequest("/package-dates/"+egypt,"super",undefined,"DELETE")).status).toBe(409);
  });

  it("allocates hundreds of held travellers in one action without splitting groups or double assigning", async () => {
    const packageId=await packageWithCapacity(250,2090);
    const flight=randomUUID();
    await module.db.insert(module.packageDatesTable).values({id:flight,capacity:200,outbound:"2090-01-01",returnDate:"2090-01-06",
      outboundRoute:"KANO-JEDDAH",returnRoute:"JEDDAH-KANO",airline:"EgyptAir"});
    await module.db.update(module.packagesTable).set({flightRequired:true,flightScheduleIds:[flight]}).where(eq(module.packagesTable.id,packageId));
    const base={packageId,fullName:"Example",totalPrice:"200000",amountPaid:"200000",status:"confirmed" as const,departureCity:"Kano"};
    const families=Array.from({length:200},()=>({...base,id:randomUUID()}));
    await module.db.insert(module.bookingsTable).values([...families,{...base,id:randomUUID(),parentBookingId:families[0].id}]);
    const path="/admin/bookings/flight-allocation/"+packageId;
    expect((await legacyRequest(path,"user",undefined,"GET")).status).toBe(403);
    const preview=async ()=>(await legacyRequest(path,"super",undefined,"GET")).json();
    const {groups}=await preview();
    expect(groups).toHaveLength(200);
    const assign=(g:any[])=>legacyRequest(path,"super",{flight,groups:g});
    expect((await assign(groups)).status).toBe(409);
    expect((await preview()).groups).toHaveLength(200);
    const selected=groups.filter((g:any)=>g.id!==families[199].id);
    expect((await assign([{...selected[0],members:[]}])).status).toBe(400);
    const responses=await Promise.all([assign(selected),assign(selected)]);
    expect(responses.map(r=>r.status).sort()).toEqual([200,409]);
    expect((await preview()).groups).toHaveLength(1);
    const saved=await module.db.query.bookingsTable.findMany();
    expect(saved.filter(b=>b.packageDateId===flight)).toHaveLength(200);
    const clear = await legacyRequest("/admin/bookings/"+families[0].id+"/upgrade-package","super",{
      newPackageId:packageId, newPackageDateId:null,
    });
    expect(clear.status).toBe(409);
    expect((await preview()).groups).toHaveLength(1);
    expect(saved.every(b=>Number(b.amountPaid)===200000 && b.status==="confirmed")).toBe(true);
    const addAirline=await legacyRequest("/packages/"+packageId,"super",{packageAirlines:["EgyptAir","Ethiopian Airlines"]},"PUT");
    expect(addAirline.status).toBe(200);
    const remaining=await preview();
    const next=remaining.flights.find((f:any)=>f.airline==="Ethiopian Airlines");
    expect(next.capacity).toBeNull();
    expect((await legacyRequest(path,"super",{flight:next.id,groups:remaining.groups})).status).toBe(200);
    expect((await preview()).groups).toHaveLength(0);
  });

  it("keeps both tiers bookable on their own dates when only a different shared flight exists", async () => {
    const wrong = randomUUID();
    await module.db.insert(module.packageDatesTable).values({
      id: wrong, outbound: "2090-01-05", returnDate: "2090-01-19", airline: "Fixture",
    });
    const windows = [
      ["19th January", "2090-01-19", "2090-02-02"],
      ["2nd February", "2090-02-02", "2090-02-16"],
    ];
    const get = async (suffix: string) => (await legacyRequest("/packages" + suffix, undefined, undefined, "GET")).json();
    for (const [label, departureDate, returnDate] of windows) {
      for (const tier of ["Economy", "Luxury"]) {
        const packageId = await packageWithCapacity(1);
        await module.db.update(module.packagesTable).set({
          name: label + " " + tier, departureDate, returnDate,
        }).where(eq(module.packagesTable.id, packageId));
        const expected = { id: packageId, departureDate, returnDate, packageDates: [] };
        expect((await get("?available=true")).packages).toContainEqual(expect.objectContaining(expected));
        expect(await get("/" + packageId)).toMatchObject(expected);
        const draft = { packageId, fullName: "Example Traveller", checkoutId: randomUUID() };
        expect((await legacyRequest("/bookings", "user", { ...draft, packageDateId: wrong })).status).toBe(409);
        expect((await legacyRequest("/bookings", "user", draft)).status).toBe(201);
      }
    }
    const saved = await module.db.query.bookingsTable.findMany();
    expect(saved).toHaveLength(4);
    expect(saved.every(row => row.packageDateId === null)).toBe(true);
  });

  it("assigns a matching flight once after package sellout and preserves the original price", async () => {
    const packageId = await packageWithCapacity(1);
    await module.db.update(module.packagesTable).set({
      name: "Luxury 19th January", departureDate: "2090-01-19", returnDate: "2090-02-02",
    }).where(eq(module.packagesTable.id, packageId));
    const wrong = { id: randomUUID(), packageId, outbound: "2090-01-19", returnDate: "2090-02-10", airline: "Wrong" };
    expect((await legacyRequest("/package-dates", "super", { ...wrong, capacity: 1 })).status).toBe(400);
    // A historic explicit link with a different return must not force the wrong trip.
    await module.db.insert(module.packageDatesTable).values(wrong);
    const get = async (path: string) => (await legacyRequest(path, "super", undefined, "GET")).json();
    expect((await get("/packages/" + packageId)).packageDates).toEqual([]);
    expect((await get("/package-dates?openOnly=true&packageId=" + packageId)).dates).toEqual([]);
    const draft = { packageId, fullName: "Example Traveller", checkoutId: randomUUID() };
    expect((await legacyRequest("/bookings", "user", { ...draft, packageDateId: wrong.id })).status).toBe(409);
    expect((await legacyRequest("/bookings", "user", draft)).status).toBe(201);
    const [before] = await module.db.query.bookingsTable.findMany();
    const path = "/admin/bookings/" + before.id;
    expect((await get(path + "/available-flights")).packageDates).toEqual([]);
    expect((await legacyRequest(path + "/available-flights", "user", undefined, "GET")).status).toBe(403);
    const flight = { ...wrong, id: randomUUID(), airline: "Right", returnDate: "2090-02-02", capacity: 1 };
    await module.db.insert(module.packageDatesTable).values(flight);
    expect((await get(path + "/available-flights")).packageDates).toMatchObject([{ id: flight.id, placesLeft: 1 }]);
    const assign = (id: string) => legacyRequest(path + "/upgrade-package", "super", {
      newPackageId: packageId, newPackageDateId: id, assignFlightOnly: true,
    });
    expect((await assign(wrong.id)).status).toBe(409);
    const attempts = await Promise.all([assign(flight.id), assign(flight.id)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await legacyRequest("/package-dates/" + flight.id, "super", { returnDate: wrong.returnDate }, "PUT")).status).toBe(409);
    expect(await module.db.query.bookingsTable.findMany()).toMatchObject([{
      packageId, packageDateId: flight.id, totalPrice: before.totalPrice, amountPaid: before.amountPaid, status: before.status,
    }]);
    expect(await module.db.query.paymentsTable.findMany()).toEqual([]);
  });

  it("keeps unrelated shared dates off dated Umrah offers, including stale selections", async () => {
    const packageId = await packageWithCapacity(6);
    await module.db.update(module.packagesTable).set({
      name: "19th January Luxury", departureDate: "2090-01-19", returnDate: "2090-02-02",
    }).where(eq(module.packagesTable.id, packageId));
    const flight = (outbound: string, returnDate: string) => ({
      id: randomUUID(), outbound, returnDate, outboundRoute: "KANO-JEDDAH", airline: "Fixture",
    });
    const wrong = flight("2090-01-05", "2090-01-19");
    const correct = flight("2090-01-19", "2090-02-02");
    await module.db.insert(module.packageDatesTable).values([wrong, correct, flight("2090-01-19", "2090-02-10")]);
    const get = async (suffix: string) => (await legacyRequest("/packages" + suffix, undefined, undefined, "GET")).json();
    for (const pkg of [(await get("?available=true")).packages[0], await get("/" + packageId)]) {
      expect(pkg.packageDates.map((d: { id: string }) => d.id)).toEqual([correct.id]);
    }
    const reserve = (packageDateId: string) => legacyRequest("/bookings", "user", { packageId, packageDateId, fullName: "Example Traveller" });
    expect((await reserve(wrong.id)).status).toBe(409);
    expect((await reserve(correct.id)).status).toBe(201);
  });

  it("limits the ground roster to authorized staff and confirmed, unarchived package details", async () => {
    const packageId = await packageWithCapacity(10);
    const staff = randomUUID();
    await module.db.insert(module.profilesTable).values({
      id: staff, clerkUserId: staff, email: "ground@example.test", fullName: "Saudi Staff", role: "staff",
    });
    const path = "/admin/ground-staff";
    const roster = (user: string) => legacyRequest(path, user, undefined, "GET");
    expect((await roster("user")).status).toBe(403);
    expect((await roster(staff)).status).toBe(403);
    const assign = (actor: string, permissions: string[]) =>
      legacyRequest("/admin/staff/" + staff + "/permissions", actor, { permissions }, "PUT");
    expect((await assign(staff, ["ground_staff"])).status).toBe(403);
    expect((await assign("super", ["ground_staff"])).status).toBe(200);
    const mine = await legacyRequest("/admin/staff/my-permissions", staff, undefined, "GET");
    expect((await mine.json()).permissions).toEqual(["ground_staff"]);
    const schedule = randomUUID();
    await module.db.insert(module.packageDatesTable).values({
      id: schedule, packageId, outbound: "2027-02-01", returnDate: "2027-02-07", outboundRoute: "LOS-JED",
    });
    const parent = randomUUID();
    const base = { packageId, packageDateId: schedule, totalPrice: "700000", amountPaid: "700000", status: "confirmed" as const };
    await module.db.insert(module.bookingsTable).values([
      { ...base, id: parent, fullName: "Lead", roomPreference: "Quad", reference: "TEST-123",
        passportNumber: "SECRET", notes: "SECRET", pilgrimDetails: JSON.stringify({ specialRequests: "Wheelchair", email: "SECRET" }),
        specialRequestAddons: [{ id: "two_person_room", name: "2-Person Room Upgrade", price: 500000, category: "accommodation" }] },
      { ...base, id: randomUUID(), parentBookingId: parent, pilgrimType: "child", firstName: "Junior", specialRequests: "Allergy",
        pilgrimDetails: JSON.stringify({ specialRequests: "SECRET" }) },
      { ...base, id: randomUUID(), isArchived: true }, { ...base, id: randomUUID(), status: "cancelled" },
      { ...base, id: randomUUID(), status: "pending" }, { ...base, id: randomUUID(), status: "completed" },
    ]);
    expect((await roster("super")).status).toBe(200);
    for (const route of ["/admin/bookings", "/admin/users", "/admin/staff", "/admin/packages/" + packageId + "/pilgrims"]) {
      expect((await legacyRequest(route, staff, undefined, "GET")).status).toBe(403);
    }
    const response = await roster(staff);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const rows = await response.json();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({
      name: "Lead", request: "Wheelchair", room: "Quad", departure: "2027-02-01", route: "LOS-JED",
      addons: [{ id: "two_person_room", name: "2-Person Room Upgrade", category: "accommodation" }],
    }));
    expect(rows).toContainEqual(expect.objectContaining({
      name: "Junior", request: "Allergy", lead: expect.objectContaining({ name: "Lead", request: "Wheelchair" }),
    }));
    expect(JSON.stringify(rows)).not.toMatch(/SECRET|price|passport|700000|500000/i);
    const details = path + "/" + parent;
    const profile = await legacyRequest(details, staff, undefined, "GET");
    expect(profile.status).toBe(200);
    expect(await profile.json()).toMatchObject({ passportNumber: "SECRET", hotels: [] });
    const room = { people: 2, mixed: false, verified: true };
    const check = (task: string, version: string, done = true) =>
      legacyRequest(details + "/check", staff, { task, done, version, ...(task === "arrival" && done ? { room } : {}) }, "PUT");
    const getLead = async () => (await (await roster(staff)).json()).find((item: any) => item.id === parent);
    const child = rows.find((item: any) => item.name === "Junior");
    expect(child.lead.upgradeStatus).toBe("paid");
    const childPath = path + "/" + child.id + "/check";
    const childArrival = { task: "arrival", version: child.checks.arrival.version, done: true, room };
    expect((await legacyRequest(childPath, staff, { ...childArrival, room: { ...room, people: 4 } }, "PUT")).status).toBe(422);
    expect((await legacyRequest(childPath, staff, childArrival, "PUT")).status).toBe(200);
    await module.db.update(module.bookingsTable).set({roomPreference: "Double"}).where(eq(module.bookingsTable.id, parent));
    const refreshed = (await (await roster(staff)).json()).find((item: any) => item.id === child.id);
    expect(refreshed.checks.arrival.done).toBe(false);
    expect((await legacyRequest(childPath, staff, childArrival, "PUT")).status).toBe(409);
    const initial = await getLead();
    expect((await check("visa", initial.checks.visa.version)).status).toBe(422);
    const updates = await Promise.all([1, 2].map(() => check("arrival", initial.checks.arrival.version)));
    expect(updates.map(r => r.status).sort()).toEqual([200, 409]);
    const checked = await getLead();
    expect(checked.checks.arrival).toMatchObject({ done: true, by: "Saudi Staff", room });
    expect((await check("arrival", checked.checks.arrival.version, false)).status).toBe(200);
    const pdf = "data:application/pdf;base64," + Buffer.from("%PDF-test").toString("base64");
    const visaId = randomUUID();
    await module.db.insert(module.visaApplicationsTable).values({
      id: visaId, bookingId: parent, status: "approved", visaDocumentUrl: pdf, ticketDocumentUrl: pdf,
    });
    const attached = await getLead();
    expect(attached).toMatchObject({ visaStatus: "approved", visaAvailable: true, ticketAvailable: true });
    expect(JSON.stringify(attached)).not.toContain("base64");
    for (const kind of ["visa", "ticket"]) {
      const file = await legacyRequest(details + "/documents/" + kind, staff, undefined, "GET");
      expect(file.headers.get("content-type")).toContain("application/pdf");
      expect((await check(kind, attached.checks[kind].version)).status).toBe(200);
    }
    const { uploadToR2 } = await import("../src/lib/r2");
    const portrait = "photos/" + randomUUID() + ".jpg";
    const replacement = "documents/ticket-" + randomUUID() + ".pdf";
    await uploadToR2(portrait, Buffer.from("portrait"), "image/jpeg", {owner: "user"});
    await uploadToR2(replacement, Buffer.from("%PDF-new"), "application/pdf", {owner: "admin"});
    const getDoc = (kind: string, actor = staff) => legacyRequest(details + "/documents/" + kind, actor, undefined, "GET");
    await module.db.update(module.bookingsTable).set({profilePhotoUrl: "/api/files/passports/scan.jpg"})
      .where(eq(module.bookingsTable.id, parent));
    expect((await getDoc("portrait")).status).toBe(404);
    await module.db.update(module.bookingsTable).set({profilePhotoUrl: "/api/files/" + portrait, ticketDocumentUrl: "/api/files/" + replacement})
      .where(eq(module.bookingsTable.id, parent));
    expect((await getDoc("portrait", "user")).status).toBe(403);
    expect(await (await getDoc("portrait")).text()).toBe("portrait");
    expect(await (await getDoc("ticket")).text()).toBe("%PDF-new");
    const replaced = await getLead();
    expect(replaced.checks).toMatchObject({ visa: { done: true }, ticket: { done: false } });
    expect((await check("ticket", replaced.checks.ticket.version)).status).toBe(200);
    await module.db.update(module.visaApplicationsTable).set({ status: "processing" }).where(eq(module.visaApplicationsTable.id, visaId));
    expect((await check("visa", (await getLead()).checks.visa.version)).status).toBe(422);
    await module.db.update(module.visaApplicationsTable).set({ visaDocumentUrl: null }).where(eq(module.visaApplicationsTable.id, visaId));
    expect((await getLead()).checks).toMatchObject({ visa: { done: false }, ticket: { done: true }, arrival: { done: false } });
    await module.db.update(module.bookingsTable).set({isArchived: true}).where(eq(module.bookingsTable.id, parent));
    expect((await legacyRequest(details, staff, undefined, "GET")).status).toBe(404);
    expect((await legacyRequest(details + "/documents/ticket", staff, undefined, "GET")).status).toBe(404);
    expect((await check("ticket", attached.checks.ticket.version)).status).toBe(404);
    expect((await assign("super", [])).status).toBe(200);
    expect((await legacyRequest(details, staff, undefined, "GET")).status).toBe(403);
    expect((await legacyRequest(details + "/documents/visa", staff, undefined, "GET")).status).toBe(403);
    expect((await check("arrival", initial.checks.arrival.version)).status).toBe(403);
    expect((await roster(staff)).status).toBe(403);
  });

  it("keeps a ground room conflict open through payment changes and requires a reviewed, compatible placement", async () => {
    const packageId = await packageWithCapacity(2);
    await module.db.update(module.packagesTable).set({ name: "Luxury Ramadan" }).where(eq(module.packagesTable.id, packageId));
    const id = randomUUID();
    await module.db.insert(module.bookingsTable).values({
      id, packageId, fullName: "Test guest", status: "confirmed", roomPreference: "Quad",
      totalPrice: "4000000", amountPaid: "3000000",
      specialRequestAddons: [{ id: "two_person_room", category: "accommodation", name: "Room upgrade", price: 1000000 }],
    });
    const path = "/admin/ground-staff";
    const read = async () => (await (await legacyRequest(path, "super", undefined, "GET")).json()).find((row: any) => row.id === id);
    const save = (row: any, patch: object) => legacyRequest(path + "/" + id + "/check", "super",
      { task: "arrival", version: row.checks.arrival.version, done: true, ...patch }, "PUT");
    const room = { people: 2, mixed: false, verified: true };
    const unpaid = await read();
    expect(unpaid.upgradeStatus).toBe("review");
    expect((await save(unpaid, { room })).status).toBe(422);
    expect((await save(unpaid, { done: false, flag: true })).status).toBe(200);
    const flagged = await read();
    expect(flagged.checks.arrival).toMatchObject({ flagged: true, done: false });
    await module.db.update(module.bookingsTable).set({ amountPaid: "4000000" }).where(eq(module.bookingsTable.id, id));
    expect((await save(flagged, { room })).status).toBe(409);
    const paid = await read();
    expect(paid.upgradeStatus).toBe("paid");
    expect(paid.checks.arrival.flagged).toBe(true);
    for (const proposal of [undefined, { ...room, mixed: true }, { ...room, people: 4 }, { ...room, verified: false }]) {
      expect((await save(paid, { room: proposal })).status).toBe(422);
    }
    expect((await save(paid, { room })).status).toBe(200);
    const resolved = await read();
    expect(resolved.checks.arrival).toMatchObject({ room, done: true, flagged: false });
    const audit = await module.pool.query("SELECT metadata FROM user_activity WHERE event_type='ground_staff_check' AND booking_id=$1", [id]);
    expect(audit.rows.map(r => r.metadata)).toEqual(expect.arrayContaining([
      expect.objectContaining({ flagged: true }), expect.objectContaining({ done: true, room }),
    ]));
    expect((await save(resolved, { flag: true, done: false })).status).toBe(200);
    await module.pool.query("DELETE FROM user_activity WHERE booking_id=$1", [id]);
    expect((await read()).checks.arrival).toMatchObject({ flagged: true, done: false });
  });

  it("rejects unpriced room selections and keeps Speed Train separate from accommodation", async () => {
    const packageId = await packageWithCapacity(4);
    const data = { packageId, fullName: "Guest" };
    for (const roomPreference of ["Single", "Triple", "Double"]) {
      expect((await legacyRequest("/bookings", "user", { ...data, roomPreference })).status).toBe(409);
    }
    const train = await legacyRequest("/bookings", "user", { ...data, specialRequestAddonIds: ["speed_train"], expectedTotal: 400000 });
    expect(train.status).toBe(201);
    expect(await train.json()).toMatchObject({
      roomPreference: "Quad", specialRequestTotal: 200000, roomSurcharge: 0,
      specialRequestAddons: [{ id: "speed_train", name: "Speed Train" }],
    });
    await module.db.update(module.packagesTable).set({ type: "ticket_only" }).where(eq(module.packagesTable.id, packageId));
    expect((await legacyRequest("/bookings", "other", { ...data, specialRequestAddonIds: ["two_person_room"] })).status).toBe(409);
  });

  it("prices the hotel upgrade using the saved package name and rejects stale checkout prices", async () => {
    const packageId = await packageWithCapacity(6);
    await module.db.update(module.packagesTable).set({ name: "November Luxury" }).where(eq(module.packagesTable.id, packageId));
    const data = { packageId, fullName: "Guest", specialRequestAddonIds: ["two_person_room"], pilgrimCount: 2 };
    expect((await legacyRequest("/bookings", "user", { ...data, expectedTotal: 1400000 })).status).toBe(409);
    const result = await legacyRequest("/bookings", "user", { ...data, expectedTotal: 2400000 });
    expect(result.status).toBe(201);
    const saved = await result.json();
    expect(saved.roomPreference).toBe("Double");
    expect(saved.specialRequestTotal).toBe(2000000);
    expect(saved.specialRequestAddons[0].price).toBe(1000000);
    await module.db.update(module.packagesTable).set({ name: "December Economy" }).where(eq(module.packagesTable.id, packageId));
    const economy = await legacyRequest("/bookings", "other", { ...data, expectedTotal: 2000000 });
    expect(economy.status).toBe(201);
    expect((await economy.json()).specialRequestTotal).toBe(1600000);
    const original = await legacyRequest("/bookings/" + saved.id, "user", undefined, "GET");
    expect((await original.json()).specialRequestTotal).toBe(2000000);
  });

  it("reserves the last place only once and releases a cancelled reservation once", async () => {
    const packageId = await packageWithCapacity(1);
    const responses = await Promise.all(["user", "other"].map((owner) => legacyRequest("/bookings", owner, { packageId, fullName: "Guest" })));
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    const booking = await responses.find((r) => r.ok)!.json();
    expect(booking.roomPreference).toBe("Quad");
    const winner = booking.userId;
    const cancelled = await Promise.all([1, 2].map(() => legacyRequest("/bookings/" + booking.id, winner, undefined, "DELETE")));
    expect(cancelled.map((r) => r.status)).toEqual([200, 200]);
    const [pkg] = await module.db.select().from(module.packagesTable).where(eq(module.packagesTable.id, packageId));
    expect(pkg.currentBookings).toBe(0);
  });

  it("prevents two web tabs reserving the same passport and allows another traveller or a cancelled retry", async () => {
    const packageId = await packageWithCapacity(5);
    const book = (passportNumber: string) => legacyRequest("/bookings", "user", {
      packageId, checkoutId: randomUUID(), fullName: "Example Guest", passportNumber,
    });
    const tabs = await Promise.all([book("A-1234567"), book("a1234567")]);
    expect(tabs.map(t => t.status).sort()).toEqual([201, 409]);
    const first = await tabs.find(t => t.ok)!.json();
    expect((await legacyRequest("/bookings", "user", {
      packageId, checkoutId: randomUUID(), fullName: "Parent", passportNumber: "P5555555",
      children: [{ firstName: "Child", lastName: "Guest", dateOfBirth: "2020-01-01", passportNumber: "P-5555555" }],
    })).status).toBe(400);
    const [pkg] = await module.db.select().from(module.packagesTable).where(eq(module.packagesTable.id, packageId));
    expect(pkg.currentBookings).toBe(1);
    expect((await book("B1234567")).status).toBe(201);
    expect((await legacyRequest("/bookings/" + first.id, "user", undefined, "DELETE")).status).toBe(200);
    expect((await book("A1234567")).status).toBe(201);
  });

  it("saves an entire group once using configured prices, and refuses an incomplete group", async () => {
    const packageId = await packageWithCapacity(2);
    const birth = new Date();
    birth.setUTCFullYear(birth.getUTCFullYear() - 8);
    const input = {
      packageId, checkoutId: randomUUID(), fullName: "Adult Guest", expectedTotal: 375000,
      children: [{ firstName: "Child", lastName: "Guest", dateOfBirth: birth.toISOString().slice(0, 10) }],
    };
    expect((await legacyRequest("/bookings", "user", { ...input, children: [{ firstName: "Child" }] })).status).toBe(400);
    const responses = await Promise.all([1, 2].map(() => legacyRequest("/bookings", "user", input)));
    expect(responses.map((r) => r.status)).toEqual([201, 201]);
    const [first, replay] = await Promise.all(responses.map((r) => r.json()));
    expect(first.id).toEqual(replay.id);
    expect(first.totalPrice).toBe(375000);
    const rows = await module.db.select().from(module.bookingsTable).where(eq(module.bookingsTable.packageId, packageId));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.parentBookingId === first.id)?.pilgrimType).toBe("child");
  });

  it.each(["admin", "agent"])("collects the full registered balance exactly once for %s", async role => {
    const packageId = await packageWithCapacity(2);
    const actor = role === "admin" ? "admin" : randomUUID();
    if (role === "agent") {
      await module.db.insert(module.profilesTable).values({ id: actor, clerkUserId: actor,
        fullName: "Payment Agent", email: actor + "@example.test", role: "agent" });
      await module.db.insert(module.agentsTable).values({
        id: randomUUID(), userId: actor, businessName: "Agency", status: "active",
      });
    }
    const register = (amountPaid: number) => legacyRequest(
      role === "admin" ? "/admin/book-pilgrim" : "/agent/register-client", actor,
      { packageId, firstName: "Sample", lastName: "Pilgrim", paymentMethod: "paystack", amountPaid,
        ...(role === "admin" ? { registrationId: randomUUID() } : { checkoutId: randomUUID() }) },
    );
    expect((await register(100)).ok).toBe(false);
    const saved = await register(0);
    expect(saved.status).toBe(201);
    const data = await saved.json();
    const bookingId = data.booking?.id ?? data.id;
    const booking = await module.db.query.bookingsTable.findFirst({ where: eq(module.bookingsTable.id, bookingId) });
    const full = Math.round(Number(booking!.totalPrice) * 100);
    expect(full).toBeGreaterThan(100);
    expect(Number(booking!.amountPaid)).toBe(0);
    const original = globalThis.fetch;
    const requests: any[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("api.paystack.co/transaction/initialize")) return original(url, options);
      const payload = JSON.parse(String(options?.body));
      requests.push(payload);
      return Response.json({ status: true, data: { reference: payload.reference,
        authorization_url: "https://checkout.paystack.com/checkout", access_code: "checkout" } });
    });
    const start = (extra = {}) => legacyRequest("/payments/paystack/initialize", actor, { bookingId, ...extra });
    expect((await start({ amount: 100 })).status).toBe(400);
    expect((await start()).ok).toBe(true);
    expect(requests).toHaveLength(1);
    const { reference, metadata, callback_url } = requests[0];
    expect(requests[0]).toMatchObject({ amount: full, currency: "NGN" });
    expect(callback_url).toBe("https://example.test/" + (role === "admin" ? "admin/book-pilgrim" : "agent/bookings") + "?paidBookingId=" + bookingId);
    const verify = () => legacyRequest("/payments/paystack/verify", actor, { bookingId, reference });
    gatewayPatch = { metadata, amount: full - 1 };
    expect((await verify()).ok).toBe(false);
    expect(Number((await module.db.query.bookingsTable.findFirst())!.amountPaid)).toBe(0);
    gatewayPatch.amount = full;
    const results = await Promise.all([verify(), verify()]);
    for (const response of results) expect(await response.json()).toMatchObject({
      verified: true, bookingConfirmed: true, balance: { amountPaid: full / 100, status: "confirmed" },
    });
    expect(await module.db.query.paystackSettlementsTable.findMany()).toHaveLength(1);
    expect((await start()).ok).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("reuses one Paystack checkout while retaining the records needed for settlement", async () => {
    const packageId = await packageWithCapacity(1);
    const booking = await (await legacyRequest("/bookings", "user", { packageId, fullName: "Guest" })).json();
    const originalFetch = globalThis.fetch;
    let initializations = 0;
    vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("api.paystack.co/transaction/initialize")) return originalFetch(url, options);
      initializations++;
      const { reference, callback_url } = JSON.parse(String(options?.body));
      expect(callback_url).toBe("https://example.test/dashboard/bookings/" + booking.id + "/pay");
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/package-session", access_code: "package-session" } });
    });
    const initialize = () => legacyRequest("/payments/paystack/initialize", "user", { bookingId: booking.id });
    const responses = await Promise.all([initialize(), initialize()]);
    expect(responses.some((r) => r.ok)).toBe(true);
    const first = await responses.find((r) => r.ok)!.json();
    gatewayPatch = {
      status: "abandoned", amount: 20000000,
      metadata: { type: "package_booking", bookingId: booking.id, userId: "user", packagePaymentId: first.payment.id },
    };
    expect((await (await initialize()).json()).reference).toBe(first.reference);
    expect(initializations).toBe(1);
    expect((await legacyRequest("/payments/paystack/verify", "user", {
      bookingId: "different", reference: first.reference,
    })).status).toBe(404);
    expect((await legacyRequest("/bookings/" + booking.id, "user", undefined, "DELETE")).status).toBe(409);
    expect((await module.db.select().from(module.paymentsTable).where(eq(module.paymentsTable.bookingId, booking.id)))).toHaveLength(1);
    vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
      if (String(url).includes("api.paystack.co/transaction/verify/")) {
        await module.db.update(module.bookingsTable).set({ amountPaid: "200000" }).where(eq(module.bookingsTable.id, booking.id));
      }
      return originalFetch(url, options);
    });
    const stale = await initialize();
    expect(stale.status).toBe(409);
    expect(await stale.json()).not.toHaveProperty("authorizationUrl");
  });

  it("again accepts payment or cancellation after an expired package session is verified unpaid", async () => {
    const packageId = await packageWithCapacity(2);
    const [renewal, cancellation] = await Promise.all(["Renew", "Cancel"].map(async (fullName) =>
      (await legacyRequest("/bookings", "user", { packageId, fullName })).json(),
    ));
    await module.db.insert(module.paymentsTable).values([renewal, cancellation].map((booking) => ({
      id: randomUUID(), bookingId: booking.id, userId: "user", amount: "200000",
      method: "paystack", reference: "RDH-EXPIRED-" + booking.id, checkoutAccessCode: "expired",
      checkoutUrl: "https://checkout.paystack.com/expired",
      createdAt: new Date(Date.now() - 300000), checkoutExpiresAt: new Date(Date.now() - 1000),
    })));
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("api.paystack.co/transaction/initialize")) return originalFetch(url, options);
      const { reference } = JSON.parse(String(options?.body));
      return Response.json({ status: true, data: {
        reference, authorization_url: "https://checkout.paystack.com/replacement", access_code: "replacement",
      } });
    });
    const initialize = () => legacyRequest("/payments/paystack/initialize", "user", { bookingId: renewal.id });
    gatewayPatch = { status: "ongoing", amount: 20000000, metadata: { bookingId: renewal.id, userId: "user" } };
    expect((await initialize()).status).toBe(409);
    gatewayPatch.status = "abandoned";
    const replaced = await initialize();
    expect(replaced.status).toBe(201);
    expect((await replaced.json()).accessCode).toBe("replacement");
    gatewayPatch.metadata = { bookingId: cancellation.id, userId: "user" };
    const cancelled = await legacyRequest("/bookings/" + cancellation.id, "user", undefined, "DELETE");
    expect(cancelled.status).toBe(200);
    const oldPayments = (await module.db.query.paymentsTable.findMany())
      .filter(({ reference }) => reference?.startsWith("RDH-EXPIRED-"));
    expect(oldPayments).toHaveLength(2);
    expect(oldPayments.every(({ checkoutRetiredAt }) => checkoutRetiredAt)).toBe(true);
  });

  it("requires verified payment to confirm a group and accepts a top-up after an upgrade", async () => {
    const oldPackage = await packageWithCapacity(2);
    const destination = await packageWithCapacity(1);
    const birthday = new Date();
    birthday.setUTCFullYear(birthday.getUTCFullYear() - 5);
    const creation = await legacyRequest("/bookings", "user", { packageId: oldPackage, fullName: "Parent",
      children: [{ firstName: "Child", lastName: "Guest", dateOfBirth: birthday.toISOString().slice(0, 10) }] });
    const booking = await creation.json();
    expect((await legacyRequest("/bookings/" + booking.id, "admin", { status: "confirmed" }, "PUT")).status).toBe(409);
    await module.db.insert(module.paymentsTable).values({
      id: randomUUID(), bookingId: booking.id, userId: "user", amount: "375000", status: "verified", method: "cash",
    });
    await module.db.update(module.bookingsTable).set({ amountPaid: "375000" }).where(eq(module.bookingsTable.id, booking.id));
    const confirm = await legacyRequest("/bookings/" + booking.id, "admin", { status: "confirmed" }, "PUT");
    expect(confirm.status).toBe(200);
    const [child] = await module.db.select().from(module.bookingsTable)
      .where(eq(module.bookingsTable.parentBookingId, booking.id));
    expect(child.status).toBe("confirmed");
    expect(child.idNumber).toBeTruthy();
    const visa = await module.db.query.visaApplicationsTable.findFirst({
      where: eq(module.visaApplicationsTable.bookingId, child.id),
    });
    expect(visa?.status).toBe("pending");

    const upgrade = () => legacyRequest("/admin/bookings/" + booking.id + "/upgrade-package", "admin", { newPackageId: destination });
    expect((await upgrade()).status).toBe(409);
    await module.db.update(module.packagesTable).set({ capacity: 2, price: "300000" })
      .where(eq(module.packagesTable.id, destination));
    const upgraded = await upgrade();
    expect(upgraded.status).toBe(200);
    expect((await upgraded.json()).booking.totalPrice).toBe(475000);
    const members = await module.db.query.bookingsTable.findMany();
    expect(members.every(({ packageId }) => packageId === destination)).toBe(true);
    expect(members.every(({ status }) => status === "pending")).toBe(true);
    const packages = await module.db.query.packagesTable.findMany();
    expect(packages.find(({ id }) => id === oldPackage)?.currentBookings).toBe(0);
    expect(packages.find(({ id }) => id === destination)?.currentBookings).toBe(2);

    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("api.paystack.co/transaction/initialize")) return originalFetch(url, options);
      const { reference, amount } = JSON.parse(String(options?.body));
      expect(amount).toBe(10000000);
      return Response.json({ status: true, data: {
        reference, authorization_url: "https://checkout.paystack.com/upgrade", access_code: "upgrade",
      } });
    });
    expect((await legacyRequest("/payments/paystack/initialize", "user", { bookingId: booking.id })).status).toBe(201);
  });

  it("keeps agent sign-in private on staff creation and retries", async () => {
    const id = randomUUID();
    const staff = randomUUID();
    await module.db.insert(module.profilesTable).values({
      id: staff, clerkUserId: staff, fullName: "Desk", email: staff + "@example.test", role: "staff",
    });
    const signup = { businessName: "Agency", fullName: "Agent Owner", email: id + "@example.test", phone: "0000000000" };
    const create = () => legacyRequest("/admin/agents/create", staff, signup);
    expect((await create()).status).toBe(403);
    await module.db.insert(module.staffPermissionsTable).values({ id: randomUUID(), userId: staff, permission: "agents" });
    vi.stubEnv("CLERK_SECRET_KEY", "test-only");
    const provider = vi.fn(async () => Response.json({ id }));
    vi.stubGlobal("fetch", provider);
    try {
      const first = await create();
      expect(first.status).toBe(201);
      const saved = await first.json();
      expect(saved.profile.role).toBe("agent");
      expect(saved).not.toHaveProperty("tempPassword");
      const retry = await (await create()).json();
      expect(retry.agent.id).toBe(saved.agent.id);
      expect(retry).not.toHaveProperty("tempPassword");
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await legacyRequest("/agents/wallet", id, undefined, "GET")).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("activates an agency, its dashboard and exactly one wallet together without changing staff roles", async () => {
    const owner = randomUUID(), agency = randomUUID(), invalid = randomUUID();
    await module.db.insert(module.profilesTable).values({
      id: owner, clerkUserId: owner, email: owner + "@example.test", fullName: "Owner", role: "user",
    });
    await module.db.insert(module.agentsTable).values([
      { id: agency, userId: owner, businessName: "Old application", status: "pending" },
      { id: invalid, userId: "admin", businessName: "Protected", status: "pending" },
    ]);
    const update = (id: string, status: string) => legacyRequest("/admin/agents/" + id + "/status", "admin", { status }, "PUT");
    const wallet = () => legacyRequest("/agents/wallet", owner, undefined, "GET");
    expect((await wallet()).status).toBe(403);
    expect((await update(invalid, "active")).status).toBe(409);
    expect((await update(agency, "active")).status).toBe(200);
    expect((await legacyRequest("/agents/" + agency + "/approve", "admin", {status: "active"}, "PUT")).status).toBe(200);
    expect((await (await legacyRequest("/auth/profile", owner, undefined, "GET")).json()).role).toBe("agent");
    expect((await wallet()).status).toBe(200);
    expect(await module.db.query.agentWalletsTable.findMany({ where: eq(module.agentWalletsTable.agentId, agency) })).toHaveLength(1);
    expect((await update(agency, "suspended")).status).toBe(200);
    expect((await wallet()).status).toBe(403);
  });

  it("accepts shared Umrah flights and rejects unavailable dates before reserving places or debiting agents", async () => {
    const packageId = await packageWithCapacity(6);
    const otherPackage = await packageWithCapacity(2);
    const agentId = randomUUID(), schedule = randomUUID(), closed = randomUUID(), past = randomUUID(), other = randomUUID();
    await module.db.insert(module.agentsTable).values({ id: agentId, userId: "user", businessName: "Agency", status: "active" });
    await module.db.insert(module.agentWalletsTable).values({ id: randomUUID(), agentId, balance: "500000" });
    const future = { outbound: "2099-01-01", returnDate: "2099-01-10", outboundRoute: "KANO-JEDDAH" };
    await module.db.insert(module.packageDatesTable).values([
      { ...future, id: schedule },
      { ...future, id: closed, status: "closed" },
      { ...future, id: past, outbound: "2000-01-01", returnDate: "2000-01-10" },
      { ...future, id: other, packageId: otherPackage },
    ]);
    const submit = (packageDateId: string) => {
      const body = { packageId, packageDateId, firstName: "Example", lastName: "Traveller", paymentMethod: "paystack" };
      return Promise.all([
        legacyRequest("/admin/book-pilgrim", "admin", { ...body, registrationId: randomUUID() }),
        legacyRequest("/bookings", "other", { ...body, checkoutId: randomUUID() }),
        legacyRequest("/agent/register-client", "user", { ...body, checkoutId: randomUUID() }),
        legacyRequest("/agent/register-client", "user", { ...body, paymentMethod: "wallet", checkoutId: randomUUID() }),
      ]);
    };
    for (const invalid of [closed, past, other]) {
      expect((await submit(invalid)).map(r => r.status)).toEqual([400, 409, 400, 400]);
    }
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(0);
    expect(Number((await module.db.query.agentWalletsTable.findFirst())?.balance)).toBe(500000);
    expect((await submit(schedule)).map(r => r.status)).toEqual([201, 201, 201, 201]);
    expect((await module.db.query.bookingsTable.findMany()).map(row => row.packageDateId)).toEqual(Array(4).fill(schedule));
    const booked = await module.db.query.bookingsTable.findFirst();
    const expiredChange = await legacyRequest("/admin/bookings/" + booked!.id + "/upgrade-package", "admin",
      { newPackageId: otherPackage, newPackageDateId: past });
    expect((await expiredChange.json()).error).toMatch(/flight schedule is no longer available/i);
  });

  it("replays legacy registration IDs and orders concurrent repeat passports across packages", async () => {
    const { createBooking } = await import("../src/services/registration/RegistrationService");
    const input = { packageId: await packageWithCapacity(2), firstName: "Guest", passportNumber: "A-1234567",
      registrationId: randomUUID(), registeredByStaffId: "admin", paymentMethod: "paystack" };
    const original = await createBooking(input);
    const retry = await createBooking({...input, reusedPreviousProfile: false});
    expect(retry.replayed).toBe(true);
    expect(retry.booking.id).toBe(original.booking.id);
    const ids = [input.packageId, await packageWithCapacity(1)];
    const saved = await Promise.all(ids.map(packageId => createBooking({...input, packageId,
      registrationId: randomUUID(), passportNumber: "a1234567"})));
    expect(saved.map(r => r.booking.customData.registrationNumber).sort()).toEqual([2, 3]);
    await module.db.update(module.bookingsTable).set({isArchived:true}).where(eq(module.bookingsTable.id, original.booking.id));
    const history = await legacyRequest("/admin/passports/history?passport=A1234567", "admin", undefined, "GET");
    expect(await history.json()).toMatchObject({previousCount:2, nextRegistrationNumber:3,
      latestRecord: {passportCopyUrl:null, profilePhotoUrl:null}});
  });

  it("saves exactly one staff booking on concurrent registration retries and rejects changed input", async () => {
    const packageId = await packageWithCapacity(1);
    const body = { registrationId: randomUUID(), firstName: "Guest", packageId, paymentMethod: "paystack" };
    const save = (firstName = "Guest") => legacyRequest("/admin/book-pilgrim", "admin", { ...body, firstName });
    const [a, b] = await Promise.all([save(), save()]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await a.json()).booking.id).toBe((await b.json()).booking.id);
    expect((await save("Another")).status).toBe(409);
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(1);
    expect((await module.db.query.packagesTable.findFirst())?.currentBookings).toBe(1);
  });

  it("rejects invalid commissions before account creation, application approval and updates", async () => {
    const invalid = { commissionType: "percentage", commissionRate: 200000 };
    const id = randomUUID();
    await module.db.insert(module.agentsTable).values({ id, userId: "user", businessName: "Test", status: "pending", commissionType: "percentage", commissionRate: "5" });
    for (const [path, method] of [
      ["/admin/agents/create", "POST"], ["/admin/agent-applications/" + id + "/approve", "PUT"],
      ["/admin/agents/" + id + "/commission", "PUT"], ["/agents/" + id + "/approve", "PUT"],
    ]) {
      const r = await legacyRequest(path, "admin", { ...invalid, status: "active" }, method);
      expect(r.status).toBe(400);
      expect((await r.json()).error).toContain("100%");
    }
    const saved = await module.db.query.agentsTable.findFirst({ where: eq(module.agentsTable.id, id) });
    expect(saved.status).toBe("pending");
    expect(Number(saved.commissionRate)).toBe(5);
  });

  it("charges the full child fare identically across website, admin, and agent flows before agent discounts and honors a zero package override", async () => {
    const packageId = await packageWithCapacity(8);
    const agentId = randomUUID();
    await module.db.update(module.packagesTable).set({ pricingOverrides: {} }).where(eq(module.packagesTable.id, packageId));
    await module.db.insert(module.siteSettingsTable).values({ key: "child_infant_pricing", value: { childPrice: 50000, infantPrice: 25000 } });
    await module.db.insert(module.agentsTable).values({ id: agentId, userId: "user", businessName: "Test agency", status: "active", commissionRate: "10", commissionType: "percentage" });
    await module.db.insert(module.agentWalletsTable).values({ id: randomUUID(), agentId, balance: "500000" });
    const childDob = new Date(Date.now() - 5 * 365 * 86400000).toISOString().slice(0, 10);
    const body = { packageId, firstName: "Child", lastName: "Guest", pilgrimType: "child" };
    // Website self-service: adult (200000) + child full fare (50000) = 250000
    const web = await legacyRequest("/bookings", "user", {
      packageId, fullName: "Parent Guest", firstName: "Parent", lastName: "Guest",
      children: [{ firstName: "Child", lastName: "Guest", dateOfBirth: childDob }],
    });
    expect(web.status).toBe(201);
    expect(Number((await web.json()).totalPrice)).toBe(250000);
    // Admin / staff assisted registration: child pays full fare (50000), not pkg.price + 50000
    const staff = await legacyRequest("/admin/book-pilgrim", "admin", { ...body, paymentMethod: "paystack" });
    expect(Number((await staff.json()).booking.totalPrice)).toBe(50000);
    // Agent wallet registration: 10% commission applied to full child fare (50000 -> 45000)
    const paid = await legacyRequest("/agent/register-client", "user", { ...body, paymentMethod: "wallet", checkoutId: randomUUID(), expectedWalletAmount: 45000 });
    expect(paid.status).toBe(201);
    expect((await paid.json()).newWalletBalance).toBe(455000);
    // Package override childPrice: 0 is honored as a zero full fare everywhere
    await module.db.update(module.packagesTable).set({ pricingOverrides: { childPrice: 0 } }).where(eq(module.packagesTable.id, packageId));
    const online = await legacyRequest("/agent/register-client", "user", { ...body, paymentMethod: "paystack", checkoutId: randomUUID() });
    expect(Number((await online.json()).totalPrice)).toBe(0);
    const webZero = await legacyRequest("/bookings", "user", {
      packageId, fullName: "Parent Zero", firstName: "Parent", lastName: "Zero",
      children: [{ firstName: "Child", lastName: "Zero", dateOfBirth: childDob }],
    });
    expect(webZero.status).toBe(201);
    expect(Number((await webZero.json()).totalPrice)).toBe(200000);
    // Admin settings endpoint rejects negative/malformed child fare settings
    expect((await legacyRequest("/admin/settings/child_infant_pricing", "admin", { value: { childPrice: -10 } }, "PUT")).status).toBe(400);
    expect((await legacyRequest("/admin/settings/child_infant_pricing", "admin", { value: { childPrice: 950000, infantPrice: 0 } }, "PUT")).status).toBe(200);
  });

  it("binds an expiring wallet approval to one staff member, agent, booking and amount", async () => {
    const packageId = await packageWithCapacity(4);
    const agentId = randomUUID(), staff = randomUUID(), owner = randomUUID();
    await module.db.insert(module.profilesTable).values([
      { id: staff, clerkUserId: staff, fullName: "Desk", email: "desk@example.test", role: "staff" },
      { id: owner, clerkUserId: owner, fullName: "Owner", email: "owner@example.test", role: "agent" },
    ]);
    await module.db.insert(module.agentsTable).values({ id: agentId, userId: owner, businessName: "Agency", status: "active" });
    await module.db.insert(module.agentWalletsTable).values({ id: randomUUID(), agentId, balance: "300000" });
    const assign = (permissions: string[]) => legacyRequest("/admin/staff/" + staff + "/permissions", "super", { permissions }, "PUT");
    await assign(["register_pilgrim", "payments"]);
    const create = async (firstName: string, requestWalletApproval = true) => {
      const r = await legacyRequest("/admin/book-pilgrim", staff, { packageId, agentId, firstName, lastName: "Guest", paymentMethod: "paystack", requestWalletApproval });
      expect(r.status).toBe(201);
      return (await r.json()).booking.id;
    };
    const bookingId = await create("First"), other = await create("Other");
    const url = "/payments/wallet/approvals";
    const list = async (user: string) => (await (await legacyRequest(url, user, undefined, "GET")).json()).items;
    const approve = (snapshot: string, minutes = 60) => legacyRequest(url, owner, { bookingId, snapshot, minutes });
    const debit = (checkoutId: string, user = staff, amount = 200000, id = bookingId) =>
      legacyRequest("/payments/admin-record", user, { method: "approved_wallet", bookingId: id, checkoutId, amount });
    expect(await list(staff)).toHaveLength(0);
    const online = await create("Paystack", false);
    expect((await list(owner)).map((item: any) => item.bookingId)).not.toContain(online);
    expect((await legacyRequest(url, owner, { bookingId: online, minutes: 15, snapshot: "unrequested" })).status).toBe(409);
    const { snapshot } = (await list(owner)).find((r: any) => r.bookingId === bookingId);
    expect((await legacyRequest(url, "admin", { bookingId, snapshot, minutes: 15 })).status).toBe(403);
    expect((await approve(snapshot, 1441)).status).toBe(400);
    expect((await debit(randomUUID())).status).toBe(409);
    const first = await approve(snapshot, 1440);
    expect(first.status).toBe(200);
    const { id } = await first.json();
    expect((await list(staff))[0].approvalId).toBe(id);
    expect((await debit(id, "admin")).status).toBe(403);
    expect((await debit(id, staff, 1)).status).toBe(409);
    expect((await debit(id, staff, 200000, other)).status).toBe(409);
    expect((await legacyRequest(url, owner, { bookingId, revokeId: id })).status).toBe(200);
    expect((await debit(id)).status).toBe(409);
    const revoked = (await (await approve(snapshot)).json()).id;
    for (const status of ["blocked", "active"]) {
      expect((await legacyRequest("/admin/agents/" + agentId + "/status", "admin", {status}, "PUT")).status).toBe(200);
    }
    expect((await debit(revoked)).status).toBe(409);
    const expired = (await (await approve(snapshot)).json()).id;
    await module.pool.query("UPDATE wallet_approvals SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 hour' WHERE id=$1", [expired]);
    expect((await debit(expired)).status).toBe(409);
    const stale = (await (await approve(snapshot)).json()).id;
    await module.pool.query("UPDATE bookings SET full_name='Updated traveller' WHERE id=$1", [bookingId]);
    expect((await debit(stale)).status).toBe(409);
    expect((await approve(snapshot)).status).toBe(409);
    const fresh = (await list(owner)).find((r: any) => r.bookingId === bookingId);
    const active = (await (await approve(fresh.snapshot)).json()).id;
    await assign(["register_pilgrim"]);
    expect((await debit(active)).status).toBe(403);
    await assign(["register_pilgrim", "payments"]);
    const response = await Promise.all([debit(active), debit(active)]);
    expect(response.map(r => r.status)).toEqual([201, 201]);
    expect((await module.db.query.walletTransactionsTable.findMany()).length).toBe(1);
    expect(Number((await module.db.query.agentWalletsTable.findFirst())!.balance)).toBe(100000);
    expect((await list(staff))).toHaveLength(0);
    expect((await module.db.query.bookingsTable.findFirst({ where: eq(module.bookingsTable.id, bookingId) }))?.status).toBe("confirmed");
  });

  it("replays agent registration under a single reservation and rejects reuse with changed details", async () => {
    const packageId = await packageWithCapacity(1);
    await module.db.insert(module.agentsTable).values({
      id: randomUUID(), userId: "user", businessName: "Fixture Travel", status: "active",
    });
    const request = { checkoutId: randomUUID(), packageId, firstName: "Example", lastName: "Client",
      paymentMethod: "paystack" };
    const register = (payload = request) => legacyRequest("/agent/register-client", "user", payload);
    const [first, second] = await Promise.all([register(), register()]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect((await first.json()).id).toBe((await second.json()).id);
    expect((await register({ ...request, firstName: "Changed" })).status).toBe(409);
    expect(await module.db.query.bookingsTable.findMany()).toHaveLength(1);
    expect((await module.db.query.packagesTable.findFirst())?.currentBookings).toBe(1);
  });

  it("calculates the agent room price and debits initial registration once", async () => {
    const packageId = await packageWithCapacity(4);
    const agentId = randomUUID();
    await module.db.insert(module.agentsTable).values({
      id: agentId, userId: "user", businessName: "Test agent", status: "active",
    });
    await module.db.insert(module.agentWalletsTable).values({ id: randomUUID(), agentId, balance: "750000" });
    await module.db.insert(module.siteSettingsTable).values({ key: "room_surcharges", value: { double: 15000 } });
    const body = { checkoutId: randomUUID(), packageId, firstName: "Example", lastName: "Client",
      roomPreference: "Double", specialRequestAddonIds: ["two_person_room"], roomSurcharge: -500000, paymentMethod: "wallet" };
    expect((await legacyRequest("/agent/register-client", "user", { ...body, roomPreference: "Single" })).status).toBe(400);
    expect((await legacyRequest("/agent/register-client", "user", { ...body, specialRequestAddonIds: [] })).status).toBe(400);
    const stale = await legacyRequest("/agent/register-client", "user", { ...body, expectedWalletAmount: 690000 });
    expect(stale.status).toBe(400);
    expect(await module.db.query.walletTransactionsTable.findMany()).toHaveLength(0);
    const register = () => legacyRequest("/agent/register-client", "user", { ...body, expectedWalletAmount: 700000 });
    const [first, repeat] = await Promise.all([register(), register()]);
    expect([first.status, repeat.status]).toEqual([201, 201]);
    expect((await first.json()).reference).toBe((await repeat.json()).reference);
    expect(Number((await module.db.query.agentWalletsTable.findFirst())?.balance)).toBe(50000);
    expect(await module.db.query.walletTransactionsTable.findMany()).toHaveLength(1);
  });

  it("releases an expired unpaid group once across concurrent maintenance runs", async () => {
    const packageId = await packageWithCapacity(2);
    const created = await legacyRequest("/bookings", "user", {
      packageId, fullName: "Guest", children: [{ firstName: "Example", lastName: "Child", dateOfBirth: "2022-01-01" }],
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    await module.db.update(module.bookingsTable).set({ capacityHoldExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(module.bookingsTable.id, id));
    const { expirePackageHolds } = await import("../src/services/payments/packageHolds");
    await Promise.all([expirePackageHolds(), expirePackageHolds()]);
    expect((await module.db.query.bookingsTable.findMany()).map((row) => row.status)).toEqual(["cancelled", "cancelled"]);
    expect((await module.db.query.packagesTable.findFirst())?.currentBookings).toBe(0);
  });

  it("restores only payments archived with the booking", async () => {
    const bookingId = await packageFixture([]);
    const offline = { bookingId, userId: "user", amount: "50000", method: "cash" as const, status: "verified" as const };
    await module.db.insert(module.paymentsTable).values([
      { id: randomUUID(), ...offline, reference: "individually-archived", isArchived: true },
      { id: randomUUID(), ...offline, reference: "archive-with-parent" },
    ]);
    expect((await legacyRequest(`/bookings/${bookingId}/archive`, "admin", {}, "PUT")).status).toBe(200);
    expect((await legacyRequest(`/bookings/${bookingId}/restore`, "admin", {}, "PUT")).status).toBe(200);
    const payments = await module.db.query.paymentsTable.findMany();
    expect(payments.find((payment) => payment.reference === "individually-archived")?.isArchived).toBe(true);
    expect(payments.find((payment) => payment.reference === "archive-with-parent")?.isArchived).toBe(false);
    expect(Number((await module.db.query.bookingsTable.findFirst())?.amountPaid)).toBe(50000);
  });

  it("asks for a file reupload when a scan supplied inline document data", async () => {
    const packageId = await packageWithCapacity(1);
    const response = await legacyRequest("/bookings", "user", {
      packageId, fullName: "Guest", passportCopyUrl: "data:image/jpeg;base64," + "A".repeat(3000),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Upload the passport copy again");
  });
});

it("requires an active account and a staff grant for protected booking operations", async () => {
  const staffId = randomUUID();
  await module.db.insert(module.profilesTable).values({
    id: staffId, clerkUserId: staffId, email: "staff@example.test", fullName: "Staff fixture", role: "staff",
  });
  try {
    const bank = () => legacyRequest("/admin/bank-accounts", staffId, undefined, "GET");
    expect((await bank()).status).toBe(403);
    await module.db.insert(module.staffPermissionsTable).values({ id: randomUUID(), userId: staffId, permission: "bank_accounts" });
    expect((await bank()).status).toBe(200);
    await module.db.update(module.profilesTable).set({ accountStatus: "suspended" })
      .where(eq(module.profilesTable.id, staffId));
    expect((await bank()).status).toBe(403);
    const bookingId = await packageFixture([]);
    expect((await legacyRequest(`/bookings/${bookingId}`, staffId, undefined, "GET")).status).toBe(404);
  } finally {
    await module.db.delete(module.staffPermissionsTable).where(eq(module.staffPermissionsTable.userId, staffId));
    await module.db.delete(module.profilesTable).where(eq(module.profilesTable.id, staffId));
  }
});

it("paginates a pilgrim’s private documents and keeps customer uploads separate from issued files", async () => {
  const root = baseUrl.replace(/\/ota$/, "");
  const get = (path: string, user = "user") => legacyRequest(path, user, undefined, "GET");
  const ids: string[] = [];
  const staff = randomUUID();
  await module.db.insert(module.profilesTable).values({
    id: staff, clerkUserId: staff, email: "finance@example.test", fullName: "Finance fixture", role: "staff",
  });
  await module.db.insert(module.staffPermissionsTable).values({ id: randomUUID(), userId: staff, permission: "payments" });
  for (const [type, folder] of [
    ["passport", "passports"], ["vaccine_certificate", "documents"], ["payment_receipt", "receipts"],
  ] as const) {
    const form = new FormData();
    form.set("folder", folder);
    form.set("file", new Blob(["%PDF-1.4\n%%EOF"], { type: "application/pdf" }), "test.pdf");
    const file = await httpFetch(root + "/files/upload", {
      method: "POST", headers: { "x-test-user": "user" }, body: form,
    });
    expect(file.status).toBe(200);
    const { url } = await file.json();
    const body = { type, url, fileName: "test.pdf" };
    expect((await legacyRequest("/documents", "other", body)).status).toBe(400);
    expect((await legacyRequest("/documents", "user", { ...body, type: "visa" })).status).toBe(400);
    const saved = await legacyRequest("/documents", "user", body);
    expect(saved.status).toBe(201);
    const doc = await saved.json();
    expect(doc).toMatchObject({ ...body, status: "pending" });
    ids.push(doc.id);
    const download = await get(url.slice(4), staff);
    expect(download.status).toBe(type === "payment_receipt" ? 200 : 404);
    await download.arrayBuffer();
  }
  // A timestamp tie must not cause missing or repeated rows across page boundaries.
  await module.pool.query("UPDATE documents SET created_at=now() WHERE user_id='user'");
  ids.sort().reverse();
  for (const offset of [0, 2]) {
    const page = await get(`/documents?limit=2&offset=${offset}`);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    const list = await page.json();
    expect(list.total).toBe(3);
    expect(list.documents.map((d: { id: string }) => d.id)).toEqual(ids.slice(offset, offset + 2));
  }
  expect(await (await get("/documents", "other")).json()).toEqual({ documents: [], total: 0 });
  expect((await get("/documents/" + ids[0], "other")).status).toBe(403);
  const detail = await get("/documents/" + ids[0]);
  expect(detail.status).toBe(200);
  expect(detail.headers.get("cache-control")).toBe("private, no-store");
});

it("requires private upload ownership and prevents shared caching", async () => {
  const { uploadToR2 } = await import("../src/lib/r2");
  const key = "passports/" + randomUUID() + ".pdf";
  await uploadToR2(key, Buffer.from("fixture"), "application/pdf", { owner: "user" });
  const file = "/files/" + key;
  expect((await legacyRequest(file, undefined, undefined, "GET")).status).toBe(401);
  expect((await legacyRequest(file, "other", undefined, "GET")).status).toBe(404);
  const owned = await legacyRequest(file, "user", undefined, "GET");
  expect(owned.status).toBe(200);
  expect(owned.headers.get("cache-control")).toBe("private, no-store");
  expect(await owned.text()).toBe("fixture");
});

it("allows an ownerless historical file only when staff links it to a booking", async () => {
  const bookingId = await packageFixture([]);
  const { uploadToR2 } = await import("../src/lib/r2");
  const key = "documents/" + randomUUID() + ".pdf";
  await uploadToR2(key, Buffer.from("fixture"), "application/pdf");
  const url = "/api/files/" + key;
  const path = "/files/" + key;
  await module.pool.query(
    "INSERT INTO legacy_upload_grants (url, booking_id, user_id) VALUES ($1, $2, 'user')",
    [url, bookingId],
  );
  expect((await legacyRequest(path, "user", undefined, "GET")).status).toBe(404);
  await module.db.insert(module.visaApplicationsTable).values({
    id: randomUUID(), bookingId, visaDocumentUrl: url, status: "approved",
  });
  expect((await legacyRequest(path, "user", undefined, "GET")).status).toBe(200);
  expect((await legacyRequest(path, "other", undefined, "GET")).status).toBe(404);
});

async function packageFixture(references = ["RDH-package"]) {
  const packageId = randomUUID(),
    bookingId = randomUUID();
  await module.db.insert(module.packagesTable).values({
    id: packageId,
    name: "Test package",
    type: "umrah",
    description: "Test",
    price: "200000",
    durationDays: 5,
    departureDate: "2027-01-01",
    returnDate: "2027-01-06",
    capacity: 10,
    maxCapacity: 10,
  });
  await module.db.insert(module.bookingsTable).values({
    id: bookingId,
    userId: "user",
    packageId,
    totalPrice: "200000",
    fullName: "Test User",
  });
  if (references.length) await module.db.insert(module.paymentsTable).values(
    references.map((reference) => ({
      id: randomUUID(),
      userId: "user",
      bookingId,
      reference,
      amount: "100000",
      method: "paystack" as const,
      status: "pending" as const,
    })),
  );
  gatewayPatch = {
    metadata: { bookingId, userId: "user", type: "package_booking" },
  };
  return bookingId;
}
describe("dashboard reconciliation", () => {
  it("reports only verified collections and excludes expired or retired payment attempts", async () => {
    const bookingId = await packageFixture([]);
    const base = { userId: "user", bookingId, method: "paystack" as const, amount: "550.25" };
    await module.db.insert(module.paymentsTable).values([
      { ...base, id: randomUUID(), status: "verified" },
      { ...base, id: randomUUID(), status: "verified", isArchived: true },
      { ...base, id: randomUUID(), status: "pending" },
      { ...base, id: randomUUID(), status: "pending", checkoutRetiredAt: new Date() },
      { ...base, id: randomUUID(), status: "pending", checkoutExpiresAt: new Date(0) },
      { ...base, id: randomUUID(), status: "rejected" },
    ]);
    const activity = await legacyRequest("/dashboard/activity", "admin", undefined, "GET");
    expect((await activity.json()).activities.filter((entry: {type:string}) => entry.type === "payment_received")).toHaveLength(1);
    const response = await legacyRequest("/payments/stats", "admin", undefined, "GET");
    expect(await response.json()).toMatchObject({
      totalAmount: 550.25, verifiedCount: 1, pendingCount: 1, pendingAmount: 550.25, rejectedCount: 1,
    });
  });
  it("scopes analytics by Lagos registration and verification dates independently", async () => {
    const id = await packageFixture([]);
    const createdAt = new Date("2024-01-31T23:00:00Z");
    const [booking] = await module.db.update(module.bookingsTable)
      .set({ status: "confirmed", createdAt, pilgrimCount: 2 })
      .where(eq(module.bookingsTable.id, id)).returning();
    await module.db.insert(module.bookingsTable).values({
      id: randomUUID(), userId: "user", packageId: booking.packageId, parentBookingId: id,
      status: "confirmed", createdAt, totalPrice: "0", fullName: "Included child", pilgrimCount: 1,
    });
    await module.db.insert(module.paymentsTable).values({
      id: randomUUID(), bookingId: id, userId: "user", reference: randomUUID(),
      amount: "200000", status: "verified", method: "wallet", createdAt,
      verifiedAt: new Date("2024-02-29T23:00:00Z"),
    });
    const report = async (month: string) => {
      const res = await legacyRequest("/admin/analytics?period=month&year=2024&month=" + month, "admin", undefined, "GET");
      expect(res.status).toBe(200);
      return res.json();
    };
    const feb = await report("02");
    expect(feb).toMatchObject({ totalBookings: 1, newPilgrims: 3, expectedRevenue: 200000, collectedRevenue: 0, conversionRate: 100 });
    expect(feb.revenueByPeriod).toHaveLength(29);
    expect(feb.revenueByPeriod[0].revenue).toBe(200000);
    const march = await report("03");
    expect(march).toMatchObject({ totalBookings: 0, collectedRevenue: 200000, expectedRevenue: 0 });
    expect(march.revenueByPeriod[0].collected).toBe(200000);
  });

  it("checks live account, agency and page permissions on dashboard reads", async () => {
    const staff = randomUUID(), owner = randomUUID(), agency = randomUUID();
    await module.db.insert(module.profilesTable).values([
      { id: staff, clerkUserId: staff, fullName: "Desk", email: "desk-sec@example.test", role: "staff" },
      { id: owner, clerkUserId: owner, fullName: "Owner", email: "owner-sec@example.test", role: "agent" },
    ]);
    await module.db.insert(module.agentsTable).values({ id: agency, userId: owner, businessName: "Agency", status: "active" });
    const get = (path: string, id: string) => legacyRequest(path, id, undefined, "GET");
    expect((await get("/dashboard/admin-overview", staff)).status).toBe(403);
    expect((await get("/dashboard/activity", staff)).status).toBe(403);
    expect((await get("/dashboard/agent-overview", "user")).status).toBe(403);
    expect((await get("/dashboard/agent-overview", owner)).status).toBe(200);
    await module.db.update(module.agentsTable).set({ status: "suspended" }).where(eq(module.agentsTable.id, agency));
    expect((await get("/dashboard/agent-overview", owner)).status).toBe(403);
    await module.db.update(module.profilesTable).set({ accountStatus: "blocked" }).where(eq(module.profilesTable.id, owner));
    for (const path of ["/my-visa", "/dashboard/summary", "/dashboard/amendments", "/dashboard/my-trips"])
      expect([403, 404]).toContain((await get(path, owner)).status);
  });

  it("requires approval authority and a recorded reason for commission overrides", async () => {
    const staff = randomUUID(), owner = randomUUID(), agentId = randomUUID();
    await module.db.insert(module.profilesTable).values([
      { id: staff, clerkUserId: staff, fullName: "Desk", email: "desk-commission@example.test", role: "staff" },
      { id: owner, clerkUserId: owner, fullName: "Owner", email: "owner-commission@example.test", role: "agent" },
    ]);
    await module.db.insert(module.agentsTable).values({ id: agentId, userId: owner, businessName: "Agency", status: "active" });
    await packageFixture([]);
    const packageId = (await module.db.query.packagesTable.findFirst())!.id;
    const assign = (permissions: string[]) => legacyRequest("/admin/staff/" + staff + "/permissions", "super", { permissions }, "PUT");
    const create = (commissionReason?: string) => legacyRequest("/admin/book-pilgrim", staff, {
      packageId, agentId, firstName: "First", lastName: "Guest", customCommission: 10000, commissionReason,
    });
    await assign(["register_pilgrim"]);
    expect((await create("Approved terms")).status).toBe(403);
    await assign(["register_pilgrim", "commission_approve"]);
    expect((await create()).status).toBe(400);
    const response = await create("Approved terms");
    expect(response.status).toBe(201);
    const audit = await module.db.query.userActivityTable.findFirst({
      where: eq(module.userActivityTable.eventType, "commission_override"),
    });
    expect(audit).toMatchObject({ userId: staff, metadata: { amount: 10000, reason: "Approved terms" } });
  });

  it("stores issued visa and ticket PDFs privately and serves the linked traveller", async () => {
    const bookingId = await packageFixture([]);
    const visa = await (await legacyRequest("/admin/visa", "super", { bookingId })).json();
    const form = new FormData();
    for (const field of ["visa", "ticket"]) {
      form.set(field, new Blob(["%PDF-1.4 " + field], {type:"application/pdf"}), field + ".pdf");
    }
    const root = baseUrl.replace(/\/ota$/, "");
    const uploaded = await httpFetch(root + "/admin/upload", { method: "POST", headers: {"x-test-user":"super"}, body: form });
    expect(uploaded.status).toBe(200);
    const {visaUrl, ticketUrl} = await uploaded.json();
    const download = (url: string) => legacyRequest(url.slice(4), "user", undefined, "GET");
    expect((await download(ticketUrl)).status).toBe(404);
    const editBookingTicket = (ticketDocumentUrl: string) =>
      legacyRequest("/bookings/" + bookingId, "super", {ticketDocumentUrl}, "PUT");
    expect((await editBookingTicket(visaUrl)).status).toBe(400);
    expect((await editBookingTicket("/api/uploads/tickets/old.pdf")).status).toBe(400);
    const saved = await legacyRequest("/admin/visa/" + visa.id, "super", {
      updatedAt: visa.updatedAt, visaDocumentUrl: visaUrl, ticketDocumentUrl: ticketUrl,
    }, "PUT");
    expect(saved.status).toBe(200);
    const previous = await saved.json();
    const booking = () => module.db.query.bookingsTable.findFirst({where: eq(module.bookingsTable.id, bookingId)});
    expect((await booking())?.ticketDocumentUrl).toBe(ticketUrl);
    expect(await (await download(ticketUrl)).text()).toBe("%PDF-1.4 ticket");
    expect(await (await download(visaUrl)).text()).toBe("%PDF-1.4 visa");
    const replacement = await httpFetch(root + "/admin/upload", { method: "POST", headers: {"x-test-user":"super"}, body: form });
    const corrected = (await replacement.json()).ticketUrl;
    expect((await editBookingTicket(corrected)).status).toBe(200);
    const getVisa = async () => (await (await legacyRequest("/my-visa", "user", undefined, "GET")).json()).visas[0];
    const latest = await getVisa();
    expect(latest.ticketDocumentUrl).toBe(corrected);
    expect((await download(ticketUrl)).status).toBe(404);
    const editVisa = (updatedAt: string, ticketDocumentUrl: string) =>
      legacyRequest("/admin/visa/" + visa.id, "super", {updatedAt, ticketDocumentUrl}, "PUT");
    expect((await editVisa(previous.updatedAt, ticketUrl)).status).toBe(409);
    expect((await editVisa(latest.updatedAt, "")).status).toBe(200);
    expect((await booking())?.ticketDocumentUrl).toBeNull();
    expect((await getVisa()).ticketDocumentUrl).toBeNull();
    expect((await download(corrected)).status).toBe(404);
  });

  it("rejects inactive providers and serializes first assignment against provider deletion", async () => {
    const bookingId = await packageFixture([]);
    const provider = await (await legacyRequest("/admin/visa-providers", "super", { name: "Visa desk" })).json();
    const path = "/admin/visa-providers/" + provider.id;
    const visa = await (await legacyRequest("/admin/visa", "super", { bookingId })).json();
    const assign = () => legacyRequest("/admin/visa/" + visa.id, "super",
      { providerId: provider.id, updatedAt: visa.updatedAt }, "PUT");
    expect((await legacyRequest(path, "super", {status:"inactive"}, "PUT")).status).toBe(200);
    expect((await assign()).status).toBe(409);
    expect((await legacyRequest(path, "super", {status:"active"}, "PUT")).status).toBe(200);
    const [assigned, deleted] = await Promise.all([assign(), legacyRequest(path, "super", undefined, "DELETE")]);
    expect([assigned.status, deleted.status].sort()).toEqual([200, 409]);
    const saved = await module.db.query.visaApplicationsTable.findFirst({where: eq(module.visaApplicationsTable.id, visa.id)});
    const retained = await module.db.query.visaProvidersTable.findFirst({where: eq(module.visaProvidersTable.id, provider.id)});
    expect(saved?.providerId).toBe(assigned.ok ? provider.id : null);
    expect(!!retained).toBe(assigned.ok);
  });

  it("assigns active visa providers, protects assignments and keeps staff notes private", async () => {
    const bookingId = await packageFixture([]);
    const provider = await (await legacyRequest("/admin/visa-providers", "super", { name: "Travel desk" })).json();
    const visa = await (await legacyRequest("/admin/visa", "super", { bookingId })).json();
    const assign = (providerId: string) => legacyRequest("/admin/visa/" + visa.id, "super",
      { providerId, notes: "Internal", updatedAt: visa.updatedAt }, "PUT");
    expect((await assign(randomUUID())).status).toBe(409);
    expect(await (await assign(provider.id)).json()).toMatchObject({providerId: provider.id});
    expect((await assign("")).status).toBe(409);
    expect((await legacyRequest("/admin/visa-providers/" + provider.id, "super", undefined, "DELETE")).status).toBe(409);
    await module.db.update(module.bookingsTable).set({ticketDocumentUrl:"/api/files/documents/test.pdf"}).where(eq(module.bookingsTable.id, bookingId));
    const result = await (await legacyRequest("/my-visa", "user", undefined, "GET")).json();
    expect(result.visas[0].ticketDocumentUrl).toBe("/api/files/documents/test.pdf");
    expect(result.visas[0]).not.toHaveProperty("notes");
  });

  it("prevents duplicate visas, unpaid approvals and forged processor attribution", async () => {
    const bookingId = await packageFixture([]);
    const create = () => legacyRequest("/admin/visa", "super", { bookingId });
    const results = await Promise.all([create(), create()]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const visa = await results.find(r => r.status === 201)!.json();
    expect(visa.status).toBe("awaiting_payment");
    const approve = () => legacyRequest("/admin/visa/" + visa.id, "super", { status: "approved", updatedAt: visa.updatedAt, processedBy: "other" }, "PUT");
    expect((await approve()).status).toBe(409);
    await module.db.update(module.bookingsTable).set({ status: "confirmed", amountPaid: "200000" }).where(eq(module.bookingsTable.id, bookingId));
    await module.db.update(module.visaApplicationsTable).set({status: "pending"}).where(eq(module.visaApplicationsTable.id, visa.id));
    expect(await (await approve()).json()).toMatchObject({ status: "approved", processedBy: "super" });
  });
  it("allows passport filters without disclosing agent or staff records", async () => {
    const staff = randomUUID(), owner = randomUUID(), agentId = randomUUID();
    await module.db.insert(module.profilesTable).values([
      { id: staff, clerkUserId: staff, fullName: "Desk", email: "desk-filter@example.test", role: "staff" },
      { id: owner, clerkUserId: owner, fullName: "Owner", email: "owner-filter@example.test", role: "agent" },
    ]);
    await module.db.insert(module.agentsTable).values({ id: agentId, userId: owner, businessName: "Agency", status: "active" });
    const query = () => legacyRequest("/admin/passports/filters", staff, undefined, "GET");
    expect((await query()).status).toBe(403);
    await legacyRequest("/admin/staff/" + staff + "/permissions", "super", { permissions: ["passports"] }, "PUT");
    const options = await (await query()).json();
    expect(options.agents).toContainEqual({ id: agentId, businessName: "Agency" });
    expect(options.staff).toContainEqual({ id: staff, fullName: "Desk" });
    expect((await legacyRequest("/admin/staff", staff, undefined, "GET")).status).toBe(403);
  });

  it("protects wallet payments and serializes competing restorations", async () => {
    const bookingId = await packageFixture([]);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    await module.db.insert(module.paymentsTable).values(ids.map((id, i) => ({
      id, userId: "user", bookingId, amount: "100000", reference: id,
      method: i ? "cash" as const : "wallet" as const, status: "verified" as const, isArchived: i !== 0,
    })));
    await module.db.update(module.bookingsTable).set({ amountPaid: "100000" }).where(eq(module.bookingsTable.id, bookingId));
    expect((await legacyRequest(`/payments/${ids[0]}/archive`, "super", {}, "PUT")).status).toBe(409);
    const results = await Promise.all(ids.slice(1).map(id =>
      legacyRequest(`/payments/${id}/restore`, "super", {}, "PUT")));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(Number((await module.db.query.bookingsTable.findFirst())?.amountPaid)).toBe(200000);
  });

  it("rejects stale visa saves and approves only eligible applications once", async () => {
    const bookingId = await packageFixture([]);
    const rows = await module.db.insert(module.visaApplicationsTable).values(
      ["pending", "rejected", "approved", "awaiting_payment"].map(status => ({ id: randomUUID(), bookingId, status }))
    ).returning();
    const visa = rows[0]!;
    const saves = await Promise.all(["first", "second"].map(notes =>
      legacyRequest(`/admin/visa/${visa.id}`, "super", { updatedAt: visa.updatedAt, notes }, "PUT")));
    expect(saves.map(r => r.status).sort()).toEqual([200, 409]);
    const unpaid = await legacyRequest("/admin/visa/bulk-approve", "super", { ids: [visa.id] });
    expect(await unpaid.json()).toMatchObject({ count: 0 });
    await module.db.update(module.bookingsTable).set({ status: "confirmed", amountPaid: "200000" }).where(eq(module.bookingsTable.id, bookingId));
    const bulk = await legacyRequest("/admin/visa/bulk-approve", "super", { ids: [...rows.map(v => v.id), visa.id, randomUUID()] });
    expect(await bulk.json()).toMatchObject({ count: 1, skipped: 4 });
    expect((await module.db.query.visaApplicationsTable.findFirst({ where: eq(module.visaApplicationsTable.id, rows[1]!.id) }))?.status).toBe("rejected");
  });
});

describe("shared Paystack payment isolation", () => {
  it("binds a gateway transaction ID across OTA and package settlement", async () => {
    await create();
    const { fulfill } = await import("../src/services/ota/booking");
    expect((await fulfill(booking.reference)).status).toBe("confirmed");

    const bookingId = await packageFixture();
    const response = await legacyRequest("/payments/paystack/verify", "user", { reference: "RDH-package" });
    expect(response.status).toBe(409);
    const saved = await module.db.query.bookingsTable.findFirst({ where: eq(module.bookingsTable.id, bookingId) });
    expect(Number(saved?.amountPaid)).toBe(0);
    expect(await module.db.query.paystackSettlementsTable.findMany()).toHaveLength(1);
  });
  it("disables new package checkouts while allowing an existing payment to settle", async () => {
    await packageFixture();
    const newBooking = await packageFixture([]);
    await module.db.insert(module.siteSettingsTable).values({ id: randomUUID(), key: "paystack_enabled", value: false });
    const start = await legacyRequest("/payments/paystack/initialize", "user", { bookingId: newBooking });
    expect(start.status).toBe(503);
    const fixture = await module.db.query.paymentsTable.findFirst();
    gatewayPatch.metadata = { type: "package_booking", bookingId: fixture!.bookingId, userId: "user" };
    expect((await legacyRequest("/payments/paystack/verify", "user", { reference: "RDH-package" })).status).toBe(200);
  });
  it("defers a manual package credit while a Paystack checkout can still settle", async () => {
    const bookingId = await packageFixture();
    const checkout = await module.db.query.paymentsTable.findFirst();
    await module.db.update(module.paymentsTable).set({
      checkoutUrl: "https://checkout.paystack.com/active",
      checkoutExpiresAt: new Date(Date.now() + 100000),
    }).where(eq(module.paymentsTable.id, checkout!.id));
    const response = await legacyRequest("/payments/admin-record", "admin", {
      bookingId, amount: 100000, method: "cash", markVerified: true,
    });
    expect(response.status).toBe(409);
    expect(await module.db.query.paymentsTable.findMany()).toHaveLength(1);
  });
  it("rejects customer-created online and wallet credits", async () => {
    const bookingId = await packageFixture();
    for (const method of ["paystack", "wallet"])
      expect(
        (
          await legacyRequest("/payments", "user", {
            bookingId,
            amount: 100000,
            method,
            reference: "stolen",
          })
        ).status,
      ).toBe(400);
    expect((await module.db.query.paymentsTable.findMany()).length).toBe(1);
  });
  it("rejects an OTA transaction replayed against a package record", async () => {
    await create();
    const bookingId = await packageFixture([booking.reference]);
    gatewayPatch = {
      metadata: { otaBookingId: booking.id, type: "ota_booking" },
    };
    expect(
      (
        await legacyRequest("/payments/paystack/verify", "user", {
          reference: booking.reference,
        })
      ).status,
    ).toBe(402);
    expect(
      Number((await module.db.query.bookingsTable.findFirst())?.amountPaid),
    ).toBe(0);
    expect(bookingId).toBeTruthy();
  });
  it("rejects mismatched gateway currency, mode, owner and purpose", async () => {
    const bookingId = await packageFixture();
    const valid = {
      metadata: { bookingId, userId: "user", type: "package_booking" },
    };
    for (const patch of [
      { currency: "USD" },
      { domain: "live" },
      { amount: 1 },
      { status: "reversed" },
      { reference: "other" },
      { metadata: { bookingId, userId: "other" } },
      { metadata: { bookingId, userId: "user", type: "wallet_funding" } },
    ]) {
      gatewayPatch = { ...valid, ...patch };
      expect(
        (
          await legacyRequest("/payments/paystack/verify", "user", {
            reference: "RDH-package",
          })
        ).status,
      ).toBe("reference" in patch ? 503 : 402);
    }
    expect(
      Number((await module.db.query.bookingsTable.findFirst())?.amountPaid),
    ).toBe(0);
  });
  it("fails closed for duplicate historical payment references", async () => {
    await packageFixture(["duplicate", "duplicate"]);
    expect(
      (
        await legacyRequest("/payments/paystack/verify", "user", {
          reference: "duplicate",
        })
      ).status,
    ).toBe(409);
    expect(
      Number((await module.db.query.bookingsTable.findFirst())?.amountPaid),
    ).toBe(0);
  });
  it("credits one payment once under concurrent verification and signed webhook replay", async () => {
    await packageFixture();
    const body = JSON.stringify({
      event: "charge.success",
      data: { reference: "RDH-package" },
    });
    const signature = createHmac("sha512", "sk_test_fake")
      .update(body)
      .digest("hex");
    const deliveries = Array.from({ length: 5 }, () =>
      httpFetch(`${baseUrl.replace(/\/ota$/, "")}/payments/paystack/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-paystack-signature": signature,
        },
        body,
      }),
    );
    const responses = await Promise.all([
      ...deliveries,
      ...Array.from({ length: 5 }, () =>
        legacyRequest("/payments/paystack/verify", "user", {
          reference: "RDH-package",
        }),
      ),
    ]);
    expect(responses.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(
      Number((await module.db.query.bookingsTable.findFirst())?.amountPaid),
    ).toBe(100000);
    expect(await module.db.query.paystackSettlementsTable.findMany()).toHaveLength(1);
    // The activity insert finishes after the payment response.
    await vi.waitFor(async () => {
      expect(await module.db.query.userActivityTable.findMany()).toHaveLength(1);
    }, { timeout: 3000 });
  });
  it("retains both concurrent partial payments and confirms exactly one booking", async () => {
    await packageFixture(["part-one", "part-two"]);
    const responses = await Promise.all(
      ["part-one", "part-two"].map((reference) =>
        legacyRequest("/payments/paystack/verify", "user", { reference }),
      ),
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const snapshots = await Promise.all(responses.map(r => r.json()));
    expect(snapshots.map(r => r.balance.amountPaid).sort()).toEqual([100000, 200000]);
    for (const result of snapshots) {
      expect(result.payment).toMatchObject({ amount: 100000, status: "verified", reference: result.reference });
      expect(result.bookingConfirmed).toBe(result.balance.amountPaid === 200000);
    }
    const saved = await module.db.query.bookingsTable.findFirst();
    expect(Number(saved?.amountPaid)).toBe(200000);
    expect(saved?.status).toBe("confirmed");
    expect(
      (await module.db.query.visaApplicationsTable.findMany()).length,
    ).toBe(1);
  });
  it("rejects forged webhooks and empty-secret signatures", async () => {
    await packageFixture();
    const body = JSON.stringify({
      event: "charge.success",
      data: { reference: "RDH-package" },
    });
    const url = `${baseUrl.replace(/\/ota$/, "")}/payments/paystack/webhook`;
    const send = (signature: string) =>
      httpFetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-paystack-signature": signature,
        },
        body,
      });
    expect((await send("0".repeat(128))).status).toBe(401);
    await module.db
      .insert(module.siteSettingsTable)
      .values({ id: randomUUID(), key: "paystack_secret_key", value: "" });
    expect(
      (await send(createHmac("sha512", "").update(body).digest("hex"))).status,
    ).toBe(401);
    expect(
      Number((await module.db.query.bookingsTable.findFirst())?.amountPaid),
    ).toBe(0);
  });
  it("prevents manual approval and admin creation of unverified online credits", async () => {
    const bookingId = await packageFixture();
    const payment = await module.db.query.paymentsTable.findFirst();
    expect(
      (
        await legacyRequest(
          `/payments/${payment!.id}/verify`,
          "super",
          { status: "verified" },
          "PUT",
        )
      ).status,
    ).toBe(409);
    for (const method of ["paystack", "wallet"])
      expect(
        (
          await legacyRequest("/payments/admin-record", "super", {
            bookingId,
            method,
            amount: 100000,
            markVerified: true,
          })
        ).status,
      ).toBe(400);
    expect(
      Number((await module.db.query.bookingsTable.findFirst())?.amountPaid),
    ).toBe(0);
  });
  it("blocks cross-origin payment mutations", async () => {
    const response = await httpFetch(
      `${baseUrl.replace(/\/ota$/, "")}/payments/paystack/verify`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          origin: "https://attacker.test",
          "x-test-user": "user",
        },
        body: JSON.stringify({ reference: "unknown" }),
      },
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("rolls back a competing wallet debit without overdrawing or crediting the losing booking", async () => {
    const first = await packageFixture([]),
      second = await packageFixture([]);
    const agentId = randomUUID();
    await module.db.insert(module.agentsTable).values({
      id: agentId,
      userId: "user",
      businessName: "Test agent",
      status: "active",
    });
    await module.db
      .insert(module.agentWalletsTable)
      .values({ id: randomUUID(), agentId, balance: "100000" });
    await module.db.update(module.bookingsTable).set({ agentId });
    const attempts = [first, second].map((bookingId) => ({
      bookingId, amount: 75000, method: "wallet", checkoutId: randomUUID(),
    }));
    const submit = (attempt: typeof attempts[number]) =>
      legacyRequest("/payments/admin-record", "user", attempt);
    const responses = await Promise.all(attempts.map(submit));
    const winner = responses.findIndex((response) => response.status === 201);
    expect(winner).toBeGreaterThanOrEqual(0);
    expect((await submit(attempts[winner])).status).toBe(201);
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    // The loser can hit the balance check before or during the guarded debit.
    const rejected = responses.find((r) => r.status !== 201)!;
    expect([400, 409]).toContain(rejected.status);
    expect((await rejected.json()).error).toContain("Insufficient wallet balance");
    expect(
      Number((await module.db.query.agentWalletsTable.findFirst())?.balance),
    ).toBe(25000);
    expect(
      (await module.db.query.walletTransactionsTable.findMany()).length,
    ).toBe(1);
    const bookings = await module.db.query.bookingsTable.findMany();
    expect(
      bookings.map((b) => Number(b.amountPaid)).sort((a, b) => a - b),
    ).toEqual([0, 75000]);

    // Archival is administrative only. It must never refund or repeat a settled debit.
    const payment = (await module.db.query.paymentsTable.findFirst())!;
    expect(payment.method).toBe("wallet");
    const put = (path: string) => legacyRequest(path, "super", {}, "PUT");
    expect((await put(`/payments/${payment.id}/archive`)).status).toBe(409);
    for (const action of ["archive", "restore"]) {
      expect((await put(`/bookings/${payment.bookingId}/${action}`)).status).toBe(200);
      const paidBooking = await module.db.query.bookingsTable.findFirst({
        where: eq(module.bookingsTable.id, payment.bookingId),
      });
      expect(Number(paidBooking?.amountPaid)).toBe(75000);
      expect(Number((await module.db.query.agentWalletsTable.findFirst())?.balance)).toBe(25000);
      const ledger = await module.db.query.walletTransactionsTable.findMany();
      expect(ledger).toHaveLength(1);
      expect(Number(ledger[0].amount)).toBe(-75000);
    }
    expect((await module.db.query.paymentsTable.findFirst())?.isArchived).toBe(false);
  });
});
async function deliverDuffel(type: string, object: Record<string, unknown>) {
  const { saveOtaConfig } = await import("../src/services/ota/config");
  await saveOtaConfig({ webhookTestSecret: "test-webhook-private==" }, "super");
  const body = JSON.stringify({
      id: `wev_${randomUUID()}`,
      idempotency_key: randomUUID(),
      type,
      live_mode: false,
      data: { object },
    }),
    t = String(Math.floor(Date.now() / 1000));
  const signature = `t=${t},v1=${createHmac("sha256", "test-webhook-private==").update(`${t}.`).update(body).digest("hex")}`;
  const service = await import("../src/services/ota/duffelWebhooks");
  await service.receiveDuffel(Buffer.from(body), signature, "test");
  await service.processDuffelEvents();
}
describe("OTA authorization and payments", () => {
  it.each([false, true])(
    "issues and downloads a live Bilalsadasub ticket while the primary provider stays in test (booking timeout %s)",
    async (bookingTimeout) => {
      const livePaymentKey = "sk_live_bilal_fixture";
      vi.stubEnv("BILALSADASUB_PAYSTACK_LIVE_SECRET_KEY", livePaymentKey);
      try {
        const saved = await request(
          "/admin/settings",
          "super",
          {
            bilalMode: "live",
            bilalSalesEnabled: true,
            bilalLiveToken: "bilal_live_fixture",
          },
          "PUT",
        );
        expect(saved.status).toBe(200);
        expect((await saved.json()).settings).toMatchObject({
          mode: "test",
          bilalMode: "live",
          bilalSalesEnabled: true,
          bilalLiveToken: "",
        });
        const departureDate = new Date(Date.now() + 86400000)
          .toISOString()
          .slice(0, 10);
        const fallback = globalThis.fetch;
        let issued = false;
        let purchases = 0;
        const supplierOrder = () => ({
          reference: "FL_fixture",
          my_trans_id: booking.id,
          origin: "LOS",
          destination: "ABV",
          departure_date: departureDate,
          trip_type: "oneway",
          cabin: "economy",
          pnr: issued ? "ABC123" : null,
          status: issued ? "ticketed" : "reserved",
          currency: "NGN",
          amount: 105000,
          addons_fee: 0,
          tickets: issued ? [{ number: "0572101234567" }] : [],
        });
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL, init?: RequestInit) => {
            const url = new URL(input);
            if (url.hostname === "api.paystack.co") {
              expect(init?.headers).toMatchObject({
                Authorization: `Bearer ${livePaymentKey}`,
              });
              if (url.pathname === "/integration/payment_session_timeout")
                return fallback(input, init);
              if (url.pathname.endsWith("initialize")) {
                expect(JSON.parse(String(init.body))).toMatchObject({
                  reference: booking.reference,
                  amount: 11_000_000,
                });
                return fallback(input, init);
              }
              return Response.json({
                status: true,
                data: {
                  id: 101,
                  status: "success",
                  domain: "live",
                  currency: "NGN",
                  amount: 11_000_000,
                  reference: booking.reference,
                  metadata: { otaBookingId: booking.id, type: "ota_booking" },
                },
              });
            }
            if (url.hostname !== "bilalsadasub.com")
              return fallback(input, init);
            expect(init?.headers).toMatchObject({
              Authorization: "Token bilal_live_fixture",
            });
            if (url.pathname.endsWith("/search"))
              return Response.json({
                status: "success",
                data: [
                  {
                    flight_id: "OF_fixture",
                    airline: "Air Peace",
                    price: 100000,
                    currency: "NGN",
                    cabin: "economy",
                    departure: `${departureDate}T08:00`,
                    arrival: `${departureDate}T09:05`,
                    stops: 0,
                  },
                ],
              });
            if (url.pathname.endsWith("/book")) {
              purchases++;
              expect(JSON.parse(String(init?.body))).toMatchObject({
                flight_id: "OF_fixture",
                my_trans_id: booking.id,
                passengers: [
                  {
                    passenger_type: "adult",
                    first_name: "Test",
                    gender: "male",
                  },
                ],
              });
              if (bookingTimeout)
                throw new Error("simulated response loss after wallet debit");
            }
            if (url.pathname.endsWith("/bookings"))
              return Response.json({
                status: "success",
                data: [supplierOrder()],
              });
            if (url.pathname.endsWith("/ticket"))
              return new Response("%PDF-1.4\nfixture", {
                headers: { "Content-Type": "application/pdf" },
              });
            return Response.json({ status: "success", data: supplierOrder() });
          }),
        );
        const search = await request("/flights/search", undefined, {
          origin: "LOS",
          destination: "ABV",
          departureDate,
          adults: 1,
        });
        const { checkoutOfferId } = (await search.json()).estimatedFares[0];
        const created = await request("/bookings", "user", {
          kind: "flight",
          offerId: checkoutOfferId,
          expectedTotalKobo: 11_000_000,
          acceptedTerms: true,
          contact: { email: "user@example.test", phone: "+2348012345678" },
          travellers: [
            {
              id: "pas_1",
              given_name: "Test",
              family_name: "Traveller",
              born_on: "1990-01-01",
              title: "mr",
              gender: "m",
              email: "user@example.test",
              phone_number: "+2348012345678",
            },
          ],
        });
        expect(created.status).toBe(201);
        booking = (await created.json()).booking;
        expect(booking).toMatchObject({
          supplier: "bilalsadasub",
          mode: "live",
          amountKobo: 11_000_000,
          providerOfferId: null,
        });
        expect(booking.offer).not.toHaveProperty("domesticQuote");
        expect(
          (await request(`/bookings/${booking.id}/pay`, "user", {})).status,
        ).toBe(200);
        const webhookBody = JSON.stringify({
          event: "charge.success",
          data: {
            reference: booking.reference,
            metadata: { otaBookingId: booking.id },
          },
        });
        for (const [key, status] of [
          ["sk_test_fake", 401],
          [livePaymentKey, 200],
        ] as const) {
          const webhook = await httpFetch(`${baseUrl}/payments/webhook`, {
            method: "POST",
            body: webhookBody,
            headers: {
              "content-type": "application/json",
              "x-paystack-signature": createHmac("sha512", key)
                .update(webhookBody)
                .digest("hex"),
            },
          });
          expect(webhook.status).toBe(status);
        }
        const { processOtaPayments } =
          await import("../src/services/ota/paymentQueue");
        await Promise.all([
          processOtaPayments(),
          request(`/bookings/${booking.id}/complete`, "user", {}),
        ]);
        expect(purchases).toBe(1);
        expect(
          (await request(`/bookings/${booking.id}/ticket`, "user")).status,
        ).toBe(404);
        issued = true;
        const confirmed = await request(
          `/bookings/${booking.id}/refresh`,
          "user",
          {},
        );
        expect((await confirmed.json()).booking).toMatchObject({
          status: "confirmed",
          pricing: {
            supplierKobo: 10_500_000,
            expectedSupplierKobo: 10_000_000,
          },
          amountKobo: 11_000_000,
        });
        const changes = (
          await (await request("/admin/fare-changes?mode=live", "super")).json()
        ).changes;
        expect(changes).toHaveLength(1);
        expect(changes[0].details).toMatchObject({
          match: "wallet_debit",
          previousSupplierKobo: 10_000_000,
          currentSupplierKobo: 10_500_000,
          currentTotalKobo: 11_000_000,
        });
        expect(
          (await request(`/bookings/${booking.id}/ticket`, "other")).status,
        ).toBe(404);
        const pdf = await request(`/bookings/${booking.id}/ticket`, "user");
        expect(pdf.headers.get("content-type")).toBe("application/pdf");
        expect(await pdf.text()).toMatch(/^%PDF-/);
        expect(purchases).toBe(1);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it("activates domestic estimates on saving a key and keeps those fares out of checkout", async () => {
    const credentials = { bilalTestToken: "sk_test_domestic_fixture" };
    expect(
      (await request("/admin/settings", "admin", credentials, "PUT")).status,
    ).toBe(403);
    const saved = await request("/admin/settings", "super", credentials, "PUT");
    expect(saved.status).toBe(200);
    expect((await saved.json()).settings).toMatchObject({
      bilalFlightsEnabled: true,
      bilalTestToken: "",
      bilalTestTokenSet: true,
    });
    const row = await module.db.query.siteSettingsTable.findFirst({
      where: eq(module.siteSettingsTable.key, "ota_config"),
    });
    expect(JSON.stringify(row?.value)).not.toContain(
      credentials.bilalTestToken,
    );
    const fallback = globalThis.fetch;
    const departureDate = new Date(Date.now() + 86400000)
      .toISOString()
      .slice(0, 10);
    let supplierFare = 85500;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = new URL(input);
        if (url.hostname !== "bilalsadasub.com") return fallback(input, init);
        expect(init?.headers).toMatchObject({
          Authorization: `Token ${credentials.bilalTestToken}`,
        });
        return Response.json({
          status: "success",
          data: url.pathname.endsWith("/airports")
            ? []
            : [
                {
                  flight_id: "OF_domestic",
                  airline: "Air Peace",
                  price: supplierFare,
                  currency: "NGN",
                  cabin: "economy",
                  departure: `${departureDate}T08:00`,
                  arrival: `${departureDate}T09:05`,
                  stops: 0,
                },
              ],
        });
      }),
    );
    expect(
      (
        await request("/admin/suppliers/bilalsadasub/check", "admin", {
          mode: "test",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("/admin/suppliers/bilalsadasub/check", "super", {
          mode: "test",
        })
      ).status,
    ).toBe(200);
    const search = await request("/flights/search", undefined, {
      origin: "LOS",
      destination: "ABV",
      departureDate,
      adults: 1,
    });
    expect(search.status).toBe(200);
    const result = await search.json();
    expect(result.estimatedFares).toMatchObject([
      { airline: "Air Peace", estimatedTotalKobo: 9_405_000 },
    ]);
    expect(JSON.stringify(result)).not.toContain("OF_domestic");
    expect((await request("/flights/offers/OF_domestic", "user")).status).toBe(
      400,
    );
    const checkout = await request("/bookings", "user", {
      kind: "flight",
      offerId: "OF_domestic",
      expectedTotalKobo: 9_405_000,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [{}],
    });
    expect(checkout.status).toBe(400);
    expect(await module.db.query.otaBookingsTable.findMany()).toHaveLength(0);
    const token = result.estimatedFares[0].fareCheckToken;
    expect(typeof token).toBe("string");
    const tampered = `${token[0] === "A" ? "B" : "A"}${token.slice(1)}`;
    expect(
      (
        await request("/flights/estimates/check", undefined, {
          token: tampered,
        })
      ).status,
    ).toBe(400);
    supplierFare = 90000;
    const rechecks = await Promise.all([
      request("/flights/estimates/check", undefined, { token }),
      request("/flights/estimates/check", undefined, { token }),
    ]);
    for (const refreshed of rechecks) {
      expect(refreshed.status).toBe(200);
      expect(await refreshed.json()).toEqual({
        status: "available",
        match: "same_offer",
        estimatedTotalKobo: 9_900_000,
      });
    }
    expect(
      (await request("/admin/fare-changes?mode=test", "admin")).status,
    ).toBe(403);
    const live = await request("/admin/fare-changes?mode=live", "super");
    expect((await live.json()).changes).toEqual([]);
    const sandbox = await request("/admin/fare-changes?mode=test", "super");
    const { changes } = await sandbox.json();
    expect(changes).toHaveLength(1);
    expect(changes[0].details).toMatchObject({
      previousSupplierKobo: 8_550_000,
      currentSupplierKobo: 9_000_000,
      previousTotalKobo: 9_405_000,
      currentTotalKobo: 9_900_000,
    });
    expect(JSON.stringify(changes)).not.toContain("OF_domestic");
  });
  it("reports confirmed earnings from the saved checkout and separates sandbox and live", async () => {
    const settings = await request(
      "/admin/settings",
      "super",
      {
        flightMarkupPercent: 10,
        bilalMarkupPercent: 15,
      },
      "PUT",
    );
    expect(settings.status).toBe(200);
    const preview = await request("/admin/price-preview", "super", {
      kind: "bilalsadasub",
      amount: "10000",
      currency: "NGN",
      pricing: {
        rates: { NGN: 1 },
        flightMarkupPercent: 10,
        bilalMarkupPercent: 15,
      },
    });
    expect((await preview.json()).pricing.totalKobo).toBe(1_150_000);
    amount = 11_000_000;
    await create(false, amount);
    expect(
      (await request(`/bookings/${booking.id}/complete`, "user", {})).status,
    ).toBe(200);
    expect((await request("/admin/earnings?mode=test", "admin")).status).toBe(
      403,
    );
    const live = await request("/admin/earnings", "super");
    expect((await live.json()).totals).toMatchObject({
      bookingCount: 0,
      grossKobo: "0",
    });
    const sandbox = await request("/admin/earnings?mode=test", "super");
    expect(sandbox.status).toBe(200);
    expect(await sandbox.json()).toMatchObject({
      totals: {
        bookingCount: 1,
        paidKobo: "11000000",
        supplierKobo: "10000000",
        grossKobo: "1000000",
      },
      bookings: [{ id: booking.id, grossKobo: "1000000" }],
      nextOffset: null,
    });
    await module.db
      .update(module.otaBookingsTable)
      .set({ status: "refunded" })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const afterRefund = await request("/admin/earnings?mode=test", "super");
    expect((await afterRefund.json()).totals).toMatchObject({
      bookingCount: 0,
      grossKobo: "0",
    });
  });
  it("does not return a saved payment link if the booking changes during the supplier check", async () => {
    await create();
    expect(
      (await request(`/bookings/${booking.id}/pay`, "user", {})).status,
    ).toBe(200);
    const fallback = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input).includes("api.duffel.com/air/offers/"))
          await module.db
            .update(module.otaBookingsTable)
            .set({ status: "processing" })
            .where(eq(module.otaBookingsTable.id, booking.id));
        return fallback(input, init);
      }),
    );
    const stale = await request(`/bookings/${booking.id}/pay`, "user", {});
    expect(stale.status).toBe(409);
    expect(await stale.json()).not.toHaveProperty("authorizationUrl");
  });
  it("prevents an expired payment worker from clearing a replacement lease", async () => {
    await create();
    const { enqueuePayment, processOtaPayments } =
      await import("../src/services/ota/paymentQueue");
    const jobs = module.otaPaymentJobsTable;
    const replacementLease = new Date(Date.now() + 600000);
    await enqueuePayment(booking.reference, booking.id);
    const fallback = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (String(input).includes("api.paystack.co/transaction/verify/")) {
          await module.db
            .update(jobs)
            .set({ attempts: 2, lockedUntil: replacementLease })
            .where(eq(jobs.reference, booking.reference));
          return Response.json({ status: false }, { status: 503 });
        }
        return fallback(input, init);
      }),
    );
    await processOtaPayments();
    const job = await module.db.query.otaPaymentJobsTable.findFirst();
    expect(job).toMatchObject({
      attempts: 2,
      lockedUntil: replacementLease,
      lastError: null,
    });
  });
  it("flags an interrupted final payment retry once after its lease expires", async () => {
    await create();
    const { enqueuePayment, processOtaPayments } = await import("../src/services/ota/paymentQueue");
    const jobs = module.otaPaymentJobsTable;
    await enqueuePayment(booking.reference, booking.id);
    const activeLease = new Date(Date.now() + 60_000);
    await module.db.update(jobs).set({ attempts: 10, lockedUntil: activeLease });
    await processOtaPayments();
    expect(await module.db.query.otaPaymentJobsTable.findFirst()).toMatchObject({
      lockedUntil: activeLease, lastError: null,
    });
    await module.db.update(jobs).set({ lockedUntil: new Date(Date.now() - 1000) });
    await Promise.all([processOtaPayments(), processOtaPayments()]);
    await processOtaPayments();
    expect(await module.db.query.otaPaymentJobsTable.findFirst()).toMatchObject({
      attempts: 10, lockedUntil: null, completedAt: null, lastError: "Final payment verification was interrupted",
    });
    expect(await module.db.query.otaBookingsTable.findFirst()).toMatchObject({
      status: "payment_pending", paidAt: null, issue: "Payment callback requires manual verification",
    });
    expect(await module.db.query.otaEventsTable.findMany({
      where: eq(module.otaEventsTable.action, "payment_verification_needs_review"),
    })).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining("/transaction/verify/"), expect.anything());
    expect(supplierCalls).toBe(0);
  });
  it("isolates document departments and audits allowed uploads, shares, downloads and restores", async () => {
    const endpoint = baseUrl.replace(/\/ota$/, "/admin/document-library");
    const call = (route: string, actor?: string, data?: unknown, method = data ? "POST" : "GET") => {
      const headers = new Headers(actor ? { "x-test-user": actor } : {});
      if (data && !(data instanceof FormData)) headers.set("Content-Type", "application/json");
      return httpFetch(endpoint + route, { method, headers,
        body: data instanceof FormData ? data : data ? JSON.stringify(data) : undefined });
    };
    expect((await call("/departments")).status).toBe(401);
    const restoreUrl = baseUrl.replace(/\/ota$/, "/admin/backup/import");
    expect((await httpFetch(restoreUrl, { method: "POST", headers: { "x-test-user": "admin" } })).status).toBe(403);
    expect((await call("/departments", "user")).status).toBe(403);
    expect((await (await call("/departments", "admin")).json()).departments).toEqual([]);
    expect((await call("/accounts/items", "admin")).status).toBe(403);
    expect((await call("/departments", "super", { name: "Travel Operations" })).status).toBe(201);
    await module.db.insert(module.profilesTable).values({ id: "document-staff", clerkUserId: "document-staff", email: "library@example.test", fullName: "Document Staff", role: "staff" });
    expect((await call("/accounts/members/admin", "super", { permissions: ["view", "manage", "folders"] }, "PUT")).status).toBe(200);
    expect((await call("/accounts/members/document-staff", "admin", { permissions: ["view", "manage"] }, "PUT")).status).toBe(403);
    expect((await call("/accounts/members/document-staff", "admin", { permissions: ["view", "folders"] }, "PUT")).status).toBe(200);
    expect((await call("/accounts/folders", "document-staff", { name: "Reconciliation", parent: null })).status).toBe(201);
    expect((await call("/visa/items", "document-staff")).status).toBe(403);
    expect((await call("/visa/members/admin", "super", { permissions: ["view", "download"] }, "PUT")).status).toBe(200);
    const folder = await call("/accounts/folders", "super", { name: "Receipts", parent: null });
    expect(folder.status).toBe(201);
    const { id: parent } = await folder.json();
    const child = await call("/accounts/folders", "super", { name: "November", parent });
    expect(child.status).toBe(201);
    const { id: childId } = await child.json();
    expect((await call("/accounts/operations", "super", { ids: [parent], change: { action: "move", parent: childId } })).status).toBe(409);
    const otherFolder = await call("/accounts/folders", "super", { name: "Archive", parent: null });
    expect(otherFolder.status).toBe(201);
    const { id: otherFolderId } = await otherFolder.json();
    const moves = await Promise.all([
      call("/accounts/operations", "super", { ids: [parent], change: { action: "move", parent: otherFolderId } }),
      call("/accounts/operations", "super", { ids: [otherFolderId], change: { action: "move", parent } }),
    ]);
    expect(moves.map(response => response.status).sort()).toEqual([200, 409]);
    const form = new FormData();
    form.set("file", new Blob(["Private receipt"], { type: "text/plain" }), "receipt.txt");
    form.set("data", JSON.stringify({ parent, meta: { customerId: "user", tags: ["receipt"] } }));
    expect((await call("/visa/files", "admin", form)).status).toBe(403);
    const uploaded = await call("/accounts/files", "super", form);
    expect(uploaded.status).toBe(201);
    const { id } = await uploaded.json();
    const nestedForm = new FormData();
    nestedForm.set("file", new Blob(["Nested file"], { type: "text/plain" }), "nested.txt");
    nestedForm.set("data", JSON.stringify({ parent: childId }));
    const nestedUpload = await call("/accounts/files", "super", nestedForm);
    expect(nestedUpload.status).toBe(201);
    const { id: nestedId } = await nestedUpload.json();
    const folderInfo = "/accounts/folders/" + parent + "/info";
    const summary = await call(folderInfo, "document-staff");
    expect(summary.status).toBe(200);
    expect(summary.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await summary.json()).toMatchObject({
      name: "Receipts", files: 2, bytes: "26",
      items: expect.arrayContaining([{ id: childId, name: "November", kind: "folder", size_bytes: null }, { id, name: "receipt.txt", kind: "file", size_bytes: 15 }]),
    });
    expect((await call("/visa/folders/" + parent + "/info", "admin")).status).toBe(404);
    expect((await call(folderInfo, "user")).status).toBe(403);
    const filtered = await call("/accounts/items?parent=" + childId + "&q=.txt", "super");
    expect(filtered.status).toBe(200);
    expect((await filtered.json()).items.map((item: { id: string }) => item.id)).toEqual([nestedId]);
    const { items: smartMatches } = await (await call("/accounts/items?q=TXT%20nested", "document-staff")).json();
    expect(smartMatches.map((item: { id: string; parent_name: string }) => [item.id, item.parent_name])).toEqual([[nestedId, "November"]]);
    await module.db.execute(sql`UPDATE document_library_items SET reference='OTA-REF-702', notes='OTA REF 702' WHERE id=${id}`);
    await module.db.execute(sql`UPDATE document_library_items SET notes='OTA REF 702' WHERE id=${nestedId}`);
    const { items: ranked } = await (await call("/accounts/items?q=OTA%20REF%20702", "super")).json();
    expect(ranked.map((item: { id: string }) => item.id)).toEqual([id, nestedId]);
    const { items: compact } = await (await call("/accounts/items?q=otaref702", "super")).json();
    expect(compact.map((item: { id: string }) => item.id)).toEqual([id]);
    const { items: sorted } = await (await call("/accounts/items?parent=" + parent + "&type=document&sort=size", "super")).json();
    expect(sorted.map((item: { id: string }) => item.id)).toEqual([id, nestedId]);
    const operate = (ids: string[], change: Record<string, unknown>) => call("/accounts/operations", "super", { ids, change });
    expect((await operate([nestedId], { action: "rename", name: "#nested.txt" })).status).toBe(200);
    const { items: punctuation } = await (await call("/accounts/items?parent=" + parent + "&q=%23", "super")).json();
    expect(punctuation.map((item: { id: string }) => item.id)).toEqual([nestedId]);
    expect((await operate([childId], { action: "delete" })).status).toBe(409);
    expect((await operate([childId, nestedId], { action: "delete" })).status).toBe(200);
    expect((await operate([nestedId, childId], { action: "restore" })).status).toBe(200);
    const { items: restored } = await (await call("/accounts/items?parent=" + childId, "super")).json();
    expect(restored.map((item: { id: string }) => item.id)).toEqual([nestedId]);
    const destination = await call("/accounts/folders", "super", { name: "Processed", parent: null });
    expect(destination.status).toBe(201);
    const { id: destinationId } = await destination.json();
    expect((await operate([nestedId, childId], { action: "move", parent: destinationId })).status).toBe(200);
    const { items: moved } = await (await call("/accounts/items?parent=" + destinationId, "super")).json();
    expect(moved.map((item: { id: string }) => item.id)).toEqual([childId]);
    const { items: keptTogether } = await (await call("/accounts/items?parent=" + childId, "super")).json();
    expect(keptTogether.map((item: { id: string }) => item.id)).toEqual([nestedId]);
    expect((await operate([childId], { action: "move", parent })).status).toBe(200);
    expect((await call("/accounts/operations", "super", { ids: [nestedId], change: { action: "delete" } })).status).toBe(200);
    expect(await (await call(folderInfo, "super")).json()).toMatchObject({ files: 1, bytes: "15" });
    expect((await (await call("/accounts/items?customerId=user&q=Test%20User", "super")).json()).items[0].id).toBe(id);
    expect((await call("/visa/files/" + id + "/content?preview=1", "admin")).status).toBe(404);
    const change = (action: string, extra = {}) => call("/accounts/operations", "super", { ids: [id], change: { action, ...extra } });
    expect((await change("share", { target: "visa" })).status).toBe(200);
    expect((await (await call("/visa/items?view=shared", "admin")).json()).items[0].id).toBe(id);
    expect((await call("/visa/files/" + id + "/content?preview=1", "admin")).status).toBe(404);
    expect((await call("/visa/files/" + id + "/content", "admin")).status).toBe(404);
    expect((await change("share", { target: "visa", download: true })).status).toBe(200);
    const preview = await call("/visa/files/" + id + "/content?preview=1", "admin");
    expect(preview.status).toBe(200);
    expect(await preview.text()).toBe("Private receipt");
    expect(preview.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await (await call("/visa/files/" + id + "/content", "admin")).text()).toBe("Private receipt");
    const replacement = new FormData();
    replacement.set("file", new Blob(["Private receipt"], { type: "text/csv" }), "replacement.csv");
    expect((await call("/accounts/files/" + id + "/versions", "super", replacement)).status).toBe(201);
    const currentDownload = await call("/accounts/files/" + id + "/content", "super");
    expect(currentDownload.status).toBe(200);
    expect(currentDownload.headers.get("content-disposition")).toContain('filename="receipt.csv"');
    await currentDownload.text();
    const originalDownload = await call("/accounts/files/" + id + "/content?version=1", "super");
    expect(originalDownload.status).toBe(200);
    expect(originalDownload.headers.get("content-disposition")).toContain('filename="receipt.txt"');
    await originalDownload.text();
    expect(await (await call(folderInfo, "super")).json()).toMatchObject({ files: 1, bytes: "15" });
    expect((await call("/visa/files/" + id + "/content?preview=1", "admin")).status).toBe(404);
    expect((await change("delete")).status).toBe(200);
    expect((await call("/accounts/files/" + id + "/content", "super")).status).toBe(404);
    expect((await change("restore")).status).toBe(200);
    const { events, usage } = await (await call("/accounts/activity", "super")).json();
    expect(events.map((event: { action: string }) => event.action)).toEqual(expect.arrayContaining(["document_uploaded", "download_requested", "version_uploaded", "delete", "restore"]));
    expect(usage.versions).toBeGreaterThanOrEqual(2);
    expect((await change("delete")).status).toBe(200);
    expect((await call("/accounts/items/" + id, "super", undefined, "DELETE")).status).toBe(409);
    await module.db.execute(sql`UPDATE document_library_items SET deleted_at=now() - interval '31 days' WHERE id=${id}`);
    expect((await call("/accounts/items/" + id, "admin", undefined, "DELETE")).status).toBe(403);
    expect((await call("/accounts/items/" + id, "super", undefined, "DELETE")).status).toBe(200);
    expect((await change("restore")).status).toBe(404);
  });
  it("restricts wallet funding details to super admins and prevents caching", async () => {
    const path = "/admin/wallet-funding";
    expect((await request(path)).status).toBe(401);
    expect((await request(path, "admin")).status).toBe(403);
    expect((await request(path, "user")).status).toBe(403);

    expect((await request(path, "super")).status).toBe(503);
    const { encryptWalletFunding, OTA_WALLET_FUNDING_KEY } = await import("../src/services/ota/walletFunding");
    const sample = {
      bankTransfer: { bankName: "Example Bank", accountName: "Test Operator", accountNumber: "1000000001", ngnPerUsd: 1500 },
      crypto: { asset: "USDT", network: "Solana", address: "11111111111111111111111111111111" },
    };
    await module.db.insert(module.siteSettingsTable).values({ id: randomUUID(), key: OTA_WALLET_FUNDING_KEY, value: encryptWalletFunding(sample) });
    const response = await request(path, "super");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(sample);
    const generalSettings = await legacyRequest("/admin/settings", "super", undefined, "GET");
    expect(generalSettings.status).toBe(200);
    expect((await generalSettings.json()).settings).not.toHaveProperty(OTA_WALLET_FUNDING_KEY);
    expect((await legacyRequest(`/admin/settings/${OTA_WALLET_FUNDING_KEY}`, "admin", { value: sample }, "PUT")).status).toBe(403);
  });
  it("restricts launch diagnostics to super admins and reports optional key storage", async () => {
    expect((await request("/admin/check", "admin", {})).status).toBe(403);
    const response = await request("/admin/check", "super", {});
    expect(response.status).toBe(200);
    const { results } = await response.json();
    expect(results.database).toBe("passed");
    expect(results.apiKeys).toBe("passed");
    expect(results.stays).toContain("not verified");
    expect(JSON.stringify(results)).not.toMatch(
      /duffel_test_fake|sk_test_fake/,
    );
    expect(supplierCalls).toBe(0);
  });
  it("rejects malformed callback origins before creating or initializing checkout", async () => {
    await create();
    const previous = process.env.APP_URL;
    try {
      process.env.APP_URL = "https://example.test?next=elsewhere";
      const response = await request(`/bookings/${booking.id}/pay`, "user", {});
      expect(response.status).toBe(503);
      expect((await response.json()).error).toContain("callback");
      expect(supplierCalls).toBe(0);
      const { saveOtaConfig } = await import("../src/services/ota/config");
      await expect(
        saveOtaConfig({ salesEnabled: true }, "super"),
      ).rejects.toThrow("HTTPS APP_URL");
    } finally {
      process.env.APP_URL = previous;
    }
  });
  it("refreshes airline changes and keeps cancellations/refunds intact when older events arrive", async () => {
    await create();
    await request(`/bookings/${booking.id}/complete`, "user", {});
    await deliverDuffel("order.airline_initiated_change_detected", {
      order_id: "ord_test",
    });
    expect(
      (await module.db.query.otaBookingsTable.findFirst())?.providerNotice,
    ).toContain("airline");
    supplierCancelled = true;
    await deliverDuffel("order_cancellation.confirmed", {
      order_id: "ord_test",
    });
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "cancelled",
    );
    supplierCancelled = false;
    await deliverDuffel("order.created", { id: "ord_test" });
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "cancelled",
    );
    await module.db
      .update(module.otaBookingsTable)
      .set({ status: "refunded" })
      .where(eq(module.otaBookingsTable.id, booking.id));
    await deliverDuffel("order.created", { id: "ord_test" });
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "refunded",
    );
    expect(supplierCalls).toBe(1);
  });
  it("recovers a paid Stays reservation from a signed booking event without creating a second reservation", async () => {
    await create();
    await module.db
      .update(module.otaBookingsTable)
      .set({
        kind: "hotel",
        providerOfferId: "quo_test",
        paidAt: new Date(),
        status: "requires_review",
      })
      .where(eq(module.otaBookingsTable.id, booking.id));
    await deliverDuffel("stays.booking.created", {
      id: "bok_test",
      quote_id: "quo_test",
    });
    const row = await module.db.query.otaBookingsTable.findFirst();
    expect(row?.status).toBe("confirmed");
    expect(row?.providerBookingId).toBe("bok_test");
    expect(supplierCalls).toBe(0);
  });
  it("requires a recent signed ping before webhook activation", async () => {
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig(
      { webhookTestSecret: "test-webhook-private==" },
      "super",
    );
    const { controlWebhook } =
      await import("../src/services/ota/duffelWebhooks");
    await expect(controlWebhook("test", "activate")).rejects.toThrow("ping");
    await deliverDuffel("ping.triggered", {});
    expect((await controlWebhook("test", "activate")).success).toBe(true);
  });
  it("does not downgrade a webhook-confirmed reservation after a late supplier network failure", async () => {
    await create();
    confirmationWinsRace = true;
    const response = await request(
      `/bookings/${booking.id}/complete`,
      "user",
      {},
    );
    expect((await response.json()).booking.status).toBe("confirmed");
    expect(supplierCalls).toBe(1);
  });
  it("stores signed Duffel notifications durably, deduplicates retries and recovers a paid uncertain order", async () => {
    await create();
    await module.db
      .update(module.otaBookingsTable)
      .set({ paidAt: new Date(), status: "requires_review" })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig(
      { webhookTestSecret: "test-webhook-private==" },
      "super",
    );
    const body = JSON.stringify({
      id: "wev_test",
      idempotency_key: "ord_test",
      api_version: "v2",
      type: "order.created",
      live_mode: false,
      data: {
        object: {
          id: "ord_test",
          offer_id: "off_test",
          email: "not-stored@example.test",
        },
      },
    });
    const t = String(Math.floor(Date.now() / 1000)),
      signature = `t=${t},v1=${createHmac("sha256", "test-webhook-private==").update(`${t}.`).update(body).digest("hex")}`;
    const send = (signatureValue: string, raw = body, mode = "test") =>
      httpFetch(`${baseUrl}/duffel/webhook/${mode}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-duffel-signature": signatureValue,
        },
        body: raw,
      });
    expect((await send("invalid")).status).toBe(401);
    expect((await send(signature)).status).toBe(200);
    expect((await send(signature)).status).toBe(200);
    const queued = await module.db.query.otaDuffelEventsTable.findMany();
    expect(queued).toHaveLength(1);
    expect(JSON.stringify(queued)).not.toContain("not-stored@example.test");
    const { processDuffelEvents } =
      await import("../src/services/ota/duffelWebhooks");
    await processDuffelEvents();
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.status).toBe("confirmed");
    expect(saved?.providerBookingId).toBe("ord_test");
    expect(supplierCalls).toBe(0);
    const settings = await request("/admin/settings", "super");
    expect(JSON.stringify(await settings.json())).not.toContain(
      "test-webhook-private",
    );
  });
  it("rejects cross-mode signed events and keeps webhook controls restricted to super admins", async () => {
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig({ webhookTestSecret: "signing" }, "super");
    const body = JSON.stringify({
        id: "wev_wrong",
        type: "order.created",
        live_mode: true,
        data: { object: { id: "ord_test" } },
      }),
      t = String(Math.floor(Date.now() / 1000));
    const signature = `t=${t},v1=${createHmac("sha256", "signing").update(`${t}.`).update(body).digest("hex")}`;
    const response = await httpFetch(`${baseUrl}/duffel/webhook/test`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-duffel-signature": signature,
      },
      body,
    });
    expect(response.status).toBe(400);
    expect(await module.db.query.otaDuffelEventsTable.findMany()).toHaveLength(
      0,
    );
    expect(
      (
        await request("/admin/duffel/webhook/register", "admin", {
          mode: "test",
        })
      ).status,
    ).toBe(403);
    expect((await request("/admin/duffel/events", "user")).status).toBe(403);
  });
  it("refuses to enable sales when Duffel and the existing Paystack key use different modes", async () => {
    const response = await request(
      "/admin/settings",
      "super",
      { mode: "live", duffelToken: "duffel_live_fake", salesEnabled: true },
      "PUT",
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("Paystack");
    const stored = await module.db.query.siteSettingsTable.findFirst({
      where: eq(module.siteSettingsTable.key, "ota_config"),
    });
    expect((stored?.value as any).mode).toBe("test");
  });
  it("blocks enabling live sales without a webhook secret, including environment-enabled checkout", async () => {
    await module.db.insert(module.siteSettingsTable).values({
      id: randomUUID(),
      key: "paystack_secret_key",
      value: "sk_live_test_fixture",
    });
    const settings = await request(
      "/admin/settings",
      "super",
      {
        mode: "live",
        duffelLiveToken: "duffel_live_test_fixture",
        salesEnabled: true,
      },
      "PUT",
    );
    expect(settings.status).toBe(503);
    expect((await settings.json()).error).toContain("webhook signing secret");
    await module.db
      .update(module.siteSettingsTable)
      .set({
        value: {
          mode: "live",
          flightsEnabled: true,
          salesEnabled: true,
          supportEmail: "help@example.test",
        },
      })
      .where(eq(module.siteSettingsTable.key, "ota_config"));
    const checkout = await request("/bookings", "user", {
      kind: "flight",
      offerId: "off_test",
      expectedTotalKobo: 10000000,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [{}],
    });
    expect(checkout.status).toBe(503);
    expect((await checkout.json()).error).toContain("webhook signing secret");
    expect(supplierCalls).toBe(0);
  });
  it("shows approved rates and references separately without leaking secrets or changing selling prices", async () => {
    const response = await request("/exchange-rates");
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.sellingRates.GBP).toBe(1000);
    expect(data.reference.rates.GBP.ngnPerUnit).toBe(900);
    expect(JSON.stringify(data)).not.toContain("duffel_test_fake");
    expect(JSON.stringify(data)).not.toContain("sk_test_fake");
    const config = await (
      await import("../src/services/ota/config")
    ).getOtaConfig();
    expect(config.rates.GBP).toBe(1000);
  });
  it("starts fresh sandbox installations with flight search and editable currency defaults", async () => {
    const keys = [
      "OTA_MODE",
      "OTA_FLIGHTS_ENABLED",
      "OTA_DEFAULT_RATES",
    ] as const;
    const previous = Object.fromEntries(
      keys.map((key) => [key, process.env[key]]),
    );
    try {
      keys.forEach((key) => delete process.env[key]);
      await module.db
        .delete(module.siteSettingsTable)
        .where(eq(module.siteSettingsTable.key, "ota_config"));
      const { getOtaConfig, DEFAULT_OTA_RATES } =
        await import("../src/services/ota/config");
      const config = await getOtaConfig();
      expect(config.mode).toBe("test");
      expect(config.flightsEnabled).toBe(true);
      expect(config.salesEnabled).toBe(false);
      expect(config.hotelsEnabled).toBe(false);
      expect(config.rates).toEqual(DEFAULT_OTA_RATES);
      expect(config.rates.USD).toBe(1344.79);
      process.env.OTA_FLIGHTS_ENABLED = "false";
      expect((await getOtaConfig()).flightsEnabled).toBe(false);
      delete process.env.OTA_FLIGHTS_ENABLED;
      process.env.OTA_MODE = "live";
      expect((await getOtaConfig()).flightsEnabled).toBe(false);
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
  it("retains a saved admin disable switch and approved rates over enabled environment defaults", async () => {
    const previous = process.env.OTA_FLIGHTS_ENABLED;
    try {
      process.env.OTA_FLIGHTS_ENABLED = "true";
      const { saveOtaConfig, getOtaConfig } =
        await import("../src/services/ota/config");
      await saveOtaConfig({ flightsEnabled: false }, "super");
      const config = await getOtaConfig();
      expect(config.flightsEnabled).toBe(false);
      expect(config.rates).toEqual({ NGN: 1, GBP: 1000 });
    } finally {
      if (previous === undefined) delete process.env.OTA_FLIGHTS_ENABLED;
      else process.env.OTA_FLIGHTS_ENABLED = previous;
    }
  });
  it("can disable environment-configured flights without copying host credentials into settings", async () => {
    const previous = process.env.SETTINGS_ENCRYPTION_KEY;
    try {
      delete process.env.SETTINGS_ENCRYPTION_KEY;
      const { saveOtaConfig, getOtaConfig } =
        await import("../src/services/ota/config");
      await saveOtaConfig({ flightsEnabled: false }, "super");
      const saved = await module.db.query.siteSettingsTable.findFirst({
        where: eq(module.siteSettingsTable.key, "ota_config"),
      });
      expect((saved?.value as any).duffelTestToken).toBe("");
      expect((saved?.value as any).duffelToken).toBe("");
      const config = await getOtaConfig();
      expect(config.flightsEnabled).toBe(false);
      expect(config.duffelToken).toBe("duffel_test_fake");
      await expect(
        saveOtaConfig({ duffelTestToken: "duffel_test_changed" }, "super"),
      ).rejects.toThrow("SETTINGS_ENCRYPTION_KEY");
    } finally {
      if (previous === undefined) delete process.env.SETTINGS_ENCRYPTION_KEY;
      else process.env.SETTINGS_ENCRYPTION_KEY = previous;
    }
  });
  it("uses environment rate defaults only when the admin has not saved rates", async () => {
    const original = process.env.OTA_DEFAULT_RATES;
    try {
      process.env.OTA_DEFAULT_RATES = JSON.stringify({ NGN: 1, GBP: 1700 });
      const { getOtaConfig } = await import("../src/services/ota/config");
      expect((await getOtaConfig()).rates.GBP).toBe(1000);
      process.env.OTA_DEFAULT_RATES =
        "invalid-json-is-ignored-when-admin-rates-exist";
      expect((await getOtaConfig()).rates.GBP).toBe(1000);
      process.env.OTA_DEFAULT_RATES = JSON.stringify({ NGN: 1, GBP: 1700 });
      await module.db
        .delete(module.siteSettingsTable)
        .where(eq(module.siteSettingsTable.key, "ota_config"));
      expect((await getOtaConfig()).rates.GBP).toBe(1700);
    } finally {
      if (original === undefined) delete process.env.OTA_DEFAULT_RATES;
      else process.env.OTA_DEFAULT_RATES = original;
    }
  });
  it("allows only super admins to read or change OTA settings and redacts encrypted tokens", async () => {
    expect((await request("/admin/settings")).status).toBe(401);
    expect((await request("/admin/settings", "admin")).status).toBe(403);
    expect(
      (await request("/admin/settings", "user", { salesEnabled: false }, "PUT"))
        .status,
    ).toBe(403);
    expect(
      (
        await request(
          "/admin/settings",
          "super",
          { duffelToken: "duffel_test_private" },
          "PUT",
        )
      ).status,
    ).toBe(200);
    const stored = await module.db.query.siteSettingsTable.findFirst({
      where: eq(module.siteSettingsTable.key, "ota_config"),
    });
    expect(JSON.stringify(stored?.value)).not.toContain("duffel_test_private");
    const response = await request("/admin/settings", "super");
    const data = await response.json();
    expect(data.settings.duffelTokenSet).toBe(true);
    expect(JSON.stringify(data)).not.toContain("private");
  });
  it("binds a checkout to its owner and rejects a changed customer price", async () => {
    await create();
    expect((await request(`/bookings/${booking.id}`, "other")).status).toBe(
      404,
    );
    expect(
      (await request(`/bookings/${booking.id}/complete`, "other", {})).status,
    ).toBe(404);
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.amountKobo).toBe(10000000);
  });
  it("filters unsupported hotel rates and books a server-priced quote after verified payment", async () => {
    const rates = await request("/hotels/rates/srr_test", undefined, {});
    expect(
      (await rates.json()).result.accommodation.rooms[0].rates.map(
        (r: any) => r.id,
      ),
    ).toEqual(["rat_prepaid"]);
    const response = await request("/bookings", "user", {
      kind: "hotel",
      offerId: "quo_test",
      expectedTotalKobo: 10000000,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [{ given_name: "Test", family_name: "Guest" }],
      paystackStatus: "success",
    });
    expect(response.status).toBe(201);
    booking = (await response.json()).booking;
    expect(booking.status).toBe("payment_pending");
    expect(supplierCalls).toBe(0);
    const confirmed = await request(
      `/bookings/${booking.id}/complete`,
      "user",
      {},
    );
    expect((await confirmed.json()).booking.providerBookingId).toBe("bok_test");
    const refreshed = await request(
      `/bookings/${booking.id}/refresh`,
      "user",
      {},
    );
    expect((await refreshed.json()).booking.status).toBe("confirmed");
    const reconciled = await request(
      `/admin/bookings/${booking.id}/reconcile`,
      "super",
      { providerId: "bok_test" },
    );
    expect(reconciled.status).toBe(200);
    expect(supplierCalls).toBe(1);
  });
  it("reconciles an accepted Stays reservation without repeating the purchase", async () => {
    const response = await request("/bookings", "user", {
      kind: "hotel",
      offerId: "quo_test",
      expectedTotalKobo: 10000000,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [{ given_name: "Test", family_name: "Guest" }],
    });
    expect(response.status).toBe(201);
    booking = (await response.json()).booking;

    hotelQuotePayNow = false;
    expect(
      (await request(`/bookings/${booking.id}/pay`, "user", {})).status,
    ).toBe(409);
    expect(fetch).not.toHaveBeenCalledWith(
      "https://api.paystack.co/transaction/initialize",
      expect.anything(),
    );
    hotelQuotePayNow = true;

    hotelBookingStatus = 202;
    const complete = () =>
      request(`/bookings/${booking.id}/complete`, "user", {});
    expect((await (await complete()).json()).booking.status).toBe(
      "requires_review",
    );
    const pending = await module.db.query.otaBookingsTable.findFirst();
    expect(pending?.providerBookingId).toBeNull();
    expect(pending?.providerRequestId).toBe("hotel-request");
    await complete();
    supplierSnapshotPatch = {
      accommodation: {
        rooms: [{ rates: [{ total_amount: "101.00", total_currency: "GBP" }] }],
      },
    };
    const mismatch = await request(
      `/admin/bookings/${booking.id}/reconcile`,
      "super",
      { providerId: "bok_test" },
    );
    expect(mismatch.status).toBe(409);
    supplierSnapshotPatch = {};
    await deliverDuffel("stays.booking.created", {
      booking_id: "bok_test",
      quote_id: "quo_test",
    });
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "confirmed",
    );
    expect(supplierCalls).toBe(1);
  });
  it("rejects a stale displayed price and mismatched passenger identities before saving", async () => {
    const input = {
      kind: "flight",
      offerId: "off_test",
      expectedTotalKobo: 1,
      acceptedTerms: true,
      contact: { email: "user@example.test", phone: "+2348012345678" },
      travellers: [
        {
          id: "pas_test",
          given_name: "Test",
          family_name: "User",
          born_on: "1990-01-01",
          title: "mr",
          gender: "m",
          email: "user@example.test",
          phone_number: "+2348012345678",
        },
      ],
    };
    expect((await request("/bookings", "user", input)).status).toBe(409);
    expect(
      (
        await request("/bookings", "user", {
          ...input,
          expectedTotalKobo: 10000000,
          travellers: [{ ...input.travellers[0], id: "pas_other" }],
        })
      ).status,
    ).toBe(400);
    expect(await module.db.query.otaBookingsTable.findMany()).toHaveLength(0);
  });
  it("puts a payment for an expired checkout into review without buying a replacement", async () => {
    await create();
    await module.db
      .update(module.otaBookingsTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const response = await request(
      `/bookings/${booking.id}/complete`,
      "user",
      {},
    );
    expect((await response.json()).booking.status).toBe("requires_review");
    expect(supplierCalls).toBe(0);
  });
  it("fulfills concurrent payment callbacks once and returns the same confirmation on replay", async () => {
    await create();
    const responses = await Promise.all([
      request(`/bookings/${booking.id}/complete`, "user", {}),
      request(`/bookings/${booking.id}/complete`, "user", {}),
    ]);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(supplierCalls).toBe(1);
    const replay = await request(
      `/bookings/${booking.id}/complete`,
      "user",
      {},
    );
    expect((await replay.json()).booking.status).toBe("confirmed");
    expect(supplierCalls).toBe(1);
  });
  it("rejects underpayment before making a supplier purchase", async () => {
    await create();
    amount = 1;
    expect(
      (await request(`/bookings/${booking.id}/complete`, "user", {})).status,
    ).toBe(409);
    expect(supplierCalls).toBe(0);
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "payment_pending",
    );
  });
  it("quarantines an ambiguous booking outcome without retrying the supplier", async () => {
    await create();
    failSupplier = true;
    const response = await request(
      `/bookings/${booking.id}/complete`,
      "user",
      {},
    );
    expect((await response.json()).booking.status).toBe("requires_review");
    await request(`/bookings/${booking.id}/complete`, "user", {});
    expect(supplierCalls).toBe(1);
  });
  it("marks interrupted fulfillment for review and delivers a retriable notification without a supplier retry", async () => {
    await create();
    await module.db
      .update(module.otaBookingsTable)
      .set({
        status: "processing",
        paidAt: new Date(),
        updatedAt: new Date(Date.now() - 11 * 60000),
      })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const { maintainOta } = await import("../src/services/ota/maintenance");
    await maintainOta();
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.status).toBe("requires_review");
    expect(saved?.notificationSentAt).toBeTruthy();
    expect(supplierCalls).toBe(0);
  });
  it("records only a verified full refund associated with the paid checkout", async () => {
    await create();
    await module.db
      .update(module.otaBookingsTable)
      .set({ status: "requires_review", paidAt: new Date() })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const input = {
      refundId: "77",
      supplierResolved: true,
      note: "Confirmed no supplier reservation and completed customer refund",
    };
    expect(
      (
        await request(
          `/admin/bookings/${booking.id}/refund-record`,
          "admin",
          input,
        )
      ).status,
    ).toBe(403);
    amount = 1;
    expect(
      (
        await request(
          `/admin/bookings/${booking.id}/refund-record`,
          "super",
          input,
        )
      ).status,
    ).toBe(409);
    amount = 10000000;
    gatewayPatch = { status: "reversed" };
    expect(
      (
        await request(
          `/admin/bookings/${booking.id}/refund-record`,
          "super",
          input,
        )
      ).status,
    ).toBe(200);
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "refunded",
    );
    expect(supplierCalls).toBe(0);
  });
  it("never purchases a ticket with a reversed transaction", async () => {
    await create();
    gatewayPatch = { status: "reversed" };
    expect(
      (await request(`/bookings/${booking.id}/complete`, "user", {})).status,
    ).toBe(409);
    expect(supplierCalls).toBe(0);
    expect(
      (await module.db.query.otaBookingsTable.findFirst())?.paidAt,
    ).toBeNull();
  });
  it("does not return a payment redirect after the booking changes during initialization", async () => {
    await create();
    changeDuringInitialization = true;
    expect(
      (await request(`/bookings/${booking.id}/pay`, "user", {})).status,
    ).toBe(409);
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.status).toBe("confirmed");
    expect(saved?.authorizationUrl).toBeNull();
  });
  it("rejects a payment redirect initialized for a different reference", async () => {
    await create();
    paystackReferenceMismatch = true;
    const response = await request(`/bookings/${booking.id}/pay`, "user", {});
    expect(response.status).toBe(502);
    expect(
      (await module.db.query.otaBookingsTable.findFirst())?.authorizationUrl,
    ).toBeNull();
    expect(supplierCalls).toBe(0);
  });
  it("blocks a saved Duffel flight after pausing only Duffel flights, without disabling Stays", async () => {
    await create();
    const { saveOtaConfig } = await import("../src/services/ota/config");
    await saveOtaConfig({ primaryFlightsEnabled: false, bilalTestToken: "sk_test_fixture" }, "super");
    const cfg = await (await request("/config")).json();
    expect(cfg).toMatchObject({ flightsEnabled: true, hotelsEnabled: true, salesEnabled: true });
    const calls = vi.mocked(fetch).mock.calls.length;
    for (const send of [request, nativeRequest]) {
      expect((await send(`/bookings/${booking.id}/pay`, "user", {})).status).toBe(503);
    }
    expect(vi.mocked(fetch).mock.calls.slice(calls).some(([url]) =>
      /api\.(paystack\.co|duffel\.com)/.test(String(url)))).toBe(false);
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved).toMatchObject({ status: "payment_pending", paymentInitializationAt: null });
    await saveOtaConfig({ hotelsPublicStatus: "coming_soon" }, "super");
    expect((await (await request("/config")).json()).salesEnabled).toBe(false);
    expect((await (await nativeRequest("/capabilities")).json()).features.onlineCheckout).toBe(false);
    await saveOtaConfig({ primaryFlightsEnabled: true }, "super");
    expect((await request(`/bookings/${booking.id}/pay`, "user", {})).status).toBe(200);
  });
  it("does not open checkout when the Paystack session could outlive the offer", async () => {
    await create();
    await module.db.update(module.otaBookingsTable).set({ expiresAt: new Date(Date.now() + 120000) })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const response = await request(`/bookings/${booking.id}/pay`, "user", {});
    expect(response.status).toBe(409);
    expect(fetch).not.toHaveBeenCalledWith("https://api.paystack.co/transaction/initialize", expect.anything());
  });
  it("reuses an active OTA session with a short offer window and replaces an expired unpaid session once", async () => {
    await create();
    const url = "https://checkout.paystack.com/current-session";
    await module.db.update(module.otaBookingsTable).set({
      authorizationUrl: url,
      paymentSessionExpiresAt: new Date(Date.now() + 65000),
      expiresAt: new Date(Date.now() + 180000),
    }).where(eq(module.otaBookingsTable.id, booking.id));
    const start = () => request(`/bookings/${booking.id}/pay`, "user", {});
    gatewayPatch = { status: "abandoned" };
    expect((await (await start()).json()).authorizationUrl).toBe(url);

    await module.db.update(module.otaBookingsTable).set({
      paymentSessionExpiresAt: new Date(Date.now() - 1000),
      expiresAt: new Date(Date.now() + 600000),
    }).where(eq(module.otaBookingsTable.id, booking.id));
    gatewayPatch = { status: "processing" };
    expect((await start()).status).toBe(409);
    gatewayPatch = { status: "abandoned" };
    const originalFetch = globalThis.fetch;
    let calls = 0;
    vi.stubGlobal("fetch", (input: string | URL, options?: RequestInit) => {
      if (!String(input).endsWith("api.paystack.co/transaction/initialize")) return originalFetch(input, options);
      calls++;
      const { reference } = JSON.parse(String(options?.body));
      return Response.json({ status: true, data: {
        reference, authorization_url: "https://checkout.paystack.com/new-session",
      } });
    });
    const responses = await Promise.all([start(), start()]);
    expect(responses.some((response) => response.ok)).toBe(true);
    expect(calls).toBe(1);
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.authorizationUrl).toBe("https://checkout.paystack.com/new-session");
    expect(saved?.previousPaymentReferences).toContain(booking.reference);
    expect(saved?.paymentReference).not.toBe(booking.reference);
  });
  it("initializes a repeated offer once and verifies payment with its original merchant key", async () => {
    const first = await create();
    const repeat = await create();
    expect(repeat.id).toBe(first.id);
    const path = `/bookings/${first.id}`;
    expect((await request(path + "/pay", "user", {})).status).toBe(200);
    await module.db.insert(module.siteSettingsTable).values({
      key: "paystack_secret_key", value: "sk_test_replacement_merchant",
    });
    const originalFetch = globalThis.fetch;
    const verificationKeys: (string | null)[] = [];
    vi.stubGlobal("fetch", (input: string | URL, options?: RequestInit) => {
      if (String(input).includes("api.paystack.co/transaction/verify/")) {
        verificationKeys.push(new Headers(options?.headers).get("Authorization"));
      }
      return originalFetch(input, options);
    });
    expect((await request(path + "/complete", "user", {})).status).toBe(200);
    expect(verificationKeys).toEqual(["Bearer sk_test_fake"]);
    expect(supplierCalls).toBe(1);
  });
  it("records a second verified Paystack reference for reconciliation without purchasing twice", async () => {
    await create();
    const original = booking.reference;
    const replacement = "OTA-" + randomUUID();
    await module.db.update(module.otaBookingsTable).set({
      paymentReference: replacement,
      previousPaymentReferences: [original],
    }).where(eq(module.otaBookingsTable.id, booking.id));
    const { fulfill } = await import("../src/services/ota/booking");
    const confirmed = await fulfill(replacement);
    expect(confirmed.status).toBe("confirmed");
    gatewayPatch = { id: 102 };
    const checks = await Promise.all([
      request(`/admin/bookings/${booking.id}/check-payment`, "super", { reference: original }),
      fulfill(original),
    ]);
    expect((checks[0] as Response).status).toBe(200);
    const { refreshBooking } = await import("../src/services/ota/booking");
    const refreshed = await refreshBooking((await module.db.query.otaBookingsTable.findFirst())!);
    expect(refreshed.paymentIssue).toContain("reconciliation");
    expect(supplierCalls).toBe(1);
    const events = await module.db.query.otaEventsTable.findMany({
      where: eq(module.otaEventsTable.action, "additional_payment_verified"),
    });
    expect(events).toHaveLength(1);
    expect(events[0].details).toMatchObject({ reference: original });
    expect((await module.db.query.otaBookingsTable.findFirst())?.paidPaymentReference).toBe(replacement);
  });
  it("records payment arriving after a checkout has closed without placing a supplier order", async () => {
    await create();
    await module.db.update(module.otaBookingsTable).set({ status: "cancelled" })
      .where(eq(module.otaBookingsTable.id, booking.id));
    const { fulfill } = await import("../src/services/ota/booking");
    const result = await fulfill(booking.reference, booking.id);
    expect(result.status).toBe("requires_review");
    expect(result.paidPaymentReference).toBe(booking.reference);
    expect(supplierCalls).toBe(0);
  });
  it("serializes simultaneous payment redirect updates", async () => {
    await create();
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        request(`/bookings/${booking.id}/pay`, "user", {}),
      ),
    );
    expect(responses.every((r) => [200, 409].includes(r.status))).toBe(true);
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.authorizationUrl).toBe(
      "https://checkout.paystack.com/test-session",
    );
    expect(saved?.status).toBe("payment_pending");
    expect(supplierCalls).toBe(0);
  });
  it("rotates an interrupted unpublished payment session and keeps its original reference", async () => {
    await create();
    const startedAt = new Date(Date.now() - 180000);
    await module.db.update(module.otaBookingsTable).set({ paymentInitializationAt: startedAt })
      .where(eq(module.otaBookingsTable.id, booking.id));
    gatewayPatch = { status: "abandoned", created_at: startedAt.toISOString() };
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, options?: RequestInit) => {
      if (!String(url).endsWith("api.paystack.co/transaction/initialize")) return originalFetch(url, options);
      const { reference } = JSON.parse(String(options?.body));
      return Response.json({ status: true, data: { reference, authorization_url: "https://checkout.paystack.com/recovered" } });
    });
    const response = await request(`/bookings/${booking.id}/pay`, "user", {});
    expect(response.status).toBe(200);
    const saved = await module.db.query.otaBookingsTable.findFirst();
    expect(saved?.reference).toBe(booking.reference);
    expect(saved?.paymentReference).not.toBe(booking.reference);
    expect(saved?.previousPaymentReferences).toContain(booking.reference);
  });
  it("rejects refund transaction IDs that collide when converted to JavaScript numbers", async () => {
    await create();
    await module.db
      .update(module.otaBookingsTable)
      .set({ status: "requires_review", paidAt: new Date() })
      .where(eq(module.otaBookingsTable.id, booking.id));
    gatewayPatch = { id: "9007199254740993", status: "reversed" };
    refundTransaction = "9007199254740992";
    expect(
      (
        await request(`/admin/bookings/${booking.id}/refund-record`, "super", {
          refundId: "77",
          supplierResolved: true,
          note: "Checked refund",
        })
      ).status,
    ).toBe(409);
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "requires_review",
    );
  });
  it("allows the documented supplier creation timeout while keeping reads bounded", async () => {
    await create();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const { getOtaConfig } = await import("../src/services/ota/config");
      const config = await getOtaConfig();
      await duffelRequest(config, "/air/offers/off_test");
      expect(timeout).toHaveBeenLastCalledWith(55000);
      await duffelRequest(config, "/air/orders", "POST", { type: "instant" });
      expect(timeout).toHaveBeenLastCalledWith(135000);
    } finally {
      timeout.mockRestore();
    }
  });
  it("validates webhook signatures and durably queues processing before acknowledging", async () => {
    await create();
    const body = JSON.stringify({
      event: "charge.success",
      data: {
        reference: booking.reference,
        metadata: { otaBookingId: booking.id },
      },
    });
    expect(
      (await request("/payments/webhook", undefined, JSON.parse(body))).status,
    ).toBe(401);
    const response = await httpFetch(`${baseUrl}/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-paystack-signature": createHmac("sha512", "sk_test_fake")
          .update(body)
          .digest("hex"),
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(await module.db.query.otaPaymentJobsTable.findMany()).toHaveLength(
      1,
    );
    expect(supplierCalls).toBe(0);
    const { processOtaPayments } =
      await import("../src/services/ota/paymentQueue");
    await processOtaPayments();
    expect(
      (await module.db.query.otaPaymentJobsTable.findFirst())?.attempts,
    ).toBe(1);
    expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
      "confirmed",
    );
  });
});
it("keeps draining full notification batches until the backlog clears", async () => {
  await create();
  const { workers } = await import("../src/services/workerActivity");
  const { publishBookingUpdates } = await import("../src/services/ota/bookingUpdates");
  await module.db.execute(sql`INSERT INTO ota_events(id, booking_id, actor, action)
    SELECT 'backlog-' || n, ${booking.id}, 'system', 'checkout_created' FROM generate_series(1, 201) n`);
  const wake = vi.spyOn(workers, "wakeMaintenance");
  try {
    await publishBookingUpdates();
    expect(wake).toHaveBeenCalledTimes(1);
    await publishBookingUpdates();
    await publishBookingUpdates();
    expect(wake).toHaveBeenCalledTimes(1);
    const rows = await module.db.execute(sql`SELECT id FROM notifications WHERE id LIKE 'ota:backlog-%'`);
    expect(rows.rows).toHaveLength(201);
  } finally {
    wake.mockRestore();
  }
});
it("publishes durable booking notifications once, routes urgent alerts by role and protects owner timelines", async () => {
  await create();
  const { audit } = await import("../src/services/ota/booking");
  const { publishBookingUpdates } =
    await import("../src/services/ota/bookingUpdates");
  await audit(booking.id, "system", "itinerary_changed", {
    internalError: "PRIVATE PROVIDER DATA",
    passport: "SECRET",
  });
  await audit(booking.id, "operator", "settings_updated", {
    secret: "PRIVATE TOKEN",
  });
  await Promise.all([publishBookingUpdates(), publishBookingUpdates()]);
  const all = await module.db.query.notificationsTable.findMany();
  expect(all.filter((n) => n.userId === "user")).toHaveLength(2);
  expect(all.filter((n) => n.userId === "super")).toHaveLength(1);
  expect(all.filter((n) => ["other", "admin"].includes(n.userId))).toHaveLength(
    0,
  );
  expect(JSON.stringify(all)).not.toMatch(/PRIVATE|SECRET/);
  expect(all.find((n) => n.userId === "super")?.link).toBe(
    `/admin/ota?booking=${booking.id}`,
  );
  expect(
    (await (await request("/updates", "other")).json()).updates,
  ).toHaveLength(0);
  expect(
    (await request(`/bookings/${booking.id}/timeline`, "other")).status,
  ).toBe(404);
  expect((await request(`/admin/bookings/${booking.id}`, "admin")).status).toBe(
    403,
  );
  expect((await request(`/admin/bookings/${booking.id}`, "super")).status).toBe(
    200,
  );
  expect((await request("/admin/overview", "admin")).status).toBe(403);
  const overview = await (await request("/admin/overview", "super")).json();
  expect(overview.totals.total).toBe(1);
  expect(overview.queues.supplier_issues).toBe(0);
  const timeline = await (
    await request(`/bookings/${booking.id}/timeline`, "user")
  ).json();
  expect(timeline.events.map((e: any) => e.title)).toContain(
    "Your itinerary has changed",
  );
  expect(JSON.stringify(timeline)).not.toMatch(
    /PRIVATE|SECRET|settings_updated/,
  );
  await publishBookingUpdates();
  expect(await module.db.query.notificationsTable.findMany()).toHaveLength(
    all.length,
  );
});

it("shows an explicit customer support response without exposing historical internal notes", async () => {
  await create();
  const { audit } = await import("../src/services/ota/booking");
  await audit(booking.id, "operator", "service_request_resolved", {
    note: "INTERNAL ONLY",
  });
  await module.db
    .update(module.otaBookingsTable)
    .set({ serviceRequest: "Please help change my travel dates." })
    .where(eq(module.otaBookingsTable.id, booking.id));
  expect(
    (
      await request(`/admin/bookings/${booking.id}/resolve-request`, "super", {
        note: "Please contact us to review the fare difference.",
      })
    ).status,
  ).toBe(200);
  const timeline = await (
    await request(`/bookings/${booking.id}/timeline`, "user")
  ).json();
  expect(JSON.stringify(timeline)).toContain(
    "Please contact us to review the fare difference.",
  );
  expect(JSON.stringify(timeline)).not.toContain("INTERNAL ONLY");
});

it("counts unread notifications beyond the returned page and prevents another account from marking them read", async () => {
  await module.db.insert(module.notificationsTable).values(
    [1, 2, 3].map((i) => ({
      id: `notice-${i}`,
      userId: "user",
      title: "Booking update",
      message: "Your booking changed",
      type: "booking" as const,
    })),
  );
  const notificationUrl = baseUrl.replace(/\/ota$/, "/notifications");
  const page = await (
    await httpFetch(`${notificationUrl}?limit=1`, {
      headers: { "x-test-user": "user" },
    })
  ).json();
  expect(page.notifications).toHaveLength(1);
  expect(page.unreadCount).toBe(3);
  expect(
    (
      await httpFetch(`${notificationUrl}/notice-1/read`, {
        method: "PUT",
        headers: { "x-test-user": "other" },
      })
    ).status,
  ).toBe(404);
});

it("does not undo a refund or hide a supplier confirmation during concurrent operator verification", async () => {
  await create();
  await module.db
    .update(module.otaBookingsTable)
    .set({ status: "requires_review", paidAt: new Date() })
    .where(eq(module.otaBookingsTable.id, booking.id));
  changeDuringSupplierRead = true;
  expect(
    (
      await request(`/admin/bookings/${booking.id}/reconcile`, "super", {
        providerId: "ord_test",
      })
    ).status,
  ).toBe(409);
  expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
    "refunded",
  );
  await module.db
    .update(module.otaBookingsTable)
    .set({ status: "requires_review" })
    .where(eq(module.otaBookingsTable.id, booking.id));
  changeDuringRefundRead = true;
  expect(
    (
      await request(`/admin/bookings/${booking.id}/refund-record`, "super", {
        refundId: "77",
        supplierResolved: true,
        note: "Full refund verified with the payment provider",
      })
    ).status,
  ).toBe(409);
  expect((await module.db.query.otaBookingsTable.findFirst())?.status).toBe(
    "confirmed",
  );
  expect(
    (await module.db.query.otaEventsTable.findMany()).filter((e) =>
      ["booking_reconciled", "full_refund_verified"].includes(e.action),
    ),
  ).toHaveLength(0);
});

it("retrieves late Travelport tickets without buying again, exposing raw data or clearing payment disputes", async () => {
  await create();
  const { saveOtaConfig } = await import("../src/services/ota/config");
  await saveOtaConfig({
    travelportTestClientId: "fixture-id", travelportTestClientSecret: "fixture-secret",
    travelportTestUsername: "fixture-user", travelportTestPassword: "fixture-password",
    travelportTestPcc: "ABCD_1G", flightsPublicStatus: "disabled",
  }, "super");
  const { maintainOta } = await import("../src/services/ota/maintenance");
  const { customerBooking } = await import("../src/services/ota/booking");
  const [held] = await module.db.update(module.otaBookingsTable).set({
    supplier: "travelport", status: "requires_review", paidAt: new Date(),
    providerBookingId: "TESTPNR", paymentIssue: "manual review",
    providerResult: { awaitingTickets: true, workbench_id: "private", raw: { private: true } },
  }).where(eq(module.otaBookingsTable.id, booking.id)).returning();
  expect(customerBooking(held).providerResult).toEqual({});
  const requests: string[] = [];
  const fallback = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "auth.pp.travelport.net")
      return Response.json({ access_token: "fixture-token", expires_in: 86400 });
    if (url.hostname !== "api.pp.travelport.net") return fallback(input, init);
    requests.push(`${init?.method || "GET"} ${url.pathname}`);
    return Response.json({ ReservationResponse: { Reservation: {
      Offer: [{ Price: { CurrencyCode: { value: held.supplierCurrency }, TotalPrice: Number(held.supplierAmount) } }],
      Receipt: [{ Confirmation: { Locator: { value: "TESTPNR" } }, Document: [{ Number: "0012345678901" }] }],
    } } });
  });
  await maintainOta();
  expect(requests).toHaveLength(0);
  await module.db.update(module.otaBookingsTable).set({ paymentIssue: null })
    .where(eq(module.otaBookingsTable.id, booking.id));
  await maintainOta();
  expect(requests).toEqual(["GET /11/air/book/reservation/reservations/TESTPNR"]);
  expect(await module.db.query.otaBookingsTable.findFirst()).toMatchObject({
    status: "confirmed", providerResult: { documents: [{ unique_identifier: "0012345678901" }] },
  });
});

it("continues paid-booking maintenance and notifications when both new search channels are disabled", async () => {
  await create();
  await module.db
    .update(module.otaBookingsTable)
    .set({
      status: "processing",
      paidAt: new Date(),
      updatedAt: new Date(Date.now() - 11 * 60000),
    })
    .where(eq(module.otaBookingsTable.id, booking.id));
  await (
    await import("../src/services/ota/config")
  ).saveOtaConfig({ flightsEnabled: false, hotelsEnabled: false }, "super");
  await (await import("../src/services/ota/maintenance")).maintainOta();
  const row = await module.db.query.otaBookingsTable.findFirst();
  expect(row?.status).toBe("requires_review");
  expect(row?.notificationSentAt).toBeTruthy();
  expect(
    (await module.db.query.notificationsTable.findMany()).some((n) =>
      n.title.includes("review"),
    ),
  ).toBe(true);
  expect(supplierCalls).toBe(0);
});

it.each(["0.07", "0.14", "1.10", "19.99", "100.01"])(
  "prices %s without binary floating-point overcharges",
  (amount) => {
    const config = configSchema.parse({
      rates: { NGN: 1 },
      flightMarkupPercent: 0,
      serviceFeeNgn: 0,
    });
    expect(price(config, "flight", amount, "NGN").totalKobo).toBe(
      Math.round(Number(amount) * 100),
    );
  },
);

it("does not acknowledge a newer reservation alert while an older email is being sent", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  const { sendEmail } = await import("../src/utils/email");
  vi.mocked(sendEmail).mockImplementationOnce(async () => {
    await module.db
      .update(module.otaBookingsTable)
      .set({
        providerNotice: "The airline updated your itinerary.",
        notificationSentAt: null,
        notificationAttemptAt: null,
        updatedAt: new Date(),
      })
      .where(eq(module.otaBookingsTable.id, booking.id));
    return true;
  });
  const { maintainOta } = await import("../src/services/ota/maintenance");
  await maintainOta();
  expect(
    (await module.db.query.otaBookingsTable.findFirst())?.notificationSentAt,
  ).toBeNull();
  await maintainOta();
  expect(
    (await module.db.query.otaBookingsTable.findFirst())?.notificationSentAt,
  ).toBeTruthy();
});

it("previews draft pricing only for super admins without changing saved prices", async () => {
  const input = {
    kind: "flight",
    amount: "100.00",
    currency: "GBP",
    pricing: {
      rates: { NGN: 1, GBP: 1200 },
      flightMarkupPercent: 5,
      hotelMarkupPercent: 2,
      serviceFeeNgn: 500,
    },
  };
  expect((await request("/admin/price-preview", "admin", input)).status).toBe(
    403,
  );
  const response = await request("/admin/price-preview", "super", input);
  expect(response.status).toBe(200);
  expect((await response.json()).pricing.totalKobo).toBe(12650000);
  expect(
    (await (await import("../src/services/ota/config")).getOtaConfig()).rates
      .GBP,
  ).toBe(1000);
  expect(supplierCalls).toBe(0);
});

it("retries stale supplier events instead of overwriting a newer confirmed-booking revision", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  newerSupplierSnapshot = true;
  await deliverDuffel("order.created", { id: "ord_test" });
  const event = await module.db.query.otaDuffelEventsTable.findFirst();
  expect(event?.completedAt).toBeNull();
  expect(event?.attempts).toBe(1);
  expect(
    (await module.db.query.otaBookingsTable.findFirst())?.providerNotice,
  ).toBe("A newer supplier update was saved.");
  newerSupplierSnapshot = false;
  await module.db
    .update(module.otaDuffelEventsTable)
    .set({ availableAt: new Date(Date.now() - 1000) });
  await (
    await import("../src/services/ota/duffelWebhooks")
  ).processDuffelEvents();
  expect(
    (await module.db.query.otaDuffelEventsTable.findFirst())?.completedAt,
  ).toBeTruthy();
});

it("paginates owner history without leaking other accounts and reports owner totals", async () => {
  await create();
  const row = (await module.db.query.otaBookingsTable.findFirst())!;
  await module.db.insert(module.otaBookingsTable).values(
    Array.from({ length: 51 }, (_, i) => ({
      ...row,
      checkoutKey: null,
      id: randomUUID(),
      reference: `OTA-history-${i}`,
      clerkUserId: i === 50 ? "other" : "user",
    })),
  );
  const first = await (await request("/bookings", "user")).json();
  expect(first.bookings).toHaveLength(50);
  expect(first.nextOffset).toBe(50);
  expect(first.summary.pending).toBe(51);
  const next = await (await request("/bookings?offset=50", "user")).json();
  expect(next.bookings).toHaveLength(1);
  expect(next.nextOffset).toBeNull();
  expect(
    new Set([...first.bookings, ...next.bookings].map((b) => b.id)).size,
  ).toBe(51);
  expect((await request("/bookings?offset=-1", "user")).status).toBe(400);
});

it("matches supplier decimals exactly while rejecting changed and malformed amounts", () => {
  expect(sameSupplierAmount("100.0", "100.00")).toBe(true);
  expect(sameSupplierAmount("100.01", "100.00")).toBe(false);
  expect(sameSupplierAmount("not-money", "100.00")).toBe(false);
});

it("rejects a passport which expires before the itinerary ends before accepting payment", async () => {
  await create();
  const response = await request("/bookings", "user", {
    kind: "flight",
    offerId: "off_test",
    expectedTotalKobo: 10000000,
    acceptedTerms: true,
    contact: booking.contact,
    travellers: booking.travellers.map((p: any) => ({
      ...p,
      identity_documents: [
        {
          type: "passport",
          issuing_country_code: "NG",
          unique_identifier: "TEST12345",
          expires_on: new Date(Date.now() + 20 * 86400000)
            .toISOString()
            .slice(0, 10),
        },
      ],
    })),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toContain("last flight");
  expect(supplierCalls).toBe(0);
});

it("includes the airline reference and operating carrier in a confirmation email", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  supplierSnapshotPatch = {
    slices: [{ segments: [{
      origin: { iata_code: "LOS" },
      destination: { iata_code: "LHR" },
      departing_at: "2026-12-01T12:00:00",
      arriving_at: "2026-12-01T18:00:00",
      operating_carrier: { name: "A & B Airways" },
    }] }],
  };
  await request(`/bookings/${booking.id}/refresh`, "user", {});
  const { sendEmail } = await import("../src/utils/email");
  vi.mocked(sendEmail).mockClear();
  await (await import("../src/services/ota/maintenance")).maintainOta();
  const email = vi.mocked(sendEmail).mock.calls[0]?.[0];
  expect(email?.text).toContain("Supplier reference: ABC123");
  expect(email?.text).toContain("LOS 2026-12-01T12:00:00 → LHR 2026-12-01T18:00:00");
  expect(email?.html).toContain("Operated by A &amp; B Airways");
});

it("does not re-notify a cancellation or report an itinerary change for a cancelled reservation", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  supplierCancelled = true;
  await deliverDuffel("order.created", { id: "ord_test" });
  const sentAt = new Date();
  await module.db
    .update(module.otaBookingsTable)
    .set({ notificationSentAt: sentAt })
    .where(eq(module.otaBookingsTable.id, booking.id));
  await deliverDuffel("order.airline_initiated_change_detected", {
    id: "ord_test",
  });
  expect(
    (
      await module.db.query.otaBookingsTable.findFirst()
    )?.notificationSentAt?.getTime(),
  ).toBe(sentAt.getTime());
  expect(
    (await module.db.query.otaEventsTable.findMany()).filter(
      (e) => e.action === "itinerary_changed",
    ),
  ).toHaveLength(0);
});

it("limits one authenticated account without blocking another account on the same network", async () => {
  for (let i = 0; i < 60; i++)
    expect((await request("/config", "user")).status).toBe(200);
  const blocked = await request("/config", "user");
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect((await request("/config", "other")).status).toBe(200);
});

it("retains the supplier reservation without repeating a purchase when its confirmation audit fails", async () => {
  await create();
  await module.pool.query(
    "ALTER TABLE ota_events ADD CONSTRAINT ota_test_audit_failure CHECK (action <> 'provider_confirmed')",
  );
  try {
    const response = await request(
      `/bookings/${booking.id}/complete`,
      "user",
      {},
    );
    expect(response.status).toBe(200);
    const row = (await response.json()).booking;
    expect(row.status).toBe("requires_review");
    expect(row.providerBookingId).toBe("ord_test");
    await request(`/bookings/${booking.id}/complete`, "user", {});
    expect(supplierCalls).toBe(1);
  } finally {
    await module.pool.query(
      "ALTER TABLE ota_events DROP CONSTRAINT ota_test_audit_failure",
    );
  }
});

it("uses a booking's original supplier mode when new sales settings change", async () => {
  await create();
  await (
    await import("../src/services/ota/config")
  ).saveOtaConfig(
    {
      mode: "live",
      flightsEnabled: false,
      hotelsEnabled: false,
      salesEnabled: false,
    },
    "super",
  );
  const response = await request(
    `/bookings/${booking.id}/complete`,
    "user",
    {},
  );
  expect((await response.json()).booking.status).toBe("confirmed");
  expect(supplierCalls).toBe(1);
});

it("backs off failed supplier refreshes so they do not starve other bookings", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  const row = (await module.db.query.otaBookingsTable.findFirst())!;
  const old = new Date(Date.now() - 20 * 60000);
  await module.db
    .update(module.otaBookingsTable)
    .set({ syncedAt: old, notificationSentAt: new Date() })
    .where(eq(module.otaBookingsTable.id, row.id));
  await module.db.insert(module.otaBookingsTable).values(
    Array.from({ length: 10 }, (_, i) => ({
      ...row,
      checkoutKey: null,
      id: `000-failed-${i}`,
      reference: `OTA-failed-${i}`,
      providerBookingId: `ord_unavailable${i}`,
      syncedAt: old,
      notificationSentAt: new Date(),
    })),
  );
  const { maintainOta } = await import("../src/services/ota/maintenance");
  await maintainOta();
  expect(
    (
      await module.db.query.otaBookingsTable.findFirst({
        where: eq(module.otaBookingsTable.id, row.id),
      })
    )?.syncedAt?.getTime(),
  ).toBe(old.getTime());
  await maintainOta();
  expect(
    (
      await module.db.query.otaBookingsTable.findFirst({
        where: eq(module.otaBookingsTable.id, row.id),
      })
    )?.syncedAt?.getTime(),
  ).toBeGreaterThan(old.getTime());
  expect(supplierCalls).toBe(1);
});

it("rounds decimal conversion, markup and service fees exactly to kobo", () => {
  const config = configSchema.parse({
    rates: { NGN: 1, GBP: 1.4 },
    flightMarkupPercent: 10,
    serviceFeeNgn: 0.145,
  });
  expect(price(config, "flight", "0.10", "GBP")).toMatchObject({
    supplierKobo: 14,
    markupKobo: 2,
    feeKobo: 15,
    totalKobo: 31,
  });
  expect(() => price(config, "flight", "1e999", "GBP")).toThrow();
});

it("prices supported currencies and rejects replay, currency and mode mismatches", () => {
  const config = configSchema.parse({
    rates: { NGN: 1, GBP: 1000 },
    flightMarkupPercent: 5,
    serviceFeeNgn: 100,
  });
  expect(price(config, "flight", "100", "GBP").totalKobo).toBe(10510000);
  expect(() => price(config, "flight", "100", "USD")).toThrow("Pricing");
  const checkout = {
    id: "one",
    reference: "OTA-one",
    amountKobo: 100,
    mode: "test",
  };
  const valid = {
    status: "success",
    reference: "OTA-one",
    currency: "NGN",
    amount: 100,
    domain: "test",
    metadata: { otaBookingId: "one", type: "ota_booking" },
  };
  expect(() => validatePayment(valid, checkout)).not.toThrow();
  for (const patch of [
    { reference: "other" },
    { currency: "USD" },
    { domain: "live" },
    { metadata: { otaBookingId: "two" } },
    { amount: 1 },
  ])
    expect(() => validatePayment({ ...valid, ...patch }, checkout)).toThrow();
});

it("rejects mismatched supplier snapshots without replacing a confirmed itinerary", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  const { refreshBooking } = await import("../src/services/ota/booking");
  const original = (await module.db.query.otaBookingsTable.findFirst())!;
  for (const patch of [
    { metadata: { ota_booking_id: "another-checkout" } },
    { total_amount: "1.00" },
    { total_currency: "USD" },
    { live_mode: true },
  ]) {
    supplierSnapshotPatch = patch;
    await expect(refreshBooking(original)).rejects.toThrow(
      "Provider record mismatch",
    );
    const saved = (await module.db.query.otaBookingsTable.findFirst())!;
    expect(saved.revision).toBe(original.revision);
    expect(saved.providerResult).toEqual(original.providerResult);
  }
  expect(supplierCalls).toBe(1);
});

it("rejects opposite-mode supplier data during manual and webhook reconciliation", async () => {
  await create();
  await request(`/bookings/${booking.id}/complete`, "user", {});
  const original = (await module.db.query.otaBookingsTable.findFirst())!;
  supplierSnapshotPatch = { live_mode: true };
  expect(
    (
      await request(`/admin/bookings/${booking.id}/reconcile`, "super", {
        providerId: "ord_test",
      })
    ).status,
  ).toBe(409);
  await deliverDuffel("order.created", { id: "ord_test" });
  const saved = (await module.db.query.otaBookingsTable.findFirst())!;
  expect(saved.revision).toBe(original.revision);
  expect(
    (await module.db.query.otaDuffelEventsTable.findFirst())?.issue,
  ).toBeTruthy();
});

it("rejects concurrent stale OTA setting saves instead of losing a credential rotation", async () => {
  const { saveOtaConfig, getOtaConfig } =
    await import("../src/services/ota/config");
  const query = module.db.query.siteSettingsTable;
  const original = query.findFirst.bind(query);
  let arrived = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi
    .spyOn(query, "findFirst")
    .mockImplementation(async (...args: any[]) => {
      const row = await (original as any)(...args);
      if (arrived < 2) {
        arrived++;
        if (arrived === 2) release();
        await barrier;
      }
      return row;
    });
  let outcomes: PromiseSettledResult<any>[];
  try {
    outcomes = await Promise.allSettled([
      saveOtaConfig({ duffelTestToken: "duffel_test_rotated" }, "super"),
      saveOtaConfig({ serviceFeeNgn: 250 }, "super"),
    ]);
  } finally {
    spy.mockRestore();
  }
  expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const failure = outcomes.find(
    (r) => r.status === "rejected",
  ) as PromiseRejectedResult;
  expect(failure.reason.status).toBe(409);
  // Retrying the rejected partial change after refreshing preserves both edits.
  if (outcomes[0].status === "rejected")
    await saveOtaConfig({ duffelTestToken: "duffel_test_rotated" }, "super");
  else await saveOtaConfig({ serviceFeeNgn: 250 }, "super");
  const config = await getOtaConfig();
  expect(config.duffelTestToken).toBe("duffel_test_rotated");
  expect(config.serviceFeeNgn).toBe(250);
});

it("emails a verified full refund even when an earlier cancellation notice was already sent", async () => {
  await create();
  await module.db
    .update(module.otaBookingsTable)
    .set({
      status: "cancelled",
      paidAt: new Date(),
      notificationSentAt: new Date(),
    })
    .where(eq(module.otaBookingsTable.id, booking.id));
  expect(
    (
      await request(`/admin/bookings/${booking.id}/refund-record`, "super", {
        refundId: "77",
        supplierResolved: true,
        note: "Supplier cancellation has been verified",
      })
    ).status,
  ).toBe(200);
  expect(
    (await module.db.query.otaBookingsTable.findFirst())?.notificationSentAt,
  ).toBeNull();
  const { sendEmail } = await import("../src/utils/email");
  vi.mocked(sendEmail).mockClear();
  await (await import("../src/services/ota/maintenance")).maintainOta();
  expect(
    vi
      .mocked(sendEmail)
      .mock.calls.some(([message]) =>
        message.subject.includes("fully refunded"),
      ),
  ).toBe(true);
  expect(
    (await module.db.query.otaBookingsTable.findFirst())?.notificationSentAt,
  ).toBeTruthy();
});

describe("EHajj admin integration", () => {
  const upstream = "https://ehajj.example.test/mobile";
  const calls: {
    path: string;
    headers: Headers;
    method?: string;
    form?: Record<string, FormDataEntryValue>;
  }[] = [];
  let registrationFails = false;
  const documents = {
    id_document: 1,
    description: "Visa",
    piece_jointe: "https://files.example.test/private.pdf",
  };
  const responses: Record<string, unknown> = {
    getAllProduitsAgence: [
      {
        id_produit: 12,
        libelle_produit: "Assigned programme",
        activite_produit: "HADJ",
        edition: "2026",
      },
      {
        id_produit: 13,
        libelle_produit: "Other programme",
        activite_produit: "OUMRAH",
        edition: "2026",
      },
    ],
    "getPelerinsByProduit/12": [
      {
        id_pelerin: 101,
        prenom_pelerin: "Test",
        nom_pelerin: "Pilgrim",
        amount_paid: 150,
        rest: 50,
      },
    ],
    "getPelerinDetails/101": {
      civilite_pelerin: { prenom: "Test", groupe_ethenique: "excluded" },
      package: { designation: "Standard", tarif: 200 },
      passeport: { numero: "TEST5678" },
    },
    "getPelerinVersement/101": {
      total_a_payer: 200,
      total_verse: 150,
      reste_a_payer: 50,
      versements: [],
    },
    "getVoyagePelerin/101": {
      lieu_depart_aller: "LOS",
      lieu_arrivee_aller: "JED",
    },
    "getHebergementPelerin/101": {
      hebergement_makkah: { batiment: "Hotel" },
      hebergement_medine: "Non attribue",
    },
    "getPelerinServiceAdd/101":
      "Aucun service additionnel trouve pour ce pelerin.",
    "getPelerinGroupe/101": {
      groupe: { nom_groupe: "Group A" },
      membres_groupe: [{ nom_complet: "Other agency member" }],
    },
    "getDocumentsPelerin/101": [documents],
    getAllBanquesAgence: [{ id_banque: 3, nom_banque: "Agency bank" }],
    getAllComptesBancairesAgence: [
      {
        id_compte_bancaire: 5,
        libelle_compte_bancaire: "Agency account",
        numero_compte_bancaire: "TEST12345",
        nom_banque: "Agency bank",
      },
    ],
    addPelerin: {
      id_pelerin: 245,
      numero_pelerin: 37,
      pelerin_uuid: "test-pilgrim",
      id_versement_pelerin: 512,
      code_versement_pelerin: 58,
      reste_a_verse: 100000,
    },
  };

  function request(
    path: string,
    user?: string,
    method = "GET",
    body?: unknown,
  ) {
    return httpFetch(baseUrl.replace(/\/ota$/, "/admin/ehajj") + path, {
      method,
      headers: {
        ...(user ? { "x-test-user": user } : {}),
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  beforeEach(async () => {
    vi.stubEnv("EHAJJ_API_BASE_URL", upstream);
    vi.stubEnv("EHAJJ_AGENCY_KEY", "");
    await module.db.delete(module.ehajjRegistrationsTable);
    await module.db.delete(module.ehajjGrantsTable);
    await module.db.delete(module.ehajjConnectionsTable);
    calls.length = 0;
    registrationFails = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.startsWith(upstream + "/api/"))
          throw new Error("Unexpected fetch in EHajj test");
        const endpoint = url.slice((upstream + "/api/").length);
        calls.push({
          path: endpoint,
          headers: new Headers(init?.headers),
          method: init?.method,
          ...(init?.body instanceof FormData
            ? { form: Object.fromEntries(init.body.entries()) }
            : {}),
        });
        if (endpoint === "addPelerin" && registrationFails)
          throw new Error("Lost response after provider commit");
        if (!(endpoint in responses))
          return Response.json({ code: 404, data: null }, { status: 404 });
        return Response.json({ code: 200, data: responses[endpoint] });
      }),
    );
  });

  async function connect() {
    const response = await request("/settings", "super", "PUT", {
      version: null,
      enabled: true,
      agencyKey: "fixture-agency",
      jwt: "fixture-jwt",
    });
    expect(response.status).toBe(200);
    const settings = await response.json();
    expect(settings).toMatchObject({
      hasAgencyKey: true,
      hasJwt: true,
      enabled: true,
    });
    expect(JSON.stringify(settings)).not.toContain("fixture-");
    return settings;
  }

  it("reports provider setup before fetching products and explains the HTTPS requirement", async () => {
    expect(await (await request("/settings", "super")).json()).toMatchObject({
      enabled: false, saved: false,
    });
    const missing = await request("/products", "super");
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ error: expect.stringContaining("Save and enable") });
    vi.stubEnv("EHAJJ_API_BASE_URL", "http://ehajj.example.test/mobile");
    const insecure = await request("/products", "super");
    expect(insecure.status).toBe(503);
    expect(await insecure.json()).toMatchObject({ error: expect.stringContaining("HTTPS") });
    expect(calls).toHaveLength(0);
  });

  it("releases an encrypted PDF to the verified booking owner without contacting EHajj", async () => {
    const bookingId = await packageFixture(["payment-one", "payment-two"]);
    const reference = "RDH-DELIVERY-TEST";
    const url = baseUrl.replace(/\/ota$/, "/admin/ehajj/delivery/bookings/") + reference;
    const pdf = "%PDF-1.7\nPrivate fixture\n%%EOF";
    await module.db.update(module.bookingsTable).set({ reference, status: "confirmed" })
      .where(eq(module.bookingsTable.id, bookingId));
    const release = (user: string, recipientId = "user") => {
      const body = new FormData();
      body.set("type", "visa");
      body.set("bookingId", bookingId);
      body.set("recipientId", recipientId);
      body.set("confirmed", "yes");
      body.set("file", new Blob([pdf], { type: "application/pdf" }), "visa.pdf");
      return httpFetch(url, { method: "POST", headers: { "x-test-user": user }, body });
    };
    expect((await release("admin")).status).toBe(403);
    expect((await release("super")).status).toBe(409);
    await module.db.update(module.paymentsTable).set({ status: "verified" })
      .where(eq(module.paymentsTable.bookingId, bookingId));
    const lookup = await request("/delivery/bookings/" + reference, "super");
    expect(await lookup.json()).toMatchObject({ booking: { id: bookingId, recipientId: "user", eligible: true } });
    expect((await release("super", "other")).status).toBe(409);
    const response = await release("super");
    expect(response.status).toBe(201);
    const { id } = await response.json();
    const { uploadToR2 } = await import("../src/lib/r2");
    expect(uploadToR2).toHaveBeenLastCalledWith("ehajj-private/" + id + "/payload", expect.any(Buffer), "application/octet-stream");
    const [, stored] = vi.mocked(uploadToR2).mock.lastCall!;
    expect(stored.toString()).toMatch(/^enc:v1:/);
    expect(stored.includes(Buffer.from(pdf))).toBe(false);
    const root = baseUrl.replace(/\/ota$/, "");
    const docPath = "/documents/" + id + "/ehajj-download";
    expect((await httpFetch(root + docPath)).status).toBe(401);
    for (const user of ["other", "admin", "super"])
      expect((await httpFetch(root + docPath, { headers: { "x-test-user": user } })).status).toBe(404);
    expect((await httpFetch(root + "/files/ehajj-private/" + encodeURIComponent(id + "/payload"))).status).toBe(404);
    const downloaded = await httpFetch(root + docPath, { headers: { "x-test-user": "user" } });
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("cache-control")).toBe("private, no-store");
    expect(downloaded.headers.get("content-disposition")).toContain("attachment");
    expect(await downloaded.text()).toBe(pdf);
    expect(await module.db.query.notificationsTable.findFirst()).toMatchObject({ userId: "user", type: "document", link: "/dashboard/documents" });
    expect(calls).toHaveLength(0);
  });

  it("requires Super Admin for credential changes and invalidates grants on agency key replacement", async () => {
    expect((await request("/access")).status).toBe(401);
    expect((await request("/access", "user")).status).toBe(403);
    expect((await request("/settings", "admin")).status).toBe(403);
    const settings = await connect();
    const stored = await module.db.query.ehajjConnectionsTable.findFirst();
    expect(stored?.agencyKey).toMatch(/^enc:v1:/);
    expect(stored?.jwt).toMatch(/^enc:v1:/);
    expect(
      (
        await request("/grants", "admin", "PUT", {
          userId: "admin",
          productId: 12,
          permissions: ["finance"],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request("/grants", "super", "PUT", {
          userId: "admin",
          productId: 12,
          permissions: ["pilgrims"],
        })
      ).status,
    ).toBe(200);
    expect(await (await request("/access", "admin")).json()).toMatchObject({
      allowed: true,
      manage: false,
    });
    const changed = await request("/settings", "super", "PUT", {
      version: settings.version,
      enabled: true,
      agencyKey: "new-fixture-agency",
    });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ hasJwt: false });
    expect(await (await request("/access", "admin")).json()).toMatchObject({
      allowed: false,
    });
    expect(
      (
        await request("/settings", "super", "PUT", {
          version: settings.version,
          enabled: false,
        })
      ).status,
    ).toBe(409);
  });

  it("scopes product and pilgrim reads and redacts finance and document fields", async () => {
    await connect();
    expect((await request("/products", "admin")).status).toBe(403);
    expect(
      (
        await request("/grants", "super", "PUT", {
          userId: "admin",
          productId: 12,
          permissions: ["pilgrims", "operations"],
        })
      ).status,
    ).toBe(200);
    const products = await (await request("/products", "admin")).json();
    expect(
      products.products.map((product: { id: number }) => product.id),
    ).toEqual([12]);
    expect((await request("/products/13/pilgrims", "admin")).status).toBe(403);
    const roster = await (
      await request("/products/12/pilgrims", "admin")
    ).json();
    expect(roster.pilgrims[0].fields).toEqual({
      "First name": "Test",
      "Last name": "Pilgrim",
    });
    expect(
      (await request("/products/12/pilgrims/101/payments", "admin")).status,
    ).toBe(403);
    expect(
      (await request("/products/12/pilgrims/102/profile", "admin")).status,
    ).toBe(404);
    const profile = await (
      await request("/products/12/pilgrims/101/profile", "admin")
    ).json();
    expect(profile.sections[0].fields).toEqual({ "First name": "Test" });
    expect(JSON.stringify(profile)).not.toMatch(/Tariff|Passport|excluded/);
    expect(
      calls
        .find((call) => call.path === "getAllProduitsAgence")
        ?.headers.get("authorization"),
    ).toBeNull();
    const detail = calls.find((call) => call.path === "getPelerinDetails/101");
    expect(detail?.method).toBe("GET");
    expect(detail?.headers.get("authorizationagencekey")).toBe(
      "fixture-agency",
    );
    expect(detail?.headers.get("authorization")).toBe("Bearer fixture-jwt");
    expect(calls.some((call) => call.path === "getPelerinDetails/102")).toBe(
      false,
    );
  });

  it("reads documented detail shapes while keeping provider document URLs and member data private", async () => {
    await connect();
    for (const view of [
      "travel",
      "accommodation",
      "services",
      "group",
      "payments",
      "documents",
    ]) {
      const response = await request(
        "/products/12/pilgrims/101/" + view,
        "super",
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.sections).toBeInstanceOf(Array);
      expect(JSON.stringify(body)).not.toMatch(
        /https:\/\/files|Other agency member/,
      );
      if (view === "services") expect(body.sections).toEqual([]);
      if (view === "accommodation")
        expect(body.sections[1].fields).toEqual({ Assignment: "Unassigned" });
      if (view === "documents")
        expect(body.sections[0].fields.Attachment).toBe("Reported by EHajj");
    }
  });

  async function standaloneFixture() {
    await connect();
    await module.db.update(module.ehajjConnectionsTable).set({ jwt: null });
    return {
      firstName: "Test",
      lastName: "Pilgrim",
      gender: "f",
      passportNumber: "TEST12345",
      phone: "+2348012345678",
      packageId: 88,
      amount: "1500000",
      currency: "XOF",
      paymentMethod: 3,
      paymentReference: "EXTERNAL-RECEIPT-1",
      sourceBankId: 3,
      destinationAccountId: 5,
      accountingConfirmed: true,
    };
  }

  it("registers an independent pilgrim and external first payment exactly once", async () => {
    const input = await standaloneFixture();
    expect((await request("/payment-options", "admin")).status).toBe(403);
    expect(
      (await request("/registrations/prepare", "admin", "POST", input)).status,
    ).toBe(403);
    const response = await request(
      "/registrations/prepare",
      "super",
      "POST",
      input,
    );
    expect(response.status).toBe(200);
    const { registration } = await response.json();
    const rows = await module.db.select().from(module.ehajjRegistrationsTable);
    expect(rows[0].payload).toMatch(/^enc:v1:/);
    expect(rows[0].payload).not.toContain("TEST12345");
    expect(calls).toHaveLength(0);
    const results = await Promise.all(
      [1, 2].map(() =>
        request(
          "/registrations/" + registration.id + "/submit",
          "super",
          "POST",
          { confirmed: true, version: registration.version },
        ),
      ),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    const sent = calls.filter((call) => call.path === "addPelerin");
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.get("authorization")).toBeNull();
    expect(sent[0].headers.get("authorizationagencekey")).toBe(
      "fixture-agency",
    );
    expect(sent[0].headers.has("content-type")).toBe(false);
    expect(sent[0].form).toMatchObject({
      first_name: "Test",
      last_name: "Pilgrim",
      gender: "f",
      passport_number: "TEST12345",
      package_id: "88",
      payment_amount: "1500000",
      payment_method: "3",
      payment_reference: "EXTERNAL-RECEIPT-1",
      source_bank_id: "3",
      destination_bank_account_id: "5",
    });
    expect(sent[0].form).not.toHaveProperty("currency");
    expect(await module.db.select().from(module.paymentsTable)).toHaveLength(0);
    expect(await module.db.select().from(module.bookingsTable)).toHaveLength(0);
    expect(
      (await module.db.query.ehajjRegistrationsTable.findFirst())?.state,
    ).toBe("confirmed");
    expect(
      (await request("/registrations/prepare", "super", "POST", input)).status,
    ).toBe(409);
    expect(
      (await (await request("/registrations", "super")).json()).registrations[0]
        .result.id_pelerin,
    ).toBe(245);
    expect((await request("/registrations", "admin")).status).toBe(403);
    expect((await request("/handoff?reference=anything", "super")).status).toBe(
      404,
    );
  });

  it("requires fresh confirmation after a prepared registration is edited", async () => {
    const input = await standaloneFixture();
    const first = (
      await (
        await request("/registrations/prepare", "super", "POST", input)
      ).json()
    ).registration;
    const second = (
      await (
        await request("/registrations/prepare", "super", "POST", {
          ...input,
          amount: "1400000",
        })
      ).json()
    ).registration;
    expect(second.id).toBe(first.id);
    expect(second.version).not.toBe(first.version);
    expect(
      (
        await request(
          "/registrations/" + first.id + "/submit",
          "super",
          "POST",
          { confirmed: true, version: first.version },
        )
      ).status,
    ).toBe(409);
    expect(calls).toHaveLength(0);
    expect(
      (
        await request(
          "/registrations/" + second.id + "/submit",
          "super",
          "POST",
          { confirmed: true, version: second.version },
        )
      ).status,
    ).toBe(200);
    expect(
      calls.find((call) => call.path === "addPelerin")?.form?.payment_amount,
    ).toBe("1400000");
  });

  it("holds an uncertain registration and prevents duplicate external payment records", async () => {
    const input = await standaloneFixture();
    const { registration } = await (
      await request("/registrations/prepare", "super", "POST", input)
    ).json();
    registrationFails = true;
    const submit = () =>
      request(
        "/registrations/" + registration.id + "/submit",
        "super",
        "POST",
        { confirmed: true, version: registration.version },
      );
    expect((await (await submit()).json()).registration.state).toBe(
      "requires_review",
    );
    await submit();
    expect(calls.filter((call) => call.path === "addPelerin")).toHaveLength(1);
  });

  it("validates declared payment details and rejects unexpected gateway linkage", async () => {
    const input = await standaloneFixture();
    for (const invalid of [
      { ...input, amount: "0" },
      { ...input, paymentReference: undefined },
      { ...input, destinationAccountId: undefined },
      { ...input, accountingConfirmed: false },
      { ...input, paymentId: "paystack-record" },
    ])
      expect(
        (await request("/registrations/prepare", "super", "POST", invalid))
          .status,
      ).toBe(400);
    expect(calls).toHaveLength(0);
    const cash = { ...input, paymentMethod: 1, paymentReference: undefined };
    expect(
      (await request("/registrations/prepare", "super", "POST", cash)).status,
    ).toBe(200);
  });

  it("holds insecure connections and rejects cross-origin financial mutations", async () => {
    await connect();
    vi.stubEnv("EHAJJ_API_BASE_URL", "http://5.196.194.160/ehadj/api_mobile");
    const settings = await (await request("/settings", "super")).json();
    expect(settings.baseUrl).toBeNull();
    expect(settings.transportIssue).toContain("HTTPS");
    expect((await request("/products", "super")).status).toBe(503);
    const crossOrigin = await httpFetch(
      baseUrl.replace(/\/ota$/, "/admin/ehajj/settings"),
      {
        method: "PUT",
        headers: {
          "x-test-user": "super",
          "Content-Type": "application/json",
          Origin: "https://untrusted.example",
        },
        body: JSON.stringify({ version: null, enabled: false }),
      },
    );
    expect(crossOrigin.status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});
