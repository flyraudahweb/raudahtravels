import { trackTestPool } from "./helpers/test-pool";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import express from "express";
import sharp from "sharp";
import EmbeddedPostgres from "embedded-postgres";

vi.mock("@clerk/express", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/express")>()),
  getAuth: (req: any) => ({ userId: req.headers["x-test-user"] }),
}));

vi.mock("../src/utils/email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/email")>();
  return {
    ...actual,
    sendEmail: vi.fn().mockResolvedValue(true),
    sendPaymentReceipt: vi.fn().mockResolvedValue(true),
  };
});

vi.mock("../src/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

let pg: EmbeddedPostgres;
let directory: string;
let dbModule: typeof import("@workspace/db");
let closeTestPool: (() => Promise<void>) | undefined;
let app: ReturnType<typeof express>;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let baseUrl: string;
let adminProfileId: string;
let packageId: string;

const realFetch = globalThis.fetch;

async function api(
  route: string,
  method = "GET",
  body?: unknown,
  clerkUserId = "clerk-admin",
) {
  return realFetch(`${baseUrl}${route}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-test-user": clerkUserId,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const p = (socket.address() as any).port;
      socket.close(() => resolve(p));
    });
  });
  directory = await mkdtemp(path.join(tmpdir(), "raudah-paystack-hardening-"));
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
  await pg.start();
  await pg.createDatabase("paystack_hardening");
  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/paystack_hardening`;
  process.env.SETTINGS_ENCRYPTION_KEY = "45".repeat(32);
  process.env.PAYSTACK_SECRET_KEY = "sk_test_env_fallback_secret";
  process.env.PAYSTACK_PUBLIC_KEY = "pk_test_env_fallback_public";
  process.env.APP_URL = "https://flyraudah.example.test";
  process.env.AI_REGISTRATION_ENABLED = "true";
  process.env.TELEGRAM_BOT_TOKEN = "tg_test_token";
  process.env.WHATSAPP_ACCESS_TOKEN = "wa_test_token";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";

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
    await readFile(path.join(root, "lib/db/drizzle/0018_booking_consistency.sql"), "utf8"),
  );
  await dbModule.pool.query(
    await readFile(path.join(root, "lib/db/drizzle/0019_checkout_recovery.sql"), "utf8"),
  );
  await dbModule.pool.query(
    await readFile(path.join(root, "lib/db/drizzle/0020_paystack_settlement_guards.sql"), "utf8"),
  );
  await dbModule.pool.query("DROP TABLE wallet_approvals");
  await dbModule.pool.query(
    await readFile(path.join(root, "lib/db/drizzle/0030_wallet_approvals.sql"), "utf8"),
  );
  await dbModule.pool.query(
    await readFile(path.join(root, "lib/db/drizzle/0035_package_notices.sql"), "utf8"),
  );

  app = express();
  app.use(
    express.json({
      verify: (req, _res, buffer) => {
        (req as any).rawBody = buffer;
      },
    }),
  );
  app.use((req, _res, next) => {
    (req as any).log = { error: vi.fn() };
    next();
  });
  app.use("/api", (await import("../src/routes/payments")).default);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/api`;
}, 120000);

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeTestPool?.();
  if (pg) await pg.stop();
  if (
    directory &&
    path.dirname(directory) === tmpdir() &&
    path.basename(directory).startsWith("raudah-paystack-hardening-")
  ) {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  const { clearPaystackSessionTimeoutCache } = await import(
    "../src/services/payments/packagePaystack"
  );
  clearPaystackSessionTimeoutCache();

  const tables = await dbModule.pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  await dbModule.pool.query(
    `TRUNCATE ${tables.rows.map((r) => `"${r.tablename}"`).join(",")} CASCADE`,
  );

  adminProfileId = randomUUID();
  packageId = randomUUID();
  await dbModule.pool.query(
    `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status)
     VALUES ($1, 'clerk-admin', 'admin@example.org', 'Admin User', 'admin', 'active')`,
    [adminProfileId],
  );
  await dbModule.pool.query(
    `INSERT INTO packages(id, name, type, description, price, duration_days, departure_date, return_date, capacity, max_capacity, status, is_active)
     VALUES ($1, 'Umrah Classic', 'umrah', 'Standard Umrah', 500000, 10, '2027-06-01', '2027-06-11', 20, 20, 'active', true)`,
    [packageId],
  );
});

describe("1. packagePaystack: key fallback, timeout cache, lock-free pre-probe", () => {
  it("falls back to env PAYSTACK keys when DB site_settings stores empty or whitespace strings", async () => {
    const { getPackagePaystackKeys } = await import("../src/services/payments/packagePaystack");
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_secret_key', '""'::jsonb),
        ($2, 'paystack_public_key', '"   "'::jsonb),
        ($3, 'paystack_enabled', 'true'::jsonb)`,
      [randomUUID(), randomUUID(), randomUUID()],
    );

    const keys = await getPackagePaystackKeys();
    expect(keys.secretKey).toBe("sk_test_env_fallback_secret");
    expect(keys.publicKey).toBe("pk_test_env_fallback_public");
    expect(keys.enabled).toBe(true);
  });

  it("caches getPaystackSessionTimeout per secret key fingerprint for 60s without caching 0", async () => {
    const { getCachedPaystackSessionTimeout } = await import(
      "../src/services/payments/packagePaystack"
    );
    let timeoutCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = String(input);
        if (url.includes("/integration/payment_session_timeout")) {
          timeoutCalls++;
          const auth = String(init?.headers?.Authorization || "");
          if (auth.includes("sk_test_zero")) {
            return Response.json({ status: true, data: { payment_session_timeout: 0 } });
          }
          return Response.json({
            status: true,
            data: { payment_session_timeout: auth.includes("key_b") ? 1800 : 900 },
          });
        }
        return realFetch(input, init);
      }),
    );

    expect(await getCachedPaystackSessionTimeout("sk_test_key_a")).toBe(900);
    expect(await getCachedPaystackSessionTimeout("sk_test_key_a")).toBe(900);
    expect(timeoutCalls).toBe(1);

    expect(await getCachedPaystackSessionTimeout("sk_test_key_b")).toBe(1800);
    expect(timeoutCalls).toBe(2);

    // 0 must not be cached so config fixes take effect immediately
    expect(await getCachedPaystackSessionTimeout("sk_test_zero")).toBe(0);
    expect(await getCachedPaystackSessionTimeout("sk_test_zero")).toBe(0);
    expect(timeoutCalls).toBe(4);
  });

  it("probeExpiredPackageCheckouts verifies outside TX so retireExpiredPackageCheckouts performs 0 Paystack HTTP calls inside TX", async () => {
    const { probeExpiredPackageCheckouts, retireExpiredPackageCheckouts, paystackKeyFingerprint } =
      await import("../src/services/payments/packagePaystack");

    const bookingId = randomUUID();
    const paymentId = randomUUID();
    const payRef = `RDH-${randomUUID()}`;
    const secret = "sk_test_env_fallback_secret";
    const pastExpiry = new Date(Date.now() - 120_000);

    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name)
       VALUES ($1, 'RDH-PROBE01', $2, $3, 'pending', 500000, 0, 'Probe Pilgrim')`,
      [bookingId, adminProfileId, packageId],
    );
    const initializedAt = new Date(Date.now() - 48 * 3600_000);
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, checkout_url, checkout_initialized_at, checkout_expires_at, checkout_mode, checkout_key_fingerprint, created_at)
       VALUES ($1, $2, $3, 500000, 'paystack', 'pending', $4, 'https://checkout.paystack.com/old', $5, $6, 'test', $7, now() - interval '2 days')`,
      [
        paymentId,
        bookingId,
        adminProfileId,
        payRef,
        initializedAt,
        pastExpiry,
        paystackKeyFingerprint(secret),
      ],
    );

    let fetchCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        fetchCalls++;
        if (url.includes("/integration/payment_session_timeout")) {
          return Response.json({ status: true, data: { payment_session_timeout: 300 } });
        }
        if (url.includes(`/transaction/verify/${encodeURIComponent(payRef)}`)) {
          return Response.json({
            status: true,
            data: {
              id: 55501,
              reference: payRef,
              status: "abandoned",
              amount: 50000000,
              currency: "NGN",
              domain: "test",
              created_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
              metadata: {
                type: "package_booking",
                bookingId,
                userId: adminProfileId,
                packagePaymentId: paymentId,
              },
            },
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    // Phase 1: outside TX
    const preProbed = await probeExpiredPackageCheckouts([bookingId], secret);
    expect(preProbed.get(paymentId)?.canRetire).toBe(true);
    const callsBeforeTx = fetchCalls;
    expect(callsBeforeTx).toBeGreaterThan(0);

    // Phase 2: inside TX — ZERO Paystack HTTP calls allowed
    const retired = await dbModule.db.transaction(async (tx) => {
      return retireExpiredPackageCheckouts(tx, [bookingId], secret, preProbed);
    });
    expect(retired).toBe(true);
    expect(fetchCalls).toBe(callsBeforeTx);

    const [row] = (
      await dbModule.pool.query("SELECT checkout_retired_at FROM payments WHERE id = $1", [paymentId])
    ).rows;
    expect(row.checkout_retired_at).not.toBeNull();
  });
});

