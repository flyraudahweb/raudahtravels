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
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import express from "express";
import EmbeddedPostgres from "embedded-postgres";
import { eq } from "drizzle-orm";

const r2Objects = new Map<
  string,
  { body: Buffer; contentType: string; ownerId?: string }
>();

vi.mock("@clerk/express", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/express")>()),
  getAuth: (req: any) => ({ userId: req.headers["x-test-user"] }),
}));
vi.mock("../src/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/lib/r2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/r2")>();
  return {
    ...actual,
    isR2Configured: vi.fn(async () => true),
    r2Client: {
      send: vi.fn(async (cmd: any) => {
        const key = cmd?.input?.Key as string | undefined;
        const obj = key ? r2Objects.get(key) : undefined;
        if (!obj) {
          const err: any = new Error("NoSuchKey");
          err.name = "NoSuchKey";
          throw err;
        }
        return {
          ContentType: obj.contentType,
          ContentLength: obj.body.length,
          Metadata: obj.ownerId ? { owner: obj.ownerId } : {},
        };
      }),
    },
    getFromR2: vi.fn(async (key: string) => {
      const obj = r2Objects.get(key);
      if (!obj) {
        const err: any = new Error("NoSuchKey");
        err.name = "NoSuchKey";
        throw err;
      }
      return {
        body: Readable.from(obj.body),
        contentType: obj.contentType,
        contentLength: obj.body.length,
        ownerId: obj.ownerId,
      };
    }),
  };
});

let pg: EmbeddedPostgres;
let directory: string;
let dbModule: typeof import("@workspace/db");
let registrationService: typeof import("../src/services/registration/RegistrationService");
let app: ReturnType<typeof express>;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let baseUrl: string;
let closeTestPool: (() => Promise<void>) | undefined;

// Minimal valid 1x1 PNG bytes for data:image/png validation tests
const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function api(
  urlPath: string,
  opts: { method?: string; user?: string; body?: unknown } = {},
) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || "GET",
    headers: {
      "Content-Type": "application/json",
      ...(opts.user ? { "x-test-user": opts.user } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }
  return { status: res.status, json, text };
}

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const n = (socket.address() as any).port;
      socket.close(() => resolve(n));
    });
  });

  directory = await mkdtemp(path.join(tmpdir(), "raudah-backend-fixes-test-"));
  pg = new EmbeddedPostgres({
    databaseDir: path.join(directory, "postgres"),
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
  await pg.start();
  await pg.createDatabase("backend_fixes_test");
  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/backend_fixes_test`;

  dbModule = await import("@workspace/db");
  closeTestPool = trackTestPool(dbModule.pool);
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
  await dbModule.pool.query(schema);
  await dbModule.pool.query(
    "CREATE SEQUENCE IF NOT EXISTS bookings_id_number_seq START 1",
  );
  await dbModule.pool.query(
    "DROP TABLE IF EXISTS commission_payment_audit_logs, commission_payment_allocations, commission_payments, commission_records CASCADE",
  );
  const migrationSql = await readFile(
    path.join(root, "lib/db/drizzle/0025_commission_payments.sql"),
    "utf8",
  );
  await dbModule.pool.query(migrationSql);

  registrationService = await import(
    "../src/services/registration/RegistrationService"
  );

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).log = { error: vi.fn(), info: vi.fn() };
    next();
  });
  app.use("/api", (await import("../src/routes/index")).default);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/api`;
}, 120000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeTestPool?.();
  if (pg) await pg.stop();
  if (
    directory &&
    path.dirname(directory) === tmpdir() &&
    path.basename(directory).startsWith("raudah-backend-fixes-test-")
  ) {
    await rm(directory, { recursive: true, force: true });
  }
});

let superId: string;
let adminId: string;
let userId: string;
let agentProfileId: string;
let agentId: string;
let pkgId: string;

