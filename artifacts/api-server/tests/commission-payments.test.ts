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
import express from "express";
import EmbeddedPostgres from "embedded-postgres";

vi.mock("@clerk/express", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/express")>()),
  getAuth: (req: any) => ({ userId: req.headers["x-test-user"] }),
}));
vi.mock("../src/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/lib/r2", () => ({
  isR2Configured: () => false,
  uploadToR2: vi.fn(),
  getFromR2: vi.fn(),
  r2Client: { send: vi.fn() },
  BUCKET_NAME: "test",
}));

let pg: EmbeddedPostgres;
let directory: string;
let dbModule: typeof import("@workspace/db");
let registrationService: typeof import("../src/services/registration/RegistrationService");
let app: ReturnType<typeof express>;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let baseUrl: string;

// Test actors
let superAdminId: string;
let financeMgrId: string;
let accountsStaffId: string;
let bookingStaffId: string;
let regularUserId: string;
let agentAProfileId: string;
let agentAId: string;
let agentBProfileId: string;
let agentBId: string;
let packageId: string;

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
  return { status: res.status, json };
}

let closeTestPool: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const n = (socket.address() as any).port;
      socket.close(() => resolve(n));
    });
  });

  directory = await mkdtemp(path.join(tmpdir(), "raudah-commissions-test-"));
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
  await pg.createDatabase("commissions_test");
  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/commissions_test`;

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

  // Exercise the actual additive SQL migration against the base schema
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
    path.basename(directory).startsWith("raudah-commissions-test-")
  ) {
    await rm(directory, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  const tables = await dbModule.pool.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
  );
  await dbModule.pool.query(
    `TRUNCATE ${tables.rows.map((r) => `"${r.tablename}"`).join(",")} CASCADE`,
  );

  superAdminId = randomUUID();
  financeMgrId = randomUUID();
  accountsStaffId = randomUUID();
  bookingStaffId = randomUUID();
  regularUserId = randomUUID();
  agentAProfileId = randomUUID();
  agentAId = randomUUID();
  agentBProfileId = randomUUID();
  agentBId = randomUUID();
  packageId = randomUUID();

  await dbModule.pool.query(
    `INSERT INTO profiles (id, clerk_user_id, email, full_name, role, account_status) VALUES
      ($1, 'clerk-super',    'super@flyraudah.test',    'Super Admin',     'super_admin', 'active'),
      ($2, 'clerk-finance',  'finance@flyraudah.test',  'Fatima Finance',  'staff',       'active'),
      ($3, 'clerk-accounts', 'accounts@flyraudah.test', 'Amina Accounts',  'staff',       'active'),
      ($4, 'clerk-booking',  'booking@flyraudah.test',  'Bala Booking',    'staff',       'active'),
      ($5, 'clerk-user',     'user@flyraudah.test',     'Regular Pilgrim', 'user',        'active'),
      ($6, 'clerk-agent-a',  'agenta@flyraudah.test',   'Al-Madina Travel','agent',       'active'),
      ($7, 'clerk-agent-b',  'agentb@flyraudah.test',   'Safa Tours',      'agent',       'active')`,
    [
      superAdminId,
      financeMgrId,
      accountsStaffId,
      bookingStaffId,
      regularUserId,
      agentAProfileId,
      agentBProfileId,
    ],
  );

  await dbModule.pool.query(
    `INSERT INTO staff_permissions (id, user_id, permission) VALUES
      ($1, $2, 'commission_approve'),
      ($3, $4, 'commission_payments'),
      ($5, $6, 'commission_view')`,
    [
      randomUUID(),
      financeMgrId,
      randomUUID(),
      accountsStaffId,
      randomUUID(),
      bookingStaffId,
    ],
  );

  await dbModule.pool.query(
    `INSERT INTO agents (id, user_id, business_name, contact_person, email, phone, agent_code, commission_rate, commission_type, status) VALUES
      ($1, $2, 'Al-Madina Travel', 'Musa Bello', 'agenta@flyraudah.test', '+2348011111111', 'AGT-001', 10, 'percentage', 'active'),
      ($3, $4, 'Safa Tours',       'Zainab Ali', 'agentb@flyraudah.test', '+2348022222222', 'AGT-002', 50000, 'fixed', 'active')`,
    [agentAId, agentAProfileId, agentBId, agentBProfileId],
  );

  await dbModule.pool.query(
    `INSERT INTO packages (id, name, type, description, price, duration_days, departure_date, return_date, capacity, max_capacity, status, is_active)
     VALUES ($1, 'Ramadan Umrah VIP', 'umrah', 'Test package', 500000, 14, '2027-03-01', '2027-03-15', 50, 50, 'active', true)`,
    [packageId],
  );
});

describe("Agent Commission Payment Management System", () => {
  it("keeps individual naira amounts separate and rejects a naira amount entered as a percentage", async () => {
    const register = () => registrationService.createBooking({
      packageId, agentId: agentAId, firstName: "Cash", lastName: "Fixture",
      paymentMethod: "paystack", registeredByStaffId: superAdminId,
    });
    await dbModule.pool.query("UPDATE agents SET commission_rate=200000 WHERE id=$1", [agentAId]);
    await expect(register()).rejects.toThrow(/100%/);
    for (const value of [100000, 200000, 300000]) {
      await dbModule.pool.query("UPDATE agents SET commission_type='fixed',commission_rate=$2 WHERE id=$1", [agentAId, value]);
      const { booking } = await register();
      expect(Number(booking.totalPrice)).toBe(500000 - value);
    }
    const dashboard = await api("/admin/commission-payments/dashboard", { user: "clerk-super" });
    expect(dashboard.json).toMatchObject({ totalCommissionEarned: 600000, unpaidBookingCount: 3, unpaidBookingCommission: 600000 });
    expect((await dbModule.pool.query("SELECT count(*)::int AS n FROM bookings")).rows[0].n).toBe(3);
  });

  it("holds unpaid commissions and rechecks confirmed credits under the payout approval lock", async () => {
    const { booking } = await registrationService.createBooking({
      packageId, agentId: agentAId, firstName: "Review", lastName: "Fixture",
      paymentMethod: "cash", amountPaid: 100000, markVerified: true, registeredByStaffId: superAdminId,
    });
    const dashboard = async () => (await api("/admin/commission-payments/dashboard", {user:"clerk-super"})).json;
    expect((await dashboard()).payoutTotals).toMatchObject({earned:0, eligible:0, waiting:50000, disputed:0});
    const record = (await api("/admin/commission-payments/records", {user:"clerk-accounts"})).json.records[0];
    expect(record.availableToPay).toBe(0);
    const group = async (name:string) => (await api("/admin/commission-payments/records?eligibility="+name,
      {user:"clerk-accounts"})).json.total;
    expect(await group("waiting")).toBe(1);
    expect(await group("eligible")).toBe(0);
    const submit = (discountEvidence?:string) => api("/admin/commission-payments/payments", {method:"POST",user:"clerk-accounts",
      body:{discountEvidence,agentId:agentAId,paymentMethod:"bank_transfer",transactionReference:"REVIEW-01",idempotencyKey:randomUUID(),
        allocations:[{commissionRecordId:record.id,amount:50000}]}});
    expect((await submit()).status).toBe(409);
    await dbModule.pool.query("UPDATE bookings SET status='confirmed',amount_paid=450000 WHERE id=$1",[booking.id]);
    expect((await dashboard()).payoutTotals.disputed).toBe(50000);
    expect(await group("disputed")).toBe(1);
    expect((await submit()).status).toBe(409);
    await dbModule.pool.query("UPDATE payments SET amount=450000 WHERE booking_id=$1",[booking.id]);
    expect((await dashboard()).payoutTotals).toMatchObject({eligible:0,discount:50000,earned:0});
    expect(await group("discount")).toBe(1);
    expect(await group("eligible")).toBe(0);
    expect((await submit()).status).toBe(409);
    await dbModule.pool.query("UPDATE packages SET price=505000 WHERE id=$1",[packageId]);
    expect(await group("eligible")).toBe(1);
    expect((await dashboard()).payoutTotals.eligible).toBe(50000);
    await dbModule.pool.query("UPDATE packages SET price=500000 WHERE id=$1",[packageId]);
    await api("/admin/commission-payments/settings",{method:"PUT",user:"clerk-finance",
      body:{approvalWorkflowEnabled:true,requireDualApproval:true,approvalThresholdAmount:0}});
    const submitted = await submit("FIN-REVIEW-01");
    expect(submitted.status).toBe(201);
    expect((await dashboard()).payoutTotals).toMatchObject({eligible:0,reserved:50000});
    expect(await group("reserved")).toBe(1);
    const approvals = await api("/admin/commission-payments/payments",{user:"clerk-finance"});
    expect(approvals.json.payments[0].discountEvidence).toBe("FIN-REVIEW-01");
    expect(await group("eligible")).toBe(0);
    await dbModule.pool.query("UPDATE payments SET status='rejected' WHERE booking_id=$1",[booking.id]);
    const decision = await api("/admin/commission-payments/payments/"+submitted.json.payment.id+"/approve",
      {method:"POST",user:"clerk-finance",body:{}});
    expect(decision.status).toBe(409);
    expect((await dashboard()).totalCommissionPaid).toBe(0);
    const check = await api("/payments/review",{user:"clerk-super"});
    expect(check.json.rows[0].reasons).toContain("Saved credit differs");
    expect((await api("/payments/review",{user:"clerk-user"})).status).toBe(403);
    await dbModule.pool.query("UPDATE payments SET status='verified' WHERE booking_id=$1",[booking.id]);
    const approved = await api("/admin/commission-payments/payments/"+submitted.json.payment.id+"/approve",
      {method:"POST",user:"clerk-finance",body:{}});
    expect(approved.status).toBe(200);
    expect((await dashboard()).payoutTotals).toMatchObject({earned:50000,discount:0,reserved:0,eligible:0});
  });

  it("holds fully covered bookings with excess pending proof, missing settlements or test credits", async () => {
    const { booking } = await registrationService.createBooking({
      packageId, agentId:agentAId, firstName:"Credit", lastName:"Check",
      paymentMethod:"cash", amountPaid:450000, markVerified:true, registeredByStaffId:superAdminId,
    });
    const current = async () => (await api("/admin/commission-payments/records", {user:"clerk-accounts"})).json.records[0];
    expect((await current()).availableToPay).toBe(50000);
    const write = (query:string) => dbModule.pool.query(query,[booking.id]);
    await write("INSERT INTO payments(id,booking_id,amount,method,status) VALUES ('duplicate-proof',$1,100,'cash','pending')");
    expect(await current()).toMatchObject({availableToPay:0,payoutHold:"Pending payments exceed the balance"});
    await write("UPDATE payments SET status='rejected' WHERE booking_id=$1 AND id='duplicate-proof'");
    await write("UPDATE payments SET method='paystack', checkout_mode='live' WHERE booking_id=$1 AND status='verified'");
    expect(await current()).toMatchObject({availableToPay:0,payoutHold:"Missing Paystack settlement"});
    await write("UPDATE payments SET checkout_mode='test' WHERE booking_id=$1 AND status='verified'");
    expect(await current()).toMatchObject({availableToPay:0,payoutHold:"Paystack test credit"});
  });

  it("flags unmatched gateway successes and reports no customer metadata", async () => {
    const {reviewPaystackMonth} = await import("../src/services/payments/financeReview");
    const deny = await api("/payments/review?month=2026-05",{user:"clerk-user"});
    expect(deny.status).toBe(403);
    const base = {domain:"test",currency:"NGN",amount:100000,customer:{email:"private@example.org"}};
    const mock = vi.spyOn(globalThis,"fetch").mockResolvedValue(Response.json({
      status:true, meta:{page:1,pageCount:1}, data:[
        {...base,reference:"test1",status:"success",id:10},
        {...base,reference:"test2",status:"abandoned",id:11},
        {...base,reference:"test3",status:"abandoned",id:12,requested_amount:99000},
      ],
    }));
    try {
      const audit = await reviewPaystackMonth("sk_test_fixture","2026-05",1);
      expect(audit.checked).toBe(3);
      expect(audit.issues.map(i=>i.reference)).toEqual(["test1","test3"]);
      expect(JSON.stringify(audit)).not.toContain("private@example.org");
    } finally { mock.mockRestore(); }
  });

  it("blocks concurrent duplicate bank credits even across bookings", async () => {
    const add = (paymentReference:string) => registrationService.createBooking({
      packageId, firstName:"Duplicate", lastName:"Fixture", paymentReference, paymentMethod:"bank_transfer",
      amountPaid:500000, markVerified:true, registeredByStaffId:superAdminId,
    });
    const results = await Promise.allSettled([add("BANK-XYZ"),add(" bank-xyz ")]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const rejected = results.find(r=>r.status==="rejected");
    expect(String(rejected?.reason)).toContain("already verified");
    expect((await dbModule.pool.query("SELECT count(*)::int n FROM payments")).rows[0].n).toBe(1);
    const second = await registrationService.createBooking({
      packageId, firstName:"Review", lastName:"Copy", paymentReference:"bank-xyz", paymentMethod:"bank_transfer",
      amountPaid:500000, markVerified:false, registeredByStaffId:superAdminId,
    });
    const review = () => api("/payments/review",{user:"clerk-super"});
    const flagged = (await review()).json.rows;
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({reference:second.booking.reference, reasons:["Repeated transfer reference"]});
    await dbModule.pool.query("UPDATE payments SET status='rejected' WHERE booking_id=$1",[second.booking.id]);
    expect((await review()).json.rows).toHaveLength(0);
  });

  it("flags a cancelled booking and blocks its payout without destroying the source", async () => {
    const { booking } = await registrationService.createBooking({
      packageId, agentId: agentBId, firstName: "Cancelled", lastName: "Fixture",
      paymentMethod: "paystack", registeredByStaffId: superAdminId,
    });
    await dbModule.pool.query("UPDATE bookings SET status='cancelled' WHERE id=$1", [booking.id]);
    const dashboard = await api("/admin/commission-payments/dashboard", { user: "clerk-super" });
    expect(dashboard.json).toMatchObject({ cancelledBookingCount: 1, cancelledBookingCommission: 50000, unpaidBookingCount: 0 });
    const record = (await dbModule.pool.query("SELECT id FROM commission_records WHERE booking_id=$1", [booking.id])).rows[0];
    const detail = await api("/admin/commission-payments/records/" + record.id, { user: "clerk-super" });
    expect(detail.json.record).toMatchObject({ bookingCancelled: true, availableToPay: 0 });
    const res = await api("/admin/commission-payments/payments", {
      method: "POST", user: "clerk-accounts",
      body: { agentId: agentBId, paymentMethod: "cash", cashVoucherNumber: "VOID-101", idempotencyKey: randomUUID(),
        allocations: [{ commissionRecordId: record.id, amount: 50000 }] },
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("COMMISSION_SOURCE_CHANGED");
  });

  it("syncs online booking commissions from existing calculation logic and tracks offline commissions alongside them", async () => {
    // 1. Online booking created using existing RegistrationService (10% of ₦500,000 = ₦50,000 commission)
    const { booking } = await registrationService.createBooking({
      packageId,
      agentId: agentAId,
      firstName: "Ibrahim",
      lastName: "Yusuf",
      paymentMethod: "cash",
      amountPaid: 450000,
      markVerified: true,
      registeredByStaffId: superAdminId,
    });

    // 2. Register an offline booking commission for Agent A
    const offlineRes = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        bookingReference: "OFF-PNR-9921",
        customerName: "Halima Suleiman",
        packageOrService: "Offline Flight Ticket LOS-JED",
        bookingAmount: 800000,
        commissionAmount: 40000,
        notes: "Issued via GDS outside portal",
      },
    });
    expect(offlineRes.status).toBe(201);
    expect(offlineRes.json.record.bookingType).toBe("offline");
    expect(offlineRes.json.record.commissionAmount).toBe(40000);
    expect(offlineRes.json.record.status).toBe("unpaid");

    // Prevent duplicate active offline booking reference for the same agent
    const dupOffline = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        bookingReference: "off-pnr-9921",
        customerName: "Duplicate Test",
        bookingAmount: 800000,
        commissionAmount: 40000,
      },
    });
    expect(dupOffline.status).toBe(409);

    // 3. Centralized records list shows BOTH online (auto-synced) and offline commissions
    const listRes = await api("/admin/commission-payments/records", {
      user: "clerk-super",
    });
    expect(listRes.status).toBe(200);
    expect(listRes.json.total).toBe(2);

    const onlineRec = listRes.json.records.find(
      (r: any) => r.bookingType === "online",
    );
    const offlineRec = listRes.json.records.find(
      (r: any) => r.bookingType === "offline",
    );
    expect(onlineRec).toBeTruthy();
    expect(onlineRec.bookingReference).toBe(booking.reference);
    expect(onlineRec.customerName).toContain("Ibrahim");
    expect(onlineRec.bookingAmount).toBe(500000);
    expect(onlineRec.commissionAmount).toBe(50000);
    expect(onlineRec.possibleDiscount).toBe(true);
    expect(onlineRec.outstandingBalance).toBe(50000);
    expect(onlineRec.status).toBe("unpaid");

    expect(offlineRec).toBeTruthy();
    expect(offlineRec.bookingReference).toBe("OFF-PNR-9921");
    expect(offlineRec.commissionAmount).toBe(40000);

    // Filter by bookingType
    const onlineOnly = await api(
      "/admin/commission-payments/records?bookingType=online",
      { user: "clerk-super" },
    );
    expect(onlineOnly.json.total).toBe(1);
    expect(onlineOnly.json.records[0].bookingType).toBe("online");

    // Dashboard summary reflects both
    const dash = await api("/admin/commission-payments/dashboard", {
      user: "clerk-super",
    });
    expect(dash.status).toBe(200);
    expect(dash.json.totalCommissionEarned).toBe(90000);
    expect(dash.json.totalCommissionAwaitingPayment).toBe(90000);
    expect(dash.json.totalCommissionPaid).toBe(0);
    expect(dash.json.byBookingType.online.earned).toBe(50000);
    expect(dash.json.byBookingType.offline.earned).toBe(40000);
  });

  it("handles multiple partial payments (bank transfer + cash), settles remaining balance, prevents overpayments & duplicates, and preserves full history", async () => {
    // Agent A earns ₦50,000 commission from online booking
    await registrationService.createBooking({
      packageId,
      agentId: agentAId,
      firstName: "Umar",
      lastName: "Faruq",
      paymentMethod: "cash",
      amountPaid: 450000,
      markVerified: true,
      registeredByStaffId: superAdminId,
    });

    const list1 = await api("/admin/commission-payments/records", {
      user: "clerk-accounts",
    });
    const rec = list1.json.records[0];
    expect(rec.commissionAmount).toBe(50000);

    // Bank transfer without transaction reference must fail
    const missingRef = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: rec.id, amount: 20000 }],
        paymentMethod: "bank_transfer",
      },
    });
    expect(missingRef.status).toBe(400);

    // First payment: ₦20,000 by bank transfer
    const idemKey1 = randomUUID();
    const firstPayout = {
      discountEvidence: "FIN-REVIEW-02",
      agentId: agentAId,
      allocations: [{ commissionRecordId: rec.id, amount: 20000 }],
      paymentMethod: "bank_transfer",
      transactionReference: "NIP-GTB-2026-0001",
      bankName: "GTBank",
      accountNumber: "0123456789",
      description: "First tranche bank transfer",
      paymentDate: new Date(Date.now() - 86_400_000).toISOString(),
      idempotencyKey: idemKey1,
    };
    const submitFirstPayout = (body: typeof firstPayout) =>
      api("/admin/commission-payments/payments", {
        method: "POST",
        user: "clerk-accounts",
        body,
      });
    const futurePayout = await submitFirstPayout({
      ...firstPayout,
      paymentDate: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(futurePayout.status).toBe(400);

    const [replay1, pay1] = (await Promise.all([
      submitFirstPayout(firstPayout),
      submitFirstPayout(firstPayout),
    ])).sort((a, b) => a.status - b.status);
    expect([replay1.status, pay1.status]).toEqual([200, 201]);
    expect(pay1.json.payment.status).toBe("completed");
    expect(pay1.json.payment.totalAmount).toBe(20000);
    expect(pay1.json.payment.paymentDate).toBe(firstPayout.paymentDate);
    expect(replay1.json.idempotentReplay).toBe(true);
    expect(replay1.json.payment.id).toBe(pay1.json.payment.id);
    const changedReference = await submitFirstPayout({
      ...firstPayout,
      transactionReference: "NIP-GTB-2026-0002",
    });
    expect(changedReference.status).toBe(409);
    expect(changedReference.json.code).toBe("IDEMPOTENCY_CONFLICT");
    const changedAccount = await submitFirstPayout({
      ...firstPayout,
      accountNumber: "1123456789",
    });
    expect(changedAccount.status).toBe(409);
    expect(changedAccount.json.code).toBe("IDEMPOTENCY_CONFLICT");

    // Duplicate transaction reference with a new idempotency key is rejected (409)
    const dupRef = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: rec.id, amount: 5000 }],
        paymentMethod: "bank_transfer",
        transactionReference: "nip-gtb-2026-0001",
        idempotencyKey: randomUUID(),
      },
    });
    expect(dupRef.status).toBe(409);

    // Second payment: ₦15,000 in cash -> total paid ₦35,000, balance ₦15,000, status: partially_paid
    const cashBody = {
      discountEvidence: "FIN-REVIEW-02",
      agentId: agentAId,
      allocations: [{ commissionRecordId: rec.id, amount: 15000 }],
      paymentMethod: "cash",
      cashRecipientName: "Musa Bello",
      description: "Second tranche cash disbursement",
    };
    const submitCash = (cashVoucherNumber?: string) =>
      api("/admin/commission-payments/payments", {
        method: "POST",
        user: "clerk-accounts",
        body: { ...cashBody, cashVoucherNumber, idempotencyKey: randomUUID() },
      });
    expect((await submitCash()).status).toBe(400);
    const [pay2, duplicateVoucher] = (await Promise.all([
      submitCash("CV-2026-101"),
      submitCash("cv-2026-101"),
    ])).sort((a, b) => a.status - b.status);
    expect(pay2.status).toBe(201);
    expect(duplicateVoucher.status).toBe(409);
    expect(duplicateVoucher.json.code).toBe("DUPLICATE_CASH_VOUCHER");

    const midDetail = await api(`/admin/commission-payments/records/${rec.id}`, {
      user: "clerk-accounts",
    });
    expect(midDetail.json.record.amountPaid).toBe(35000);
    expect(midDetail.json.record.outstandingBalance).toBe(15000);
    expect(midDetail.json.record.status).toBe("partially_paid");
    expect(midDetail.json.payments).toHaveLength(2);

    // Overpayment attempt: trying to pay ₦15,001 when balance is ₦15,000 MUST be blocked
    const overpay = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: rec.id, amount: 15001 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-102",
        idempotencyKey: randomUUID(),
      },
    });
    expect(overpay.status).toBe(400);
    expect(overpay.json.code).toBe("OVERPAYMENT");

    // Final payment: remaining ₦15,000 -> status becomes paid
    const pay3 = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: rec.id, amount: 15000 }],
        paymentMethod: "bank_transfer",
        discountEvidence: "FIN-REVIEW-02",
        transactionReference: "NIP-GTB-2026-0002",
        idempotencyKey: randomUUID(),
      },
    });
    expect(pay3.status).toBe(201);

    const finalDetail = await api(
      `/admin/commission-payments/records/${rec.id}`,
      { user: "clerk-super" },
    );
    expect(finalDetail.json.record.amountPaid).toBe(50000);
    expect(finalDetail.json.record.outstandingBalance).toBe(0);
    expect(finalDetail.json.record.status).toBe("paid");
    expect(finalDetail.json.payments).toHaveLength(3);
    expect(finalDetail.json.auditLogs.length).toBeGreaterThanOrEqual(3);

    // Verify legacy `commissions.status` was synchronized to 'paid'
    const legacy = await dbModule.pool.query(
      "SELECT status FROM commissions WHERE id = $1",
      [rec.sourceCommissionId],
    );
    expect(legacy.rows[0].status).toBe("paid");

    // Any further payment against a settled commission is rejected
    const extraPay = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: rec.id, amount: 1 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-103",
        idempotencyKey: randomUUID(),
      },
    });
    expect(extraPay.status).toBe(400);
  });

  it("enforces configurable dual approval workflow, cancellation, reversal with reason, and reconciliation", async () => {
    // Finance Manager enables approval workflow + dual approval + custom Cheque payment method
    const settingsRes = await api("/admin/commission-payments/settings", {
      method: "PUT",
      user: "clerk-finance",
      body: {
        approvalWorkflowEnabled: true,
        requireDualApproval: true,
        approvalThresholdAmount: 0,
        customPaymentMethods: [
          {
            key: "cheque",
            label: "Corporate Cheque",
            requiresReference: true,
            active: true,
          },
        ],
      },
    });
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.json.settings.approvalWorkflowEnabled).toBe(true);

    // Register offline commission of ₦60,000 for Agent B
    const off = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentBId,
        bookingReference: "OFF-VISA-771",
        customerName: "Sadiq Danjuma",
        bookingAmount: 600000,
        commissionAmount: 60000,
      },
    });
    const recId = off.json.record.id;

    // Accounts Staff initiates payment of ₦40,000 via Corporate Cheque -> pending_verification
    const initPay = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentBId,
        allocations: [{ commissionRecordId: recId, amount: 40000 }],
        paymentMethod: "cheque",
        transactionReference: "CHQ-009812",
        idempotencyKey: randomUUID(),
      },
    });
    expect(initPay.status).toBe(201);
    expect(initPay.json.payment.status).toBe("pending_verification");
    const paymentId = initPay.json.payment.id;

    // Record shows pending_verification with ₦40,000 pending, ₦0 paid, ₦20,000 remaining payable
    const pendingDetail = await api(
      `/admin/commission-payments/records/${recId}`,
      { user: "clerk-finance" },
    );
    expect(pendingDetail.json.record.status).toBe("pending_verification");
    expect(pendingDetail.json.record.amountPaid).toBe(0);
    expect(pendingDetail.json.record.pendingVerificationAmount).toBe(40000);
    expect(pendingDetail.json.record.availableToPay).toBe(20000);

    // Initiator (Accounts Staff) cannot approve (lacks commission_approve -> 403)
    const accountsApprove = await api(
      `/admin/commission-payments/payments/${paymentId}/approve`,
      { method: "POST", user: "clerk-accounts", body: {} },
    );
    expect(accountsApprove.status).toBe(403);

    // Finance Manager initiates a second payment of ₦20,000 and tries to self-approve -> blocked by dual approval!
    const selfInit = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-finance",
      body: {
        agentId: agentBId,
        allocations: [{ commissionRecordId: recId, amount: 20000 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-APPROVAL",
        idempotencyKey: randomUUID(),
      },
    });
    expect(selfInit.status).toBe(201);
    const selfApprove = await api(
      `/admin/commission-payments/payments/${selfInit.json.payment.id}/approve`,
      { method: "POST", user: "clerk-finance", body: {} },
    );
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.json.code).toBe("DUAL_APPROVAL_REQUIRED");

    // Finance Manager cancels the second pending payment with a reason
    const cancelNoReason = await api(
      `/admin/commission-payments/payments/${selfInit.json.payment.id}/cancel`,
      { method: "POST", user: "clerk-finance", body: { reason: "" } },
    );
    expect(cancelNoReason.status).toBe(400);

    const cancelOk = await api(
      `/admin/commission-payments/payments/${selfInit.json.payment.id}/cancel`,
      {
        method: "POST",
        user: "clerk-finance",
        body: {
          reason: "Entered wrong amount; will re-issue",
          expectedStatus: "pending_verification",
        },
      },
    );
    expect(cancelOk.status).toBe(200);
    expect(cancelOk.json.payment.status).toBe("cancelled");
    expect(cancelOk.json.payment.cancellationReason).toBe(
      "Entered wrong amount; will re-issue",
    );

    // Finance Manager approves Accounts Staff's ₦40,000 payment (different staff -> allowed!)
    const approved = await api(
      `/admin/commission-payments/payments/${paymentId}/approve`,
      {
        method: "POST",
        user: "clerk-finance",
        body: { notes: "Verified cheque stub" },
      },
    );
    expect(approved.status).toBe(200);
    expect(approved.json.payment.status).toBe("completed");
    expect(approved.json.payment.authorizedByName).toBe("Fatima Finance");
    expect(approved.json.payment.confirmedByName).toBe("Fatima Finance");

    const staleCancel = await api(
      `/admin/commission-payments/payments/${paymentId}/cancel`,
      {
        method: "POST",
        user: "clerk-super",
        body: {
          reason: "Cancel requested before approval",
          expectedStatus: "pending_verification",
        },
      },
    );
    expect(staleCancel.status).toBe(409);
    expect(staleCancel.json.code).toBe("PAYOUT_STATUS_CHANGED");

    const afterApprove = await api(
      `/admin/commission-payments/records/${recId}`,
      { user: "clerk-finance" },
    );
    expect(afterApprove.json.record.status).toBe("partially_paid");
    expect(afterApprove.json.record.amountPaid).toBe(40000);
    expect(afterApprove.json.record.outstandingBalance).toBe(20000);

    // Finance Manager reconciles the completed payment against bank statement
    const recon = await api(
      `/admin/commission-payments/payments/${paymentId}/reconcile`,
      {
        method: "POST",
        user: "clerk-finance",
        body: {
          reconciled: true,
          reconciliationReference: "BANK-STMT-LINE-88",
          reconciliationNotes: "Cleared on corporate account",
        },
      },
    );
    expect(recon.status).toBe(200);
    expect(recon.json.payment.reconciled).toBe(true);
    expect(recon.json.payment.reconciliationReference).toBe("BANK-STMT-LINE-88");

    // Reversal of a completed payment restores balance while keeping permanent history
    const reversed = await api(
      `/admin/commission-payments/payments/${paymentId}/cancel`,
      {
        method: "POST",
        user: "clerk-finance",
        body: {
          reason: "Cheque bounced due to signature mismatch",
          expectedStatus: "completed",
        },
      },
    );
    expect(reversed.status).toBe(200);
    expect(reversed.json.payment.status).toBe("reversed");
    expect(reversed.json.payment.reconciled).toBe(false);

    const afterReverse = await api(
      `/admin/commission-payments/records/${recId}`,
      { user: "clerk-finance" },
    );
    expect(afterReverse.json.record.status).toBe("unpaid");
    expect(afterReverse.json.record.amountPaid).toBe(0);
    expect(afterReverse.json.record.outstandingBalance).toBe(60000);
    // Both historical payments (1 cancelled, 1 reversed) remain permanently in history
    expect(afterReverse.json.payments).toHaveLength(2);
  });

  it("enforces strict RBAC and prevents agents from accessing other agents' financial records", async () => {
    // Create commissions for BOTH Agent A and Agent B
    const offA = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-super",
      body: {
        agentId: agentAId,
        bookingReference: "OFF-A-100",
        customerName: "Client A",
        bookingAmount: 300000,
        commissionAmount: 30000,
      },
    });
    const offB = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-super",
      body: {
        agentId: agentBId,
        bookingReference: "OFF-B-200",
        customerName: "Client B",
        bookingAmount: 700000,
        commissionAmount: 70000,
      },
    });

    // Pay Agent A ₦10,000
    await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-super",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: offA.json.record.id, amount: 10000 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-RBAC",
        idempotencyKey: randomUUID(),
      },
    });

    // Cross-agent batch payment must be rejected
    const crossAgent = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-super",
      body: {
        agentId: agentAId,
        allocations: [
          { commissionRecordId: offA.json.record.id, amount: 5000 },
          { commissionRecordId: offB.json.record.id, amount: 5000 },
        ],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-CROSS-AGENT",
        idempotencyKey: randomUUID(),
      },
    });
    expect(crossAgent.status).toBe(400);

    // Agent A statement: ONLY Agent A's data (even if attempting to pass agentId=agentBId in query)
    const stmtA = await api(
      `/agent/commission-statement?agentId=${agentBId}`,
      { user: "clerk-agent-a" },
    );
    expect(stmtA.status).toBe(200);
    expect(stmtA.json.agent.id).toBe(agentAId);
    expect(stmtA.json.summary.totalCommissionEarned).toBe(30000);
    expect(stmtA.json.summary.totalCommissionPaid).toBe(10000);
    expect(stmtA.json.summary.outstandingBalance).toBe(20000);
    expect(stmtA.json.records).toHaveLength(1);
    expect(stmtA.json.records[0].bookingReference).toBe("OFF-A-100");

    // Agent B statement: ONLY Agent B's data
    const stmtB = await api("/agent/commission-statement", {
      user: "clerk-agent-b",
    });
    expect(stmtB.status).toBe(200);
    expect(stmtB.json.agent.id).toBe(agentBId);
    expect(stmtB.json.summary.totalCommissionEarned).toBe(70000);
    expect(stmtB.json.records).toHaveLength(1);
    expect(stmtB.json.records[0].bookingReference).toBe("OFF-B-200");

    // Agent A CANNOT call ANY admin commission endpoint
    expect(
      (
        await api(`/admin/commission-payments/agents/${agentBId}/statement`, {
          user: "clerk-agent-a",
        })
      ).status,
    ).toBe(403);
    expect(
      (await api("/admin/commission-payments/records", { user: "clerk-agent-a" }))
        .status,
    ).toBe(403);

    // Booking staff (commission_view) can view, CANNOT record or configure
    expect(
      (await api("/admin/commission-payments/dashboard", { user: "clerk-booking" }))
        .status,
    ).toBe(200);
    expect(
      (
        await api("/admin/commission-payments/records/offline", {
          method: "POST",
          user: "clerk-booking",
          body: {
            agentId: agentAId,
            bookingReference: "OFF-DENIED",
            customerName: "Blocked",
            bookingAmount: 100000,
            commissionAmount: 10000,
          },
        })
      ).status,
    ).toBe(403);

    // Accounts staff (commission_payments) CANNOT modify workflow settings
    expect(
      (
        await api("/admin/commission-payments/settings", {
          method: "PUT",
          user: "clerk-accounts",
          body: { approvalWorkflowEnabled: false },
        })
      ).status,
    ).toBe(403);

    // Regular user CANNOT access admin or agent commission endpoints
    expect(
      (await api("/agent/commission-statement", { user: "clerk-user" })).status,
    ).toBe(403);
    expect(
      (await api("/admin/commission-payments/dashboard", { user: "clerk-user" }))
        .status,
    ).toBe(403);

    // Reports endpoint aggregates accurately
    const report = await api(
      "/admin/commission-payments/reports?period=daily",
      { user: "clerk-super" },
    );
    expect(report.status).toBe(200);
    expect(report.json.outstandingByAgent).toHaveLength(2);
    expect(report.json.byStaff).toHaveLength(1);
    expect(report.json.byStaff[0].totalPaid).toBe(10000);
  });

  it("supports consolidated multi-commission payout (online + offline), online reversal sync, advanced filters, and portal statement toggle", async () => {
    // 1. Online booking (₦50,000 commission) + Offline booking (₦25,000 commission) for Agent A
    await registrationService.createBooking({
      packageId,
      agentId: agentAId,
      firstName: "Aisha",
      lastName: "Malam",
      paymentMethod: "cash",
      amountPaid: 450000,
      markVerified: true,
      registeredByStaffId: superAdminId,
    });
    const offRes = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        bookingReference: "OFF-BATCH-88",
        customerName: "Kabir Garba",
        bookingAmount: 250000,
        commissionAmount: 25000,
      },
    });
    expect(offRes.status).toBe(201);

    const allRecs = await api("/admin/commission-payments/records", {
      user: "clerk-accounts",
    });
    const onlineRec = allRecs.json.records.find(
      (r: any) => r.bookingType === "online",
    );
    const offlineRec = allRecs.json.records.find(
      (r: any) => r.bookingType === "offline",
    );

    // 2. Pay BOTH online & offline commissions in a single consolidated bank transfer (₦75,000)
    const batchPay = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [
          { commissionRecordId: onlineRec.id, amount: 50000 },
          { commissionRecordId: offlineRec.id, amount: 25000 },
        ],
        paymentMethod: "bank_transfer",
        discountEvidence: "FIN-BATCH-03",
        transactionReference: "NIP-BATCH-2026-88",
        idempotencyKey: randomUUID(),
      },
    });
    expect(batchPay.status).toBe(201);
    expect(batchPay.json.payment.totalAmount).toBe(75000);
    expect(batchPay.json.payment.allocations).toHaveLength(2);

    // 3. Test filters: paymentMethod=bank_transfer & processedBy=accountsStaffId & status=paid
    const filtered = await api(
      `/admin/commission-payments/records?paymentMethod=bank_transfer&processedBy=${accountsStaffId}&status=paid`,
      { user: "clerk-booking" },
    );
    expect(filtered.status).toBe(200);
    expect(filtered.json.total).toBe(2);

    // 4. Reversing the consolidated payment reverts BOTH records AND online `commissions.status` back to pending
    const rev = await api(
      `/admin/commission-payments/payments/${batchPay.json.payment.id}/cancel`,
      {
        method: "POST",
        user: "clerk-finance",
        body: {
          reason: "Bank returned transfer due to account name mismatch",
          expectedStatus: "completed",
        },
      },
    );
    expect(rev.status).toBe(200);
    expect(rev.json.payment.status).toBe("reversed");

    const legacyAfterRev = await dbModule.pool.query(
      "SELECT status FROM commissions WHERE id = $1",
      [onlineRec.sourceCommissionId],
    );
    expect(legacyAfterRev.rows[0].status).toBe("pending");

    // 5. Disabling agent portal statements blocks agent self-service access cleanly
    await api("/admin/commission-payments/settings", {
      method: "PUT",
      user: "clerk-super",
      body: { allowAgentPortalStatements: false },
    });
    const blockedStmt = await api("/agent/commission-statement", {
      user: "clerk-agent-a",
    });
    expect(blockedStmt.status).toBe(403);
  });

  it("hardens evidenceUrl, authorizedBy, idempotency mismatches, inverted date ranges, and concurrent sync", async () => {
    // Seed 2 offline commissions for Agent A
    const off1 = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-super",
      body: {
        agentId: agentAId,
        bookingReference: "OFF-SEC-1",
        customerName: "Sec Client 1",
        bookingAmount: 100000,
        commissionAmount: 10000,
      },
    });
    const off2 = await api("/admin/commission-payments/records/offline", {
      method: "POST",
      user: "clerk-super",
      body: {
        agentId: agentAId,
        bookingReference: "OFF-SEC-2",
        customerName: "Sec Client 2",
        bookingAmount: 100000,
        commissionAmount: 10000,
      },
    });

    // Reject external URL and cross-folder passport URL in evidenceUrl
    for (const badUrl of [
      "https://evil.example/receipt.png",
      "/api/files/passports/other-pilgrim.jpg",
      "/api/files/receipts/../passports/secret.jpg",
    ]) {
      const res = await api("/admin/commission-payments/payments", {
        method: "POST",
        user: "clerk-accounts",
        body: {
          agentId: agentAId,
          allocations: [{ commissionRecordId: off1.json.record.id, amount: 5000 }],
          paymentMethod: "cash",
          cashVoucherNumber: "CV-2026-EVIDENCE",
          evidenceUrl: badUrl,
          idempotencyKey: randomUUID(),
        },
      });
      expect(res.status).toBe(400);
    }

    // Reject non-staff user as authorizedBy
    const badAuth = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: off1.json.record.id, amount: 5000 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-AUTHORIZER",
        authorizedBy: regularUserId,
        idempotencyKey: randomUUID(),
      },
    });
    expect(badAuth.status).toBe(400);

    // Valid receipt evidence URL + valid staff authorizer succeeds
    const sharedKey = randomUUID();
    const okPay = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: off1.json.record.id, amount: 5000 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-VALID",
        evidenceUrl: "/api/files/receipts/sample-receipt-1.pdf",
        authorizedBy: financeMgrId,
        idempotencyKey: sharedKey,
      },
    });
    expect(okPay.status).toBe(201);
    expect(okPay.json.payment.authorizedByName).toBe("Fatima Finance");
    const editedEvidence = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: off1.json.record.id, amount: 5000 }],
        paymentMethod: "cash",
        cashVoucherNumber: "CV-2026-VALID",
        evidenceUrl: "/api/files/receipts/replacement.pdf",
        authorizedBy: financeMgrId,
        idempotencyKey: sharedKey,
      },
    });
    expect(editedEvidence.status).toBe(409);
    expect(editedEvidence.json.code).toBe("IDEMPOTENCY_CONFLICT");

    // Reusing same idempotencyKey for same agent & same amount, but DIFFERENT record -> 409 conflict
    const conflictKey = await api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        allocations: [{ commissionRecordId: off2.json.record.id, amount: 5000 }],
        paymentMethod: "cash",
        idempotencyKey: sharedKey,
      },
    });
    expect(conflictKey.status).toBe(409);
    expect(conflictKey.json.code).toBe("IDEMPOTENCY_CONFLICT");

    // Reject inverted date ranges on reports & statements
    const badReport = await api(
      "/admin/commission-payments/reports?dateFrom=2026-12-31&dateTo=2026-01-01",
      { user: "clerk-super" },
    );
    expect(badReport.status).toBe(400);

    const badStmt = await api(
      `/admin/commission-payments/agents/${agentAId}/statement?dateFrom=2026-12-31&dateTo=2026-01-01`,
      { user: "clerk-super" },
    );
    expect(badStmt.status).toBe(400);

    // Concurrent online sync calls coalesce without duplicate rows or errors
    await registrationService.createBooking({
      packageId,
      agentId: agentAId,
      firstName: "Concurrent",
      lastName: "SyncTest",
      paymentMethod: "cash",
      amountPaid: 450000,
      markVerified: true,
      registeredByStaffId: superAdminId,
    });
    const [r1, r2, r3] = await Promise.all([
      api("/admin/commission-payments/dashboard", { user: "clerk-super" }),
      api("/admin/commission-payments/records", { user: "clerk-super" }),
      api("/admin/commission-payments/agents", { user: "clerk-super" }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(r2.json.records.filter((r: any) => r.bookingType === "online")).toHaveLength(1);
  });

  it("keeps a funded commission attached to its payout history when its source is replaced", async () => {
    await registrationService.createBooking({
      packageId,
      agentId: agentAId,
      firstName: "Commission",
      lastName: "Source Change",
      paymentMethod: "cash",
      amountPaid: 450000,
      markVerified: true,
      registeredByStaffId: superAdminId,
    });
    const list = () => api("/admin/commission-payments/records", {
      user: "clerk-accounts",
    });
    const { records: [original] } = (await list()).json;
    const postPayout = (reference: string) => api("/admin/commission-payments/payments", {
      method: "POST",
      user: "clerk-accounts",
      body: {
        agentId: agentAId,
        discountEvidence: "FIN-SOURCE-04",
        allocations: [{ commissionRecordId: original.id, amount: 10000 }],
        paymentMethod: "bank_transfer",
        transactionReference: reference,
        idempotencyKey: randomUUID(),
      },
    });
    expect((await postPayout("SOURCE-CHANGE-1")).status).toBe(201);

    const newPackageId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO packages (id, name, type, description, price, duration_days, departure_date, return_date, capacity, max_capacity, status, is_active)
       VALUES ($1, 'Upgraded Umrah', 'umrah', 'Test upgrade', 600000, 14, '2027-03-01', '2027-03-15', 50, 50, 'active', true)`,
      [newPackageId],
    );
    const upgraded = await api(
      `/admin/bookings/${original.bookingId}/upgrade-package`,
      { method: "POST", user: "clerk-super", body: { newPackageId } },
    );
    expect(upgraded.status, JSON.stringify(upgraded.json)).toBe(200);
    const refreshed = await list();
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.records).toHaveLength(1);
    expect(refreshed.json.records[0]).toMatchObject({
      id: original.id,
      sourceCommissionId: null,
      commissionAmount: 50000,
      amountPaid: 10000,
      availableToPay: 0,
    });
    const blocked = await postPayout("SOURCE-CHANGE-2");
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe("COMMISSION_SOURCE_CHANGED");
  });
});