describe("2. channelPaystack: 60s reuse dead-zone fix & pre-TX probing", () => {
  it("reuses an active link expiring in 30 seconds instead of throwing a 409 dead-zone error", async () => {
    const { createChannelPaystackPaymentLink } = await import(
      "../src/services/payments/channelPaystack"
    );
    const { paystackKeyFingerprint } = await import("../src/services/payments/packagePaystack");

    const bookingId = randomUUID();
    const payRef = `RDH-${randomUUID()}`;
    const secret = "sk_test_env_fallback_secret";
    const expiresSoon = new Date(Date.now() + 30_000); // Inside old 60s dead-zone!

    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, email)
       VALUES ($1, 'RDH-REUSE30', $2, $3, 'pending', 500000, 0, 'Reuse Pilgrim', 'reuse@example.org')`,
      [bookingId, adminProfileId, packageId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, checkout_url, checkout_initialized_at, checkout_expires_at, checkout_mode, checkout_key_fingerprint)
       VALUES ($1, $2, $3, 500000, 'paystack', 'pending', $4, 'https://checkout.paystack.com/reuse30', now(), $5, 'test', $6)`,
      [
        randomUUID(),
        bookingId,
        adminProfileId,
        payRef,
        expiresSoon,
        paystackKeyFingerprint(secret),
      ],
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes("/integration/payment_session_timeout")) {
          return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
        }
        throw new Error(`Should not initialize or verify while reusing: ${url}`);
      }),
    );

    const link = await createChannelPaystackPaymentLink({
      id: bookingId,
      reference: "RDH-REUSE30",
      userId: adminProfileId,
      email: "reuse@example.org",
      fullName: "Reuse Pilgrim",
      totalPrice: "500000",
      amountPaid: "0",
      status: "pending",
      isArchived: false,
    });

    expect(link.reused).toBe(true);
    expect(link.checkoutUrl).toBe("https://checkout.paystack.com/reuse30");
    expect(link.reference).toBe(payRef);
  });
});