beforeEach(async () => {
  r2Objects.clear();
  const tables = await dbModule.pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  const names = (tables.rows as { tablename: string }[])
    .map((r) => `"${r.tablename}"`)
    .join(", ");
  if (names) {
    await dbModule.pool.query(`TRUNCATE TABLE ${names} CASCADE`);
  }

  superId = randomUUID();
  adminId = randomUUID();
  userId = randomUUID();
  agentProfileId = randomUUID();
  agentId = randomUUID();
  pkgId = randomUUID();

  await dbModule.db.insert(dbModule.profilesTable).values([
    {
      id: superId,
      clerkUserId: "clerk-super",
      email: "super@test.local",
      fullName: "Super Admin",
      role: "super_admin",
      accountStatus: "active",
    },
    {
      id: adminId,
      clerkUserId: "clerk-admin",
      email: "admin@test.local",
      fullName: "Admin User",
      role: "admin",
      accountStatus: "active",
    },
    {
      id: userId,
      clerkUserId: "clerk-user",
      email: "pilgrim@test.local",
      fullName: "Pilgrim User",
      phone: "+2348012345678",
      role: "user",
      accountStatus: "active",
    },
    {
      id: agentProfileId,
      clerkUserId: "clerk-agent",
      email: "agent@test.local",
      fullName: "Agent Owner",
      phone: "+2348099999999",
      role: "agent",
      accountStatus: "active",
    },
  ]);

  await dbModule.db.insert(dbModule.agentsTable).values({
    id: agentId,
    userId: agentProfileId,
    businessName: "Al-Noor Travels",
    contactPerson: "Agent Owner",
    email: "agent@test.local",
    phone: "+2348099999999",
    agentCode: "AG-TEST01",
    commissionRate: "10",
    commissionType: "percentage",
    status: "active",
  });

  await dbModule.db.insert(dbModule.agentWalletsTable).values({
    id: randomUUID(),
    agentId,
    balance: "1000000",
  });

  await dbModule.db.insert(dbModule.packagesTable).values({
    id: pkgId,
    name: "Umrah Standard 2027",
    type: "umrah",
    category: "standard",
    description: "Standard Umrah Package",
    price: "500000",
    durationDays: 14,
    departureDate: "2027-06-01",
    returnDate: "2027-06-15",
    capacity: 10,
    maxCapacity: 10,
    currentBookings: 0,
    status: "active",
    isActive: true,
    pricingOverrides: {},
  });
});