describe("3. walletApprovals: canonical lock ordering (no AB-BA deadlock vs changeAgentStatus)", () => {
  it("runs concurrent changeAgentStatus and approve/revoke/declineWalletBooking without 40P01 deadlock", async () => {
    const { changeAgentStatus } = await import("../src/services/agentStatus");
    const {
      approvalSnapshot,
      approveWalletBooking,
      revokeWalletBooking,
      declineWalletBooking,
    } = await import("../src/services/payments/walletApprovals");

    const agentUserId = randomUUID();
    const agentId = randomUUID();
    const staffUserId = randomUUID();
    const bookingId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status) VALUES
        ($1, 'clerk-agent-lock', 'agent@example.org', 'Agent Lock', 'agent', 'active'),
        ($2, 'clerk-staff-lock', 'staff@example.org', 'Staff Lock', 'staff', 'active')`,
      [agentUserId, staffUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO agents(id, user_id, business_name, status, commission_rate, commission_type)
       VALUES ($1, $2, 'Lock Travels', 'active', 5, 'percentage')`,
      [agentId, agentUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 1000000)`,
      [randomUUID(), agentId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, agent_id, registered_by_staff_id, status, total_price, amount_paid, full_name, custom_data)
       VALUES ($1, 'RDH-LOCK01', $2, $3, $4, $5, 'pending', 500000, 0, 'Lock Pilgrim', '{"walletRequested":true}'::json)`,
      [bookingId, adminProfileId, packageId, agentId, staffUserId],
    );

    const [booking] = (
      await dbModule.db.select().from(dbModule.bookingsTable)
    ).filter((b) => b.id === bookingId);
    const snap = approvalSnapshot(booking);

    // Run repeated concurrent approve + changeAgentStatus cycles — must never hit 40P01
    for (let i = 0; i < 5; i++) {
      const [statusRes, approveRes] = await Promise.all([
        changeAgentStatus(agentId, "active", 5 + (i % 3)),
        approveWalletBooking({
          bookingId,
          actorProfileId: agentUserId,
          snapshot: snap,
          minutes: 60,
        }),
      ]);
      expect("agent" in statusRes && statusRes.agent.status).toBe("active");
      expect(approveRes.id).toBeTruthy();

      const [statusRes2, revokeRes] = await Promise.all([
        changeAgentStatus(agentId, "active", 5),
        revokeWalletBooking({
          bookingId,
          actorProfileId: agentUserId,
          revokeId: approveRes.id,
        }),
      ]);
      expect("agent" in statusRes2).toBe(true);
      expect(revokeRes.revoked).toBe(true);
    }

    const [statusRes3, declineRes] = await Promise.all([
      changeAgentStatus(agentId, "active", 6),
      declineWalletBooking({ bookingId, actorProfileId: agentUserId, reason: "Testing" }),
    ]);
    expect("agent" in statusRes3).toBe(true);
    expect(declineRes.declined).toBe(true);
  });
});

describe("4. channelNotifications + bookingDelivery + bookingSlipData", () => {
  it("enqueues reconciliation warning for overpaid/cancelled/archived bookings, allows delivery via authorizedDelivery, blocks official slips, and enforces test-mode gate in prod", async () => {
    const { enqueueChannelPaymentReceipt } = await import(
      "../src/services/payments/channelNotifications"
    );
    const { authorizedDelivery } = await import("../src/services/channels/bookingDelivery");
    const { bookingSlipPdf, checkSlip } = await import(
      "../src/services/payments/bookingSlipData"
    );

    const walkinId = randomUUID();
    const sessionId = randomUUID();
    const bookingId = randomUUID();
    const paymentId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status)
       VALUES ($1, $2, 'walkin@raudah.internal', 'Overpaid Pilgrim', 'user', 'active')`,
      [walkinId, `walkin-${walkinId}`],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'whatsapp', '2348099900001', 'approved', now() + interval '1 day')`,
      [sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, ai_session_id)
       VALUES ($1, 'RDH-OVER01', $2, $3, 'confirmed', 500000, 600000, 'Overpaid Pilgrim', $4)`,
      [bookingId, walkinId, packageId, sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, checkout_mode, verified_at)
       VALUES ($1, $2, $3, 600000, 'paystack', 'verified', 'RDH-OVER-PAY', 'live', now())`,
      [paymentId, bookingId, walkinId],
    );

    // Overpaid booking: official slip & QR check MUST reject
    expect(await checkSlip(paymentId)).toBeUndefined();
    expect(await bookingSlipPdf(paymentId, { channel: "whatsapp" })).toBeNull();

    // Enqueue chat receipt -> must be a reconciliation warning (NOT "Confirmed & Paid in Full", no slip/template)
    const { enqueued } = await enqueueChannelPaymentReceipt({
      booking: {
        id: bookingId,
        reference: "RDH-OVER01",
        fullName: "Overpaid Pilgrim",
        packageId,
        totalPrice: "500000",
        amountPaid: "600000",
        status: "confirmed",
        isArchived: false,
        aiSessionId: sessionId,
      },
      payment: {
        id: paymentId,
        amount: "600000",
        method: "paystack",
        reference: "RDH-OVER-PAY",
        checkoutMode: "live",
      },
    });
    expect(enqueued).toBe(1);

    const [job] = (
      await dbModule.pool.query(
        "SELECT payload FROM ai_registration_jobs WHERE dedupe_key = $1",
        [`payment_receipt:${paymentId}:whatsapp:2348099900001`],
      )
    ).rows;
    expect(job.payload.text).not.toContain("Confirmed & Paid in Full");
    expect(job.payload.text).toContain("overpaid");
    expect(job.payload.paystackReceiptId).toBeUndefined();
    expect(job.payload.packageNotice).toBeUndefined();
    expect(job.payload.delivery.reconciliation).toBe(true);

    // authorizedDelivery MUST allow reconciliation warning on overpaid, cancelled, and archived bookings
    expect(
      await authorizedDelivery(dbModule.db, "whatsapp", "2348099900001", sessionId, job.payload),
    ).toBe(true);

    // Tampering paystackReceiptId onto a reconciliation payload must be rejected
    expect(
      await authorizedDelivery(dbModule.db, "whatsapp", "2348099900001", sessionId, {
        ...job.payload,
        paystackReceiptId: paymentId,
      }),
    ).toBe(false);

    // Cancelled + archived booking still delivers reconciliation warning
    await dbModule.pool.query(
      "UPDATE bookings SET status = 'cancelled', is_archived = true WHERE id = $1",
      [bookingId],
    );
    expect(
      await authorizedDelivery(dbModule.db, "whatsapp", "2348099900001", sessionId, job.payload),
    ).toBe(true);

    // Test-mode suppression when production/live mode is active
    vi.stubEnv("PACKAGE_PAYSTACK_MODE", "live");
    await dbModule.pool.query(
      "UPDATE bookings SET status = 'confirmed', is_archived = false, amount_paid = 500000 WHERE id = $1",
      [bookingId],
    );
    await dbModule.pool.query(
      "UPDATE payments SET amount = 500000, checkout_mode = 'test' WHERE id = $1",
      [paymentId],
    );
    expect(await checkSlip(paymentId)).toBeUndefined();
    expect(await bookingSlipPdf(paymentId, { channel: "whatsapp" })).toBeNull();
    const skipped = await enqueueChannelPaymentReceipt({
      booking: {
        id: bookingId,
        reference: "RDH-OVER01",
        fullName: "Overpaid Pilgrim",
        packageId,
        totalPrice: "500000",
        amountPaid: "500000",
        status: "confirmed",
        isArchived: false,
        aiSessionId: sessionId,
      },
      payment: {
        id: paymentId,
        amount: "500000",
        method: "paystack",
        reference: "RDH-OVER-PAY",
        checkoutMode: "test",
      },
    });
    expect(skipped.enqueued).toBe(0);
  });

  it("allows receipt #1 delivery when a 2nd payment increases amountPaid (<= totalPrice) and allows newly-linked pilgrim delivery on walkin- booking", async () => {
    const { enqueueOutboundJob } = await import("../src/services/payments/channelNotifications");
    const { authorizedDelivery } = await import("../src/services/channels/bookingDelivery");

    const walkinId = randomUUID();
    const linkedUserId = randomUUID();
    const sessionId = randomUUID();
    const bookingId = randomUUID();
    const pay1Id = randomUUID();
    const pay2Id = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status) VALUES
        ($1, $2, 'walkin2@raudah.internal', 'Linked Walkin', 'user', 'active'),
        ($3, 'clerk-linked-pilgrim', 'pilgrim@example.org', 'Linked Pilgrim', 'user', 'active')`,
      [walkinId, `walkin-${walkinId}`, linkedUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'telegram', 'tg_walkin_99', 'approved', now() + interval '1 day')`,
      [sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, role, profile_id)
       VALUES ($1, 'telegram', 'tg_walkin_99', 'user', $2)`,
      [randomUUID(), linkedUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, ai_session_id)
       VALUES ($1, 'RDH-MULTI01', $2, $3, 'pending', 500000, 200000, 'Linked Walkin', $4)`,
      [bookingId, walkinId, packageId, sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference)
       VALUES ($1, $2, $3, 200000, 'bank_transfer', 'verified', 'PAY-1')`,
      [pay1Id, bookingId, walkinId],
    );

    await enqueueOutboundJob(
      "telegram",
      "tg_walkin_99",
      {
        text: "Receipt 1",
        delivery: {
          kind: "receipt",
          bookingId,
          paymentId: pay1Id,
          paid: "200000",
          amount: "200000",
          role: "pilgrim",
        },
      },
      `payment_receipt:${pay1Id}:telegram:tg_walkin_99`,
      sessionId,
      dbModule.db,
    );

    // 2nd verified payment arrives before receipt #1 dispatches -> amountPaid rises to 500000 (<= totalPrice)
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference)
       VALUES ($1, $2, $3, 300000, 'bank_transfer', 'verified', 'PAY-2')`,
      [pay2Id, bookingId, walkinId],
    );
    await dbModule.pool.query(
      "UPDATE bookings SET amount_paid = 500000, status = 'confirmed' WHERE id = $1",
      [bookingId],
    );

    const [job] = (
      await dbModule.pool.query(
        "SELECT payload FROM ai_registration_jobs WHERE dedupe_key = $1",
        [`payment_receipt:${pay1Id}:telegram:tg_walkin_99`],
      )
    ).rows;

    expect(
      await authorizedDelivery(dbModule.db, "telegram", "tg_walkin_99", sessionId, job.payload),
    ).toBe(true);

    // If booking becomes overpaid (600k > 500k), non-reconciliation receipt MUST be rejected
    await dbModule.pool.query("UPDATE bookings SET amount_paid = 600000 WHERE id = $1", [bookingId]);
    expect(
      await authorizedDelivery(dbModule.db, "telegram", "tg_walkin_99", sessionId, job.payload),
    ).toBe(false);
  });
});