describe("Backend Concurrency, Stability, RBAC & Finance Fixes", () => {
  it("attaches pool error listener and configures safe pool max", () => {
    expect(dbModule.pool.listenerCount("error")).toBeGreaterThanOrEqual(1);
    const max = (dbModule.pool as any).options?.max;
    expect(max).toBeGreaterThanOrEqual(5);
    expect(max).toBeLessThanOrEqual(30);
    // Emitting an error event on the pool must NOT throw an unhandled error
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() =>
        dbModule.pool.emit("error", new Error("Simulated Neon idle disconnect")),
      ).not.toThrow();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("blocks invalid pilgrimType, adult->child/infant fare spoofing, expired countdowns, unsafe paymentProofUrl, and cancelled checkout replay in agents.ts", async () => {
    // 1. Invalid pilgrimType -> 400
    const badType = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Bad",
        lastName: "Type",
        pilgrimType: "senior",
        paymentMethod: "cash",
      },
    });
    expect(badType.status).toBe(400);

    // 2. Adult DOB spoofing as child or infant -> 400
    for (const spoof of ["child", "infant"]) {
      const res = await api("/agent/register-client", {
        method: "POST",
        user: "clerk-agent",
        body: {
          packageId: pkgId,
          firstName: "Adult",
          lastName: "Spoofer",
          dateOfBirth: "1985-05-15",
          pilgrimType: spoof,
          paymentMethod: "wallet",
          checkoutId: randomUUID(),
        },
      });
      expect(res.status).toBe(400);
      expect(res.json.error).toMatch(/does not match date of birth/i);
    }

    // 3. Child DOB (6 years old) spoofing as infant -> 400
    const childDob = new Date(Date.now() - 6 * 365 * 86400000)
      .toISOString()
      .slice(0, 10);
    const childAsInfant = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Child",
        lastName: "Spoofer",
        dateOfBirth: childDob,
        pilgrimType: "infant",
        paymentMethod: "cash",
      },
    });
    expect(childAsInfant.status).toBe(400);

    // 4. Valid child without DOB still allowed (preserves ota.test.ts contract)
    const childNoDob = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Valid",
        lastName: "Child",
        pilgrimType: "child",
        paymentMethod: "cash",
      },
    });
    expect(childNoDob.status).toBe(201);

    // 5. Unsafe paymentProofUrl schemes rejected
    for (const badProof of [
      "javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
      "https://evil.example/receipt.png",
      "/api/files/receipts/not-owned.pdf",
    ]) {
      const res = await api("/agent/register-client", {
        method: "POST",
        user: "clerk-agent",
        body: {
          packageId: pkgId,
          firstName: "Proof",
          lastName: "Test",
          paymentMethod: "bank_transfer",
          amountPaid: 100000,
          paymentProofUrl: badProof,
        },
      });
      expect(res.status).toBe(400);
    }

    // Valid base64 PNG proof accepted
    const goodProof = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Good",
        lastName: "Proof",
        paymentMethod: "bank_transfer",
        amountPaid: 100000,
        paymentProofUrl: VALID_PNG_DATA_URL,
      },
    });
    expect(goodProof.status).toBe(201);

    // 6. CheckoutKey replay returns 409 if booking was cancelled or archived
    const replayCheckoutId = randomUUID();
    const first = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Replay",
        lastName: "Case",
        paymentMethod: "cash",
        checkoutId: replayCheckoutId,
      },
    });
    expect(first.status).toBe(201);
    await dbModule.db
      .update(dbModule.bookingsTable)
      .set({ status: "cancelled" })
      .where(eq(dbModule.bookingsTable.id, first.json.id));
    const replayed = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Replay",
        lastName: "Case",
        paymentMethod: "cash",
        checkoutId: replayCheckoutId,
      },
    });
    expect(replayed.status).toBe(409);

    // 7. Expired countdown blocks both wallet & non-wallet registration
    await dbModule.db
      .update(dbModule.packagesTable)
      .set({
        countdownEnabled: true,
        countdownExpiry: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(dbModule.packagesTable.id, pkgId));

    const walletExpired = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Late",
        lastName: "Wallet",
        paymentMethod: "wallet",
        checkoutId: randomUUID(),
      },
    });
    expect(walletExpired.status).toBe(400);

    const cashExpired = await api("/agent/register-client", {
      method: "POST",
      user: "clerk-agent",
      body: {
        packageId: pkgId,
        firstName: "Late",
        lastName: "Cash",
        paymentMethod: "cash",
        checkoutId: randomUUID(),
      },
    });
    expect(cashExpired.status).toBe(400);

    // 8. Invalid commission status filter -> 400
    const badFilter = await api("/agents/commissions?status=bogus", {
      user: "clerk-agent",
    });
    expect(badFilter.status).toBe(400);

    // 9. Duplicate POST /agents/apply -> 409 (not 500)
    const [a1, a2] = await Promise.all([
      api("/agents/apply", {
        method: "POST",
        user: "clerk-user",
        body: { businessName: "New Agency", contactPerson: "Pilgrim" },
      }),
      api("/agents/apply", {
        method: "POST",
        user: "clerk-user",
        body: { businessName: "New Agency", contactPerson: "Pilgrim" },
      }),
    ]);
    expect([a1.status, a2.status].sort()).toEqual([201, 409]);
  });

  it("hardens booking archive/restore capacity, open Paystack guard, archived status lock, checkoutKey replay, and zero-price hold", async () => {
    // 1. Zero-price package sets capacityHoldExpiresAt = null
    const freePkgId = randomUUID();
    await dbModule.db.insert(dbModule.packagesTable).values({
      id: freePkgId,
      name: "Comp Umrah",
      type: "umrah",
      category: "standard",
      description: "Free",
      price: "0",
      durationDays: 7,
      departureDate: "2027-07-01",
      returnDate: "2027-07-08",
      capacity: 5,
      maxCapacity: 5,
      currentBookings: 0,
      status: "active",
      isActive: true,
    });
    const freeRes = await api("/bookings", {
      method: "POST",
      user: "clerk-user",
      body: { packageId: freePkgId, fullName: "Free Pilgrim" },
    });
    expect(freeRes.status).toBe(201);
    const freeBooking = await dbModule.db.query.bookingsTable.findFirst({
      where: eq(dbModule.bookingsTable.id, freeRes.json.id),
    });
    expect(freeBooking?.capacityHoldExpiresAt).toBeNull();

    // 2. Normal booking with checkoutKey -> archive blocks on open Paystack checkout, then succeeds once retired
    const checkoutId = randomUUID();
    const created = await api("/bookings", {
      method: "POST",
      user: "clerk-user",
      body: { packageId: pkgId, fullName: "Archive Test", checkoutId },
    });
    expect(created.status).toBe(201);
    const bookingId = created.json.id;
    expect(
      (
        await dbModule.db.query.packagesTable.findFirst({
          where: eq(dbModule.packagesTable.id, pkgId),
        })
      )?.currentBookings,
    ).toBe(1);

    // Insert open Paystack payment & open wallet approval
    const payId = randomUUID();
    await dbModule.db.insert(dbModule.paymentsTable).values({
      id: payId,
      bookingId,
      userId,
      amount: "500000",
      method: "paystack",
      status: "pending",
      reference: "PSK-OPEN-ARCHIVE-1",
      checkoutUrl: "https://checkout.paystack.com/open-archive",
      checkoutExpiresAt: new Date(Date.now() + 600_000),
    });
    const approvalId = randomUUID();
    await dbModule.db.insert(dbModule.walletApprovalsTable).values({
      id: approvalId,
      bookingId,
      staffId: adminId,
      agentId,
      ownerId: agentProfileId,
      snapshot: "snap-1",
      amount: "500000",
      expiresAt: new Date(Date.now() + 3600_000),
    });

    // Archive blocked while Paystack checkout is live
    const blockedArchive = await api(`/bookings/${bookingId}/archive`, {
      method: "PUT",
      user: "clerk-admin",
      body: {},
    });
    expect(blockedArchive.status).toBe(409);

    // Retire the checkout -> archive now succeeds, revokes wallet approval, and decrements currentBookings
    await dbModule.db
      .update(dbModule.paymentsTable)
      .set({ checkoutRetiredAt: new Date() })
      .where(eq(dbModule.paymentsTable.id, payId));

    const archived = await api(`/bookings/${bookingId}/archive`, {
      method: "PUT",
      user: "clerk-admin",
      body: { archiveReason: "Duplicate" },
    });
    expect(archived.status).toBe(200);
    expect(
      (
        await dbModule.db.query.packagesTable.findFirst({
          where: eq(dbModule.packagesTable.id, pkgId),
        })
      )?.currentBookings,
    ).toBe(0);
    const approvalAfter = await dbModule.db.query.walletApprovalsTable.findFirst({
      where: eq(dbModule.walletApprovalsTable.id, approvalId),
    });
    expect(approvalAfter?.revokedAt).not.toBeNull();

    // 3. CheckoutKey replay on archived booking returns 409
    const replayedArchived = await api("/bookings", {
      method: "POST",
      user: "clerk-user",
      body: { packageId: pkgId, fullName: "Archive Test", checkoutId },
    });
    expect(replayedArchived.status).toBe(409);

    // 4. PUT /bookings/:id rejects ALL status transitions on archived booking (including -> cancelled)
    const cancelArchived = await api(`/bookings/${bookingId}`, {
      method: "PUT",
      user: "clerk-admin",
      body: { status: "cancelled" },
    });
    expect(cancelArchived.status).toBe(409);

    // 5. Restore increments currentBookings back to 1
    const restored = await api(`/bookings/${bookingId}/restore`, {
      method: "PUT",
      user: "clerk-admin",
      body: {},
    });
    expect(restored.status).toBe(200);
    expect(
      (
        await dbModule.db.query.packagesTable.findFirst({
          where: eq(dbModule.packagesTable.id, pkgId),
        })
      )?.currentBookings,
    ).toBe(1);
  });

  it("enforces Paystack/wallet/group-seat guards in PUT /admin/bookings/:id and downgrade/dependant/pending-commission guards in upgrade-package", async () => {
    // The family booked before schedules were published. Staff now assign their flight.
    const childDob = new Date(Date.now() - 5 * 365 * 86400000)
      .toISOString()
      .slice(0, 10);
    const created = await api("/bookings", {
      method: "POST",
      user: "clerk-user",
      body: {
        packageId: pkgId,
        fullName: "Family Parent",
        children: [{ firstName: "Little", lastName: "Child", dateOfBirth: childDob }],
      },
    });
    expect(created.status).toBe(201);
    const parentId = created.json.id;

    const flightOneSeat = randomUUID();
    const flightTwoSeats = randomUUID();
    await dbModule.db.insert(dbModule.packageDatesTable).values([
      {
        id: flightOneSeat,
        packageId: pkgId,
        outbound: "2027-08-01",
        returnDate: "2027-08-15",
        capacity: 1,
        status: "open",
      },
      {
        id: flightTwoSeats,
        packageId: pkgId,
        outbound: "2027-09-01",
        returnDate: "2027-09-15",
        capacity: 2,
        status: "open",
      },
    ]);

    // 1. Flight with only 1 seat rejected for 2-person family
    const tooSmall = await api(`/admin/bookings/${parentId}`, {
      method: "PUT",
      user: "clerk-admin",
      body: { packageDateId: flightOneSeat },
    });
    expect(tooSmall.status).toBe(409);

    // 2. Flight with 2 seats succeeds and propagates packageDateId to child dependant
    const fits = await api(`/admin/bookings/${parentId}`, {
      method: "PUT",
      user: "clerk-admin",
      body: { packageDateId: flightTwoSeats },
    });
    expect(fits.status).toBe(200);
    const childRow = await dbModule.db.query.bookingsTable.findFirst({
      where: eq(dbModule.bookingsTable.parentBookingId, parentId),
    });
    expect(childRow?.packageDateId).toBe(flightTwoSeats);

    // 3. Special request price edit blocked with 409 when Paystack checkout is open
    const pskId = randomUUID();
    await dbModule.db.insert(dbModule.paymentsTable).values({
      id: pskId,
      bookingId: parentId,
      userId,
      amount: "1700000",
      method: "paystack",
      status: "pending",
      reference: "PSK-EDIT-LOCK-1",
      checkoutUrl: "https://checkout.paystack.com/edit-lock",
      checkoutExpiresAt: new Date(Date.now() + 600_000),
    });
    const blockedAddon = await api(`/admin/bookings/${parentId}`, {
      method: "PUT",
      user: "clerk-admin",
      body: { specialRequestAddonIds: ["two_person_room"] },
    });
    expect(blockedAddon.status).toBe(409);

    // Retire checkout, add wallet approval -> price edit succeeds and revokes wallet approval
    await dbModule.db
      .update(dbModule.paymentsTable)
      .set({ checkoutRetiredAt: new Date() })
      .where(eq(dbModule.paymentsTable.id, pskId));
    const waId = randomUUID();
    await dbModule.db.insert(dbModule.walletApprovalsTable).values({
      id: waId,
      bookingId: parentId,
      staffId: adminId,
      agentId,
      ownerId: agentProfileId,
      snapshot: "snap-edit",
      amount: "1700000",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const allowedAddon = await api(`/admin/bookings/${parentId}`, {
      method: "PUT",
      user: "clerk-admin",
      body: { specialRequestAddonIds: ["two_person_room"] },
    });
    expect(allowedAddon.status).toBe(200);
    const waAfter = await dbModule.db.query.walletApprovalsTable.findFirst({
      where: eq(dbModule.walletApprovalsTable.id, waId),
    });
    expect(waAfter?.revokedAt).not.toBeNull();

    // 4. Upgrade-package rejects downgrade below amountPaid (409)
    const cheaperPkgId = randomUUID();
    const expensivePkgId = randomUUID();
    await dbModule.db.insert(dbModule.packagesTable).values([
      {
        id: cheaperPkgId,
        name: "Budget Umrah",
        type: "umrah",
        category: "budget",
        description: "Cheaper",
        price: "200000",
        durationDays: 10,
        departureDate: "2027-06-01",
        returnDate: "2027-06-11",
        capacity: 10,
        maxCapacity: 10,
        status: "active",
        isActive: true,
      },
      {
        id: expensivePkgId,
        name: "VIP Umrah",
        type: "umrah",
        category: "premium",
        description: "Expensive",
        price: "900000",
        durationDays: 14,
        departureDate: "2027-06-01",
        returnDate: "2027-06-15",
        capacity: 10,
        maxCapacity: 10,
        status: "active",
        isActive: true,
      },
    ]);

    const { booking: paidParent } = await registrationService.createBooking({
      packageId: pkgId,
      agentId,
      firstName: "Paid",
      lastName: "Parent",
      paymentMethod: "cash",
      amountPaid: 450000,
      markVerified: true,
      registeredByStaffId: superId,
    });
    // Independently paid child booking (totalPrice > 0, confirmed)
    const indieChildId = randomUUID();
    await dbModule.db.insert(dbModule.bookingsTable).values({
      id: indieChildId,
      reference: "RDH-INDIE-CHILD",
      userId,
      packageId: pkgId,
      parentBookingId: paidParent.id,
      pilgrimType: "child",
      status: "confirmed",
      totalPrice: "100000",
      amountPaid: "100000",
      pilgrimCount: 1,
      fullName: "Independent Child",
    });

    // Downgrade below amountPaid -> 409
    const downgrade = await api(`/admin/bookings/${paidParent.id}/upgrade-package`, {
      method: "POST",
      user: "clerk-super",
      body: { newPackageId: cheaperPkgId },
    });
    expect(downgrade.status).toBe(409);

    // 5. Pending-verification commission blocks upgrade with 409
    const commList = await api("/admin/commission-payments/records", {
      user: "clerk-super",
    });
    const rec = commList.json.records.find(
      (r: any) => r.bookingId === paidParent.id,
    );
    expect(rec).toBeTruthy();
    await dbModule.db
      .update(dbModule.commissionRecordsTable)
      .set({
        status: "pending_verification",
        pendingVerificationAmount: "10000.00",
      })
      .where(eq(dbModule.commissionRecordsTable.id, rec.id));

    const blockedByPendingComm = await api(
      `/admin/bookings/${paidParent.id}/upgrade-package`,
      {
        method: "POST",
        user: "clerk-super",
        body: { newPackageId: expensivePkgId },
      },
    );
    expect(blockedByPendingComm.status).toBe(409);

    // Clear pending verification -> upgrade succeeds and preserves independently paid child's 'confirmed' status!
    await dbModule.db
      .update(dbModule.commissionRecordsTable)
      .set({
        status: "unpaid",
        pendingVerificationAmount: "0.00",
      })
      .where(eq(dbModule.commissionRecordsTable.id, rec.id));

    const upgraded = await api(`/admin/bookings/${paidParent.id}/upgrade-package`, {
      method: "POST",
      user: "clerk-super",
      body: { newPackageId: expensivePkgId },
    });
    expect(upgraded.status).toBe(200);
    const updatedIndieChild = await dbModule.db.query.bookingsTable.findFirst({
      where: eq(dbModule.bookingsTable.id, indieChildId),
    });
    expect(updatedIndieChild?.status).toBe("confirmed");
  });

  it("prevents destructive deletion of funded/active agents across /admin/agents, /admin/users, and /admin/staff", async () => {
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_fake");
    try {
      // Agent currently has balance 1,000,000 and 0 bookings -> ALL 3 delete routes must reject with 409
      expect(
        (
          await api(`/admin/agents/${agentId}`, {
            method: "DELETE",
            user: "clerk-super",
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await api(`/admin/users/${agentProfileId}`, {
            method: "DELETE",
            user: "clerk-super",
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await api(`/admin/staff/${agentProfileId}`, {
            method: "DELETE",
            user: "clerk-super",
          })
        ).status,
      ).toBe(409);

      // Zero wallet balance, but add a wallet_transaction -> still 409 across all 3 routes!
      await dbModule.db
        .update(dbModule.agentWalletsTable)
        .set({ balance: "0" })
        .where(eq(dbModule.agentWalletsTable.agentId, agentId));
      await dbModule.db.insert(dbModule.walletTransactionsTable).values({
        id: randomUUID(),
        agentId,
        amount: "1000000",
        type: "topup",
        reference: "TOPUP-HISTORY-1",
      });
      expect(
        (
          await api(`/admin/agents/${agentId}`, {
            method: "DELETE",
            user: "clerk-super",
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await api(`/admin/users/${agentProfileId}`, {
            method: "DELETE",
            user: "clerk-super",
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await api(`/admin/staff/${agentProfileId}`, {
            method: "DELETE",
            user: "clerk-super",
          })
        ).status,
      ).toBe(409);
    } finally {
      vi.unstubAllEnvs();
    }

    // Clean brand-new agent with 0 balance & 0 history -> DELETE /admin/agents/:id succeeds
    const cleanProfileId = randomUUID();
    const cleanAgentId = randomUUID();
    await dbModule.db.insert(dbModule.profilesTable).values({
      id: cleanProfileId,
      clerkUserId: `walkin-${randomUUID()}`,
      email: "clean-agent@test.local",
      fullName: "Clean Agent",
      role: "agent",
    });
    await dbModule.db.insert(dbModule.agentsTable).values({
      id: cleanAgentId,
      userId: cleanProfileId,
      businessName: "Clean Agency",
      status: "active",
    });
    await dbModule.db.insert(dbModule.agentWalletsTable).values({
      id: randomUUID(),
      agentId: cleanAgentId,
      balance: "0",
    });
    const deleted = await api(`/admin/agents/${cleanAgentId}`, {
      method: "DELETE",
      user: "clerk-super",
    });
    expect(deleted.status).toBe(200);
  });

  it("fixes RBAC, route ordering, debug route removal, staff validation, amendment races, last-super-admin lock, and book-pilgrim checks in admin.ts", async () => {
    const regStaffId = randomUUID();
    const idTagStaffId = randomUUID();
    await dbModule.db.insert(dbModule.profilesTable).values([
      {
        id: regStaffId,
        clerkUserId: "clerk-reg-staff",
        email: "reg@test.local",
        fullName: "Reg Staff",
        role: "staff",
      },
      {
        id: idTagStaffId,
        clerkUserId: "clerk-idtag-staff",
        email: "idtag@test.local",
        fullName: "Tag Staff",
        role: "staff",
      },
    ]);
    await dbModule.db.insert(dbModule.staffPermissionsTable).values([
      { id: randomUUID(), userId: regStaffId, permission: "register_pilgrim" },
      { id: randomUUID(), userId: idTagStaffId, permission: "id_tags" },
    ]);

    // 1. register_pilgrim staff can call GET /admin/passports/history without 403
    const histRes = await api("/admin/passports/history?passport=A1234567", {
      user: "clerk-reg-staff",
    });
    expect(histRes.status).toBe(200);

    // 2. id_tags staff cannot call GET /admin/pilgrims/:id (requires "pilgrims" grant)
    const deniedPilgrim = await api(`/admin/pilgrims/${superId}`, {
      user: "clerk-idtag-staff",
    });
    expect(deniedPilgrim.status).toBe(403);
    const allowedPilgrim = await api(`/admin/pilgrims/${userId}`, {
      user: "clerk-admin",
    });
    expect(allowedPilgrim.status).toBe(200);

    // 3. GET /admin/email/debug is removed (404)
    const debugRoute = await api("/admin/email/debug", {
      user: "clerk-super",
    });
    expect(debugRoute.status).toBe(404);

    // 4. POST /admin/staff validates role/permissions/specialties BEFORE calling Clerk
    const originalFetch = globalThis.fetch;
    const clerkSpy = vi.fn();
    vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("api.clerk.com")) {
        clerkSpy();
        return Promise.resolve(Response.json({ id: "clerk_should_not_be_called" }));
      }
      return originalFetch(url, init);
    });
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_fake");
    try {
      const badRole = await api("/admin/staff", {
        method: "POST",
        user: "clerk-super",
        body: {
          fullName: "Bad Staff",
          email: "badstaff@test.local",
          password: "Password123!",
          role: "invalid_role",
        },
      });
      expect(badRole.status).toBe(400);
      const badPerms = await api("/admin/staff", {
        method: "POST",
        user: "clerk-super",
        body: {
          fullName: "Bad Perms",
          email: "badperms@test.local",
          password: "Password123!",
          role: "staff",
          permissions: "not-an-array",
        },
      });
      expect(badPerms.status).toBe(400);
      expect(clerkSpy).toHaveBeenCalledTimes(0);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }

    // 5. PUT /admin/amendments/:id rejects concurrent/repeat resolution with 409
    const { booking } = await registrationService.createBooking({
      packageId: pkgId,
      firstName: "Amend",
      lastName: "Pilgrim",
      paymentMethod: "cash",
      registeredByStaffId: superId,
    });
    const amendId = randomUUID();
    await dbModule.db.insert(dbModule.bookingAmendmentRequestsTable).values({
      id: amendId,
      bookingId: booking.id,
      userId: booking.userId,
      requestedChanges: { departureCity: "Abuja" },
      status: "pending",
    });
    const [am1, am2] = await Promise.all([
      api(`/admin/amendments/${amendId}`, {
        method: "PUT",
        user: "clerk-admin",
        body: { status: "approved" },
      }),
      api(`/admin/amendments/${amendId}`, {
        method: "PUT",
        user: "clerk-admin",
        body: { status: "rejected" },
      }),
    ]);
    expect([am1.status, am2.status].sort()).toEqual([200, 409]);

    // 6. Concurrent demotion of the last two super_admins never leaves 0 super_admins
    const super2Id = randomUUID();
    await dbModule.db.insert(dbModule.profilesTable).values({
      id: super2Id,
      clerkUserId: "clerk-super-2",
      email: "super2@test.local",
      fullName: "Super Admin 2",
      role: "super_admin",
    });
    const [d1, d2] = await Promise.all([
      api(`/admin/users/${superId}/role`, {
        method: "PUT",
        user: "clerk-super-2",
        body: { role: "admin" },
      }),
      api(`/admin/users/${super2Id}/role`, {
        method: "PUT",
        user: "clerk-super",
        body: { role: "admin" },
      }),
    ]);
    expect([d1.status, d2.status].sort()).toEqual([200, 400]);

    // 7. Demoting an agent revokes open wallet_approvals; promoting via /admin/staff/:id/role creates agents + agent_wallets
    const waId = randomUUID();
    await dbModule.db.insert(dbModule.walletApprovalsTable).values({
      id: waId,
      bookingId: booking.id,
      staffId: adminId,
      agentId,
      ownerId: agentProfileId,
      snapshot: "snap-demote",
      amount: "500000",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const demotedAgent = await api(`/admin/staff/${agentProfileId}/role`, {
      method: "PUT",
      user: "clerk-admin",
      body: { role: "user" },
    });
    expect(demotedAgent.status).toBe(200);
    expect(
      (
        await dbModule.db.query.walletApprovalsTable.findFirst({
          where: eq(dbModule.walletApprovalsTable.id, waId),
        })
      )?.revokedAt,
    ).not.toBeNull();

    const promotedAgent = await api(`/admin/staff/${userId}/role`, {
      method: "PUT",
      user: "clerk-admin",
      body: { role: "agent", businessName: "Promoted Travels" },
    });
    expect(promotedAgent.status).toBe(200);
    const newAgent = await dbModule.db.query.agentsTable.findFirst({
      where: eq(dbModule.agentsTable.userId, userId),
    });
    expect(newAgent).toBeTruthy();
    const newWallet = await dbModule.db.query.agentWalletsTable.findFirst({
      where: eq(dbModule.agentWalletsTable.agentId, newAgent!.id),
    });
    expect(newWallet).toBeTruthy();

    // 8. POST /admin/book-pilgrim validates paymentProofUrl and optional userId
    const badProofBook = await api("/admin/book-pilgrim", {
      method: "POST",
      user: "clerk-admin",
      body: {
        packageId: pkgId,
        firstName: "Bad",
        lastName: "Proof",
        paymentMethod: "cash",
        amountPaid: 100000,
        paymentProofUrl: "javascript:alert(1)",
      },
    });
    expect(badProofBook.status).toBe(400);

    const badUserIdBook = await api("/admin/book-pilgrim", {
      method: "POST",
      user: "clerk-admin",
      body: {
        packageId: pkgId,
        firstName: "Missing",
        lastName: "User",
        userId: "non-existent-profile-id",
        paymentMethod: "cash",
      },
    });
    expect(badUserIdBook.status).toBe(400);
  });

  it("fixes packages/stats capacity=0, pending agent commission statement, backup ota_wallet_funding redaction, r2/upload travel docs, support/documents validation, and RegistrationService countdown", async () => {
    // 1. packages/stats: capacity = 0 is unlimited, not sold out
    const unlimitedPkgId = randomUUID();
    await dbModule.db.insert(dbModule.packagesTable).values({
      id: unlimitedPkgId,
      name: "Unlimited Umrah",
      type: "umrah",
      category: "standard",
      description: "Unlimited",
      price: "400000",
      durationDays: 10,
      departureDate: "2027-07-01",
      returnDate: "2027-07-11",
      capacity: 0,
      maxCapacity: 0,
      currentBookings: 0,
      status: "active",
      isActive: true,
    });
    const stats = await api("/packages/stats");
    expect(stats.status).toBe(200);
    expect(stats.json.soldOutPackages).toBe(0);
    expect(stats.json.availablePackages).toBe(2);

    // 2. Pending agent blocked from GET /agent/commission-statement
    const pendingAgentProfileId = randomUUID();
    await dbModule.db.insert(dbModule.profilesTable).values({
      id: pendingAgentProfileId,
      clerkUserId: "clerk-pending-agent",
      email: "pending-agent@test.local",
      fullName: "Pending Agent",
      role: "agent",
    });
    await dbModule.db.insert(dbModule.agentsTable).values({
      id: randomUUID(),
      userId: pendingAgentProfileId,
      businessName: "Pending Agency",
      status: "pending",
    });
    const pendingStmt = await api("/agent/commission-statement", {
      user: "clerk-pending-agent",
    });
    expect(pendingStmt.status).toBe(403);

    // 3. Backup export redacts ota_wallet_funding from site_settings
    await dbModule.db.insert(dbModule.siteSettingsTable).values([
      {
        id: randomUUID(),
        key: "ota_wallet_funding",
        value: { accountNumber: "9999999999", secret: "sensitive" },
      },
      {
        id: randomUUID(),
        key: "public_banner_text",
        value: "Welcome",
      },
    ]);
    const backupRes = await api("/admin/backup/export", {
      method: "POST",
      user: "clerk-super",
      body: { tables: ["site_settings"] },
    });
    expect(backupRes.status).toBe(200);
    const exportedKeys = (backupRes.json.data.site_settings as any[]).map(
      (r) => r.key,
    );
    expect(exportedKeys).toContain("public_banner_text");
    expect(exportedKeys).not.toContain("ota_wallet_funding");

    // 4. upload.ts grants 'bookings' staff read access to ticket documents (not visa documents)
    const bookingsStaffId = randomUUID();
    await dbModule.db.insert(dbModule.profilesTable).values({
      id: bookingsStaffId,
      clerkUserId: "clerk-bookings-staff",
      email: "bookings-staff@test.local",
      fullName: "Bookings Staff",
      role: "staff",
    });
    await dbModule.db.insert(dbModule.staffPermissionsTable).values({
      id: randomUUID(),
      userId: bookingsStaffId,
      permission: "bookings",
    });
    r2Objects.set("documents/ticket-abc123.pdf", {
      body: Buffer.from("%PDF-ticket"),
      contentType: "application/pdf",
      ownerId: superId,
    });
    r2Objects.set("documents/visa-abc123.pdf", {
      body: Buffer.from("%PDF-visa"),
      contentType: "application/pdf",
      ownerId: superId,
    });
    const ticketRead = await api("/files/documents/ticket-abc123.pdf", {
      user: "clerk-bookings-staff",
    });
    expect(ticketRead.status).toBe(200);
    const visaRead = await api("/files/documents/visa-abc123.pdf", {
      user: "clerk-bookings-staff",
    });
    expect(visaRead.status).toBe(404);

    // 5. r2.ts signTravelFile accepts uploaded documents/*.webp and rejects traversal/other prefixes
    const r2Mod = await import("../src/lib/r2");
    await expect(
      r2Mod.signTravelFile("documents/../passports/secret.pdf"),
    ).rejects.toThrow(/unavailable/i);
    await expect(
      r2Mod.signTravelFile("passports/secret.pdf"),
    ).rejects.toThrow(/unavailable/i);
    await expect(
      r2Mod.signTravelFile("documents/test.html"),
    ).rejects.toThrow(/unavailable/i);

    // 6. support.ts & documents.ts safe pagination & enum validation
    const supportNan = await api("/support/tickets?limit=abc&offset=xyz", {
      user: "clerk-user",
    });
    expect(supportNan.status).toBe(200);
    const supportBadStatus = await api("/support/tickets?status=nonexistent", {
      user: "clerk-user",
    });
    expect(supportBadStatus.status).toBe(400);
    const supportBadCreate = await api("/support/tickets", {
      method: "POST",
      user: "clerk-user",
      body: { subject: "   ", priority: "medium" },
    });
    expect(supportBadCreate.status).toBe(400);
    const supportBadPriority = await api("/support/tickets", {
      method: "POST",
      user: "clerk-user",
      body: { subject: "Help me", priority: "critical_invalid" },
    });
    expect(supportBadPriority.status).toBe(400);
    const supportGood = await api("/support/tickets", {
      method: "POST",
      user: "clerk-user",
      body: { subject: "Flight question", priority: "high", message: "When do we fly?" },
    });
    expect(supportGood.status).toBe(201);
    const supportEmptyMsg = await api(
      `/support/tickets/${supportGood.json.id}/messages`,
      {
        method: "POST",
        user: "clerk-user",
        body: { message: "   " },
      },
    );
    expect(supportEmptyMsg.status).toBe(400);

    const docsBadType = await api("/documents?type=not_a_real_enum", {
      user: "clerk-user",
    });
    expect(docsBadType.status).toBe(400);
    const docsNan = await api("/documents?limit=abc&offset=-5", {
      user: "clerk-user",
    });
    expect(docsNan.status).toBe(200);

    // 7. RegistrationService enforces countdown expiry for non-direct sources
    await dbModule.db
      .update(dbModule.packagesTable)
      .set({
        countdownEnabled: true,
        countdownExpiry: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(dbModule.packagesTable.id, pkgId));

    await expect(
      registrationService.createBooking({
        packageId: pkgId,
        firstName: "Expired",
        lastName: "Channel",
        paymentMethod: "paystack",
        source: "whatsapp_ai",
      }),
    ).rejects.toThrow(/closed/i);
  });
});