describe("5. bookingReceiptEmail: benign updatedAt change during PDF render does not skip email", () => {
  it("still delivers receipt email when bookings.updated_at changes while bookingSlipPdf renders", async () => {
    const emailMod = await import("../src/utils/email");
    const slipMod = await import("../src/services/payments/bookingSlipData");
    const { deliverBookingReceipt } = await import("../src/services/payments/bookingReceiptEmail");

    const bookingId = randomUUID();
    const paymentId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, email)
       VALUES ($1, 'RDH-EMAIL01', $2, $3, 'confirmed', 500000, 500000, 'Email Pilgrim', 'pilgrim@example.org')`,
      [bookingId, adminProfileId, packageId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, verified_at)
       VALUES ($1, $2, $3, 500000, 'bank_transfer', 'verified', 'REF-EMAIL01', now())`,
      [paymentId, bookingId, adminProfileId],
    );

    const slipSpy = vi.spyOn(slipMod, "bookingSlipPdf").mockImplementation(async () => {
      // Simulate benign metadata update bumping bookings.updated_at mid-render
      await dbModule.pool.query(
        "UPDATE bookings SET updated_at = updated_at + interval '10 seconds' WHERE id = $1",
        [bookingId],
      );
      return Buffer.from("%PDF-1.4 mock");
    });
    try {
      const result = await deliverBookingReceipt(paymentId, bookingId, 500000, "REF-EMAIL01");
      expect(result).toBe(true);
      expect(emailMod.sendPaymentReceipt).toHaveBeenCalledTimes(1);
    } finally {
      slipSpy.mockRestore();
    }
  });
});

describe("6. packageHolds + packageSummary: ₦0 booking guard & pre-TX Paystack probing", () => {
  it("never reminds or auto-cancels ₦0 bookings while still expiring unpaid >₦0 holds", async () => {
    const { sendUnpaidBookingReminders, expirePackageHolds } = await import(
      "../src/services/payments/packageHolds"
    );

    const zeroBookingId = randomUUID();
    const unpaidBookingId = randomUUID();

    // ₦0 booking with hold expiring in 2 hours (reminder window) and another with expired hold
    const zeroExpiredId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, email, created_at, capacity_hold_expires_at) VALUES
        ($1, 'RDH-ZERO01', $4, $5, 'pending', 0, 0, 'Free Infant 1', 'infant1@example.org', now() - interval '22 hours', now() + interval '2 hours'),
        ($2, 'RDH-ZERO02', $4, $5, 'pending', 0, 0, 'Free Infant 2', 'infant2@example.org', now() - interval '26 hours', now() - interval '2 hours'),
        ($3, 'RDH-DUE01',  $4, $5, 'pending', 500000, 0, 'Unpaid Adult', 'adult@example.org', now() - interval '26 hours', now() - interval '2 hours')`,
      [zeroBookingId, zeroExpiredId, unpaidBookingId, adminProfileId, packageId],
    );

    const rem = await sendUnpaidBookingReminders();
    expect(rem.reminded).toBe(0);

    await expirePackageHolds();

    const rows = (
      await dbModule.pool.query(
        "SELECT id, status FROM bookings WHERE id IN ($1, $2, $3)",
        [zeroBookingId, zeroExpiredId, unpaidBookingId],
      )
    ).rows;
    const byId = new Map(rows.map((r) => [r.id, r.status]));
    expect(byId.get(zeroBookingId)).toBe("pending");
    expect(byId.get(zeroExpiredId)).toBe("pending");
    expect(byId.get(unpaidBookingId)).toBe("cancelled");
  });
});

describe("7. channelChecks: retired checkout filtering & newly-linked walkin- verify", () => {
  it("resolves /verify <BookingRef> ignoring retired expired checkouts and allows newly-linked walkin- pilgrims", async () => {
    const { checkPayment } = await import("../src/services/payments/channelChecks");

    const walkinId = randomUUID();
    const linkedUserId = randomUUID();
    const sessionId = randomUUID();
    const bookingId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status) VALUES
        ($1, $2, 'walkin-chk@raudah.internal', 'Verify Pilgrim', 'user', 'active'),
        ($3, 'clerk-verify-linked', 'verify@example.org', 'Verify Pilgrim', 'user', 'active')`,
      [walkinId, `walkin-${walkinId}`, linkedUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'telegram', 'tg_verify_1', 'approved', now() + interval '1 day')`,
      [sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, role, profile_id)
       VALUES ($1, 'telegram', 'tg_verify_1', 'user', $2)`,
      [randomUUID(), linkedUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, ai_session_id)
       VALUES ($1, 'RDH-CHK001', $2, $3, 'confirmed', 500000, 500000, 'Verify Pilgrim', $4)`,
      [bookingId, walkinId, packageId, sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_submissions(id, session_id, booking_id, status, snapshot)
       VALUES ($1, $2, $3, 'approved', '{}'::jsonb)`,
      [randomUUID(), sessionId, bookingId],
    );
    // Payment 1: retired expired checkout; Payment 2: verified checkout
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, checkout_retired_at, created_at) VALUES
        ($1, $2, $3, 500000, 'paystack', 'pending', 'RDH-OLD-EXPIRED', now() - interval '1 hour', now() - interval '2 hours'),
        ($4, $2, $3, 500000, 'paystack', 'verified', 'RDH-NEW-PAID', NULL, now())`,
      [randomUUID(), bookingId, walkinId, randomUUID()],
    );

    const reply = await checkPayment(
      { reference: "RDH-CHK001" },
      {
        isLinked: true,
        actorRole: "user",
        profileId: linkedUserId,
        canDirectBook: false,
        canChargeApprovedWallet: false,
      },
      {
        channel: "telegram",
        channelUserId: "tg_verify_1",
        channelMessageId: "msg-1",
        type: "text",
        text: "/verify RDH-CHK001",
      },
    );

    expect(reply).toContain("Payment verified");
    expect(reply).toContain("RDH-CHK001");
    expect(reply).not.toContain("several payments");
  });
});

describe("8. packageNotices: Telegram bookings with aiSessionId receive visa/ticket/status/reserved notices", () => {
  it("enqueues package_notice outbound jobs for Telegram chat bookings without duplicating WhatsApp journey notices", async () => {
    const { maintainNotices } = await import("../src/services/payments/packageNotices");

    const tgSessionId = randomUUID();
    const waSessionId = randomUUID();
    const tgBookingId = randomUUID();
    const waBookingId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at) VALUES
        ($1, 'telegram', 'tg_notice_42', 'approved', now() + interval '1 day'),
        ($2, 'whatsapp', '2348088800042', 'approved', now() + interval '1 day')`,
      [tgSessionId, waSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, ai_session_id) VALUES
        ($1, 'RDH-TGNOT01', $3, $4, 'confirmed', 500000, 500000, 'TG Pilgrim', $5),
        ($2, 'RDH-WANOT01', $3, $4, 'confirmed', 500000, 500000, 'WA Pilgrim', $6)`,
      [tgBookingId, waBookingId, adminProfileId, packageId, tgSessionId, waSessionId],
    );
    // Clear any trigger-created booking notices and insert visa applications with status 'approved'
    await dbModule.pool.query("DELETE FROM package_notices");
    await dbModule.pool.query("DELETE FROM ai_registration_jobs");

    await dbModule.pool.query(
      `INSERT INTO visa_applications(id, booking_id, pilgrim_name, status) VALUES
        ($1, $2, 'TG Pilgrim', 'approved'),
        ($3, $4, 'WA Pilgrim', 'approved')`,
      [randomUUID(), tgBookingId, randomUUID(), waBookingId],
    );
    await dbModule.pool.query(
      `INSERT INTO package_notices(booking_id, kind, detail) VALUES
        ($1, 'visa', 'approved'),
        ($2, 'visa', 'approved')
       ON CONFLICT DO NOTHING`,
      [tgBookingId, waBookingId],
    );

    await maintainNotices();

    const tgJobs = (
      await dbModule.pool.query(
        "SELECT * FROM ai_registration_jobs WHERE channel = 'telegram' AND channel_user_id = 'tg_notice_42' AND dedupe_key LIKE 'package_notice:%'",
      )
    ).rows;
    const waJobs = (
      await dbModule.pool.query(
        "SELECT * FROM ai_registration_jobs WHERE channel = 'whatsapp' AND channel_user_id = '2348088800042' AND dedupe_key LIKE 'package_notice:%'",
      )
    ).rows;

    expect(tgJobs).toHaveLength(1);
    expect(tgJobs[0].payload.packageNotice).toEqual({
      kind: "visa",
      reference: "RDH-TGNOT01",
      value: "approved",
    });
    // WhatsApp visa notice with aiSessionId remains covered by notifyJourney (not duplicated here)
    expect(waJobs).toHaveLength(0);
  });
});

describe("9. slipReader: bounded sequential OCR queue under concurrent workers", () => {
  it("processes two concurrent receipt OCR images sequentially without dropping the second as unclear", async () => {
    const { inspectMedia } = await import("../src/services/payments/slipReader");

    const makeReceipt = (ref: string) =>
      sharp(
        Buffer.from(
          `<svg width="900" height="240"><rect width="100%" height="100%" fill="white"/><text x="40" y="90" font-size="54">Payment receipt</text><text x="40" y="180" font-size="54">${ref}</text></svg>`,
        ),
      )
        .png()
        .toBuffer();

    const [img1, img2] = await Promise.all([
      makeReceipt("RDH-1111222233"),
      makeReceipt("RDH-4444555566"),
    ]);

    const [res1, res2] = await Promise.all([inspectMedia(img1), inspectMedia(img2)]);
    expect(res1).toEqual({ reference: "RDH-1111222233" });
    expect(res2).toEqual({ reference: "RDH-4444555566" });
  }, 30000);
});

describe("10. routes/payments.ts: channel-return partial, verify 409 block, admin-record idempotencyKey, reconciliation staff alert", () => {
  it("channel-return displays partial outcome instead of Confirmed & Paid when verified payment leaves remaining balance", async () => {
    const bookingId = randomUUID();
    const payRef = `RDH-${randomUUID()}`;
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name)
       VALUES ($1, 'RDH-PART01', $2, $3, 'pending', 500000, 200000, 'Partial Pilgrim')`,
      [bookingId, adminProfileId, packageId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, verified_at)
       VALUES ($1, $2, $3, 200000, 'paystack', 'verified', $4, now())`,
      [randomUUID(), bookingId, adminProfileId, payRef],
    );

    const res = await realFetch(
      `${baseUrl}/payments/paystack/channel-return?reference=${encodeURIComponent(payRef)}`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Payment Received — Balance Remaining");
    expect(html).toContain("Partially Paid — Balance Remaining");
    expect(html).not.toContain("Confirmed & Paid");
  });

  it("PUT /payments/:id/verify rejects BOTH verified and rejected manual transitions for paystack and wallet with 409", async () => {
    const bookingId = randomUUID();
    const paystackId = randomUUID();
    const walletId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name)
       VALUES ($1, 'RDH-BLK01', $2, $3, 'pending', 500000, 0, 'Block Pilgrim')`,
      [bookingId, adminProfileId, packageId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference) VALUES
        ($1, $3, $4, 500000, 'paystack', 'pending', 'RDH-OPEN-PS'),
        ($2, $3, $4, 500000, 'wallet', 'pending', 'WALLET-OPEN')`,
      [paystackId, walletId, bookingId, adminProfileId],
    );

    for (const id of [paystackId, walletId]) {
      for (const status of ["verified", "rejected"]) {
        const res = await api(`/payments/${id}/verify`, "PUT", { status });
        expect(res.status, await res.clone().text()).toBe(409);
      }
    }

    // Confirm both rows remained pending
    const statuses = (
      await dbModule.pool.query("SELECT status FROM payments WHERE id IN ($1, $2)", [
        paystackId,
        walletId,
      ])
    ).rows.map((r) => r.status);
    expect(statuses).toEqual(["pending", "pending"]);
  });

  it("POST /payments/admin-record deduplicates concurrent double-submit via idempotencyKey and rejects mismatched reuse with 409", async () => {
    const bookingId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name)
       VALUES ($1, 'RDH-IDEM01', $2, $3, 'pending', 500000, 0, 'Idempotent Pilgrim')`,
      [bookingId, adminProfileId, packageId],
    );

    // Invalid idempotencyKey returns 400
    const badRes = await api("/payments/admin-record", "POST", {
      bookingId,
      amount: 200000,
      method: "bank_transfer",
      markVerified: true,
      idempotencyKey: "not-a-uuid",
    });
    expect(badRes.status, await badRes.clone().text()).toBe(400);

    const idemKey = randomUUID();
    const payload = {
      bookingId,
      amount: 200000,
      method: "bank_transfer",
      reference: "GTB-998877",
      markVerified: true,
      idempotencyKey: idemKey,
    };

    // Simulate concurrent double-click
    const [r1, r2] = await Promise.all([
      api("/payments/admin-record", "POST", payload),
      api("/payments/admin-record", "POST", payload),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const b1 = await r1.json();
    const b2 = await r2.json();
    expect(b1.payment.id).toBe(b2.payment.id);
    expect(b1.payment.reference).toBe("GTB-998877");

    // Booking must be credited ONCE (200,000), never 400,000!
    const [bookingRow] = (
      await dbModule.pool.query("SELECT amount_paid FROM bookings WHERE id = $1", [bookingId])
    ).rows;
    expect(Number(bookingRow.amount_paid)).toBe(200000);

    // Reusing same idempotencyKey with a different amount must return 409
    const mismatchRes = await api("/payments/admin-record", "POST", {
      ...payload,
      amount: 250000,
    });
    expect(mismatchRes.status).toBe(409);
  });

  it("notifyOnlinePayment alerts staff with payments grant alongside admin/super_admin on reconciliation", async () => {
    const paymentStaffId = randomUUID();
    const otherStaffId = randomUUID();
    const bookingId = randomUUID();
    const paymentId = randomUUID();
    const payRef = `RDH-${randomUUID()}`;

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status) VALUES
        ($1, 'clerk-pay-staff', 'paystaff@example.org', 'Finance Staff', 'staff', 'active'),
        ($2, 'clerk-other-staff', 'otherstaff@example.org', 'Other Staff', 'staff', 'active')`,
      [paymentStaffId, otherStaffId],
    );
    await dbModule.pool.query(
      `INSERT INTO staff_permissions(id, user_id, permission) VALUES
        ($1, $2, 'payments'),
        ($3, $4, 'bookings')`,
      [randomUUID(), paymentStaffId, randomUUID(), otherStaffId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name)
       VALUES ($1, 'RDH-RECON01', $2, $3, 'cancelled', 500000, 0, 'Cancelled Pilgrim')`,
      [bookingId, adminProfileId, packageId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference, checkout_mode)
       VALUES ($1, $2, $3, 500000, 'paystack', 'pending', $4, 'test')`,
      [paymentId, bookingId, adminProfileId, payRef],
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = String(input);
        if (url.includes(`/transaction/verify/${encodeURIComponent(payRef)}`)) {
          return Response.json({
            status: true,
            data: {
              id: 888001,
              reference: payRef,
              status: "success",
              amount: 50000000,
              currency: "NGN",
              domain: "test",
              metadata: {
                type: "package_booking",
                bookingId,
                userId: adminProfileId,
                packagePaymentId: paymentId,
              },
            },
          });
        }
        return realFetch(input, init);
      }),
    );

    const res = await api("/payments/paystack/verify", "POST", { reference: payRef });
    expect(res.status, await res.clone().text()).toBe(200);

    // Wait briefly for the async reconciliation notification IIFE to finish
    await vi.waitFor(async () => {
      const notes = (
        await dbModule.pool.query(
          "SELECT user_id, title FROM notifications WHERE title LIKE '%Reconciliation%'",
        )
      ).rows;
      const recipientIds = notes.map((n) => n.user_id);
      expect(recipientIds).toContain(adminProfileId);
      expect(recipientIds).toContain(paymentStaffId);
      expect(recipientIds).not.toContain(otherStaffId);
    });
  });
});
