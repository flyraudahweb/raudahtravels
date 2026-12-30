import { trackTestPool } from "./helpers/test-pool";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID, createHmac } from "node:crypto";
import express from "express";
import EmbeddedPostgres from "embedded-postgres";

const mocks = vi.hoisted(() => ({ extract: vi.fn(), send: vi.fn(), upload: vi.fn(), delete: vi.fn(), list: vi.fn() }));
vi.mock("../src/services/passport/PassportExtractionService", () => ({ extractPassport: mocks.extract, PASSPORT_PROMPT: "test" }));
vi.mock("../src/lib/r2", () => ({ isR2Configured: () => true, uploadToR2: mocks.upload,
  getFromR2: async () => ({ contentType: "image/jpeg", body: { transformToByteArray: async () => new Uint8Array([255, 216, 255, 0]) } }),
  r2Client: { send: (command: any) => command.constructor.name === "DeleteObjectCommand" ? mocks.delete(command) : mocks.list(command) }, BUCKET_NAME: "test" }));
vi.mock("@clerk/express", async (importOriginal) => ({ ...await importOriginal<typeof import("@clerk/express")>(), getAuth: (req: any) => ({ userId: req.headers["x-test-user"] }) }));
vi.mock("../src/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

let pg: EmbeddedPostgres;
let directory: string;
let dbModule: typeof import("@workspace/db");
let queue: typeof import("../src/services/channels/ChannelQueue");
let transaction: typeof import("../src/services/registration/database");
let conversation: typeof import("../src/services/registration/ConversationService");
let duplicate: typeof import("../src/services/registration/DuplicateDetectionService");
let app: ReturnType<typeof express>;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let baseUrl: string;
let staffId: string;
let packageId: string;
let sequence = 0;
// These truncated JPEG markers represent known passport fixtures only.
vi.mock("../src/services/payments/slipReader", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/services/payments/slipReader")>();
  return { ...actual, inspectMedia: (bytes: Buffer) =>
    bytes.length <= 8 && ['ffd8ff00'].includes(bytes.toString("hex"))
      ? Promise.resolve(null) : actual.inspectMedia(bytes) };
});

const jpg = Buffer.from([255, 216, 255, 0]).toString("base64");

let closeTestPool: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => { const n = (socket.address() as any).port; socket.close(() => resolve(n)); });
  });
  directory = await mkdtemp(path.join(tmpdir(), "raudah-registration-test-"));
  pg = new EmbeddedPostgres({ databaseDir: path.join(directory, "postgres"), port, user: "postgres", password: "test-only",
    persistent: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], postgresFlags: ["-h", "127.0.0.1"], onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("registration_test");
  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/registration_test`;
  process.env.AI_REGISTRATION_ENABLED = "true";
  process.env.SETTINGS_ENCRYPTION_KEY = "12".repeat(32);
  process.env.WHATSAPP_VERIFY_TOKEN = "test-verify"; process.env.WHATSAPP_ACCESS_TOKEN = "test"; process.env.WHATSAPP_APP_SECRET = "test-secret";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123456"; process.env.WHATSAPP_REVIEW_TEMPLATE = "test_review";
  process.env.TELEGRAM_BOT_TOKEN = "test"; process.env.TELEGRAM_WEBHOOK_SECRET = "test-secret";
  dbModule = await import("@workspace/db");
  closeTestPool = trackTestPool(dbModule.pool);
  const root = path.resolve(process.cwd(), "../..");
  const schema = execFileSync(process.execPath, [path.join(root, "lib/db/node_modules/drizzle-kit/bin.cjs"), "export", "--config=./drizzle.config.ts"],
    { cwd: path.join(root, "lib/db"), env: { ...process.env }, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
  await dbModule.pool.query(schema);
  // Exercise the actual additive migrations against a base application schema.
  await dbModule.pool.query("DROP TABLE IF EXISTS ai_channel_link_codes, ai_channel_links, ai_registration_jobs, ai_registration_audit, ai_registration_messages, ai_registration_submissions, ai_registration_sessions CASCADE");
  await dbModule.pool.query("DROP TYPE ai_channel, ai_session_status, ai_session_step, ai_duplicate_status, ai_extraction_provider, ai_submission_status, ai_message_direction, ai_message_type CASCADE");
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0007_ai_registration.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0008_ai_registration_reliability.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0031_ai_channel_links.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0032_channel_desk_and_dept_collab.sql"), "utf8"));
  queue = await import("../src/services/channels/ChannelQueue");
  transaction = await import("../src/services/registration/database");
  conversation = await import("../src/services/registration/ConversationService");
  duplicate = await import("../src/services/registration/DuplicateDetectionService");
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0033_package_followups.sql"), "utf8"));
  const { WhatsAppAdapter } = await import("../src/services/channels/WhatsAppAdapter");
  const { TelegramAdapter } = await import("../src/services/channels/TelegramAdapter");
  vi.spyOn(WhatsAppAdapter, "sendReply").mockImplementation(mocks.send);
  vi.spyOn(TelegramAdapter, "sendReply").mockImplementation(mocks.send);
  vi.spyOn(TelegramAdapter, "fetchMedia").mockResolvedValue({ base64: jpg, mimeType: "image/jpeg" });
  app = express();
  app.use(express.json({ verify: (req, _res, buffer) => { (req as any).rawBody = buffer; } }));
  app.use((req, _res, next) => { req.log = { error: vi.fn() } as any; next(); });
  app.use("/api", (await import("../src/routes/index")).default);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/api`;
}, 120000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeTestPool?.();
  if (pg) await pg.stop();
  if (directory && path.dirname(directory) === tmpdir() && path.basename(directory).startsWith("raudah-registration-test-")) await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
});

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.list.mockResolvedValue({ Contents: [] });
  const tables = await dbModule.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  await dbModule.pool.query(`TRUNCATE ${tables.rows.map((r) => `"${r.tablename}"`).join(",")} CASCADE`);
  staffId = randomUUID(); packageId = randomUUID();
  await dbModule.pool.query("INSERT INTO profiles(id,clerk_user_id,email,full_name,role) VALUES ($1,'test-admin','admin@test.invalid','Test Admin','admin')", [staffId]);
  await dbModule.pool.query(`INSERT INTO packages(id,name,type,description,price,duration_days,departure_date,return_date,capacity,max_capacity,status,is_active)
    VALUES ($1,'Test Umrah','umrah','test',100000,7,'2027-01-01','2027-01-08',10,10,'active',true)`, [packageId]);
  mocks.extract.mockResolvedValue({ ok: true, provider: "gemini", fallbackTriggered: false, data: {
    isAcceptableQuality: true, rejectionReason: "", firstName: "Test", lastName: "Pilgrim", documentNumber: "A12345678",
    nationality: "NIGERIAN", dateOfBirth: "1990-01-01", sex: "M", dateOfIssue: "2025-01-01", dateOfExpiry: "2030-01-01",
  } });
});

async function api(endpoint: string, method = "GET", body?: unknown, user = "test-admin") {
  return fetch(baseUrl + endpoint, { method, headers: { "Content-Type": "application/json", "x-test-user": user }, body: body ? JSON.stringify(body) : undefined });
}
async function turn(text: string, type: "text" | "image" = "text", sender = "100") {
  await queue.enqueueInbound([{ channel: "telegram", channelUserId: sender, channelMessageId: String(++sequence), type,
    text, ...(type === "image" ? { mediaBase64: jpg } : {}) }]);
  for (let i = 0; i < 10 && await queue.processNextJob(); i++);
}
async function submission(manual = false) {
  if (manual) mocks.extract.mockResolvedValue({ ok: false, fallbackTriggered: true, error: { status: 503, message: "offline" } });
  await turn("/start"); await turn("Test Pilgrim"); await turn("08031234567"); await turn(packageId);
  await turn("", "image"); await turn("confirm");
  return (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows[0];
}

describe("production registration workflow on real PostgreSQL", () => {
  it("uses the configured expiry for new intake sessions", async () => {
    expect((await api("/admin/registration-settings", "PUT", { enabled: false, sessionTtlHours: 72 })).status).toBe(200);
    const { handleInboundMessage } = await import("../src/services/registration/RegistrationAgentService");
    const result = await transaction.registrationTransaction(() => handleInboundMessage({ channel: "telegram", channelUserId: "ttl-test", channelMessageId: String(++sequence), type: "text", text: "/start" }));
    expect(result.session.expiresAt!.getTime() - Date.now()).toBeGreaterThan(71 * 3600000);
  });
  it("encrypts admin credentials, masks reads and preserves blank secrets on partial updates", async () => {
    const saved = await api("/admin/registration-settings", "PUT", { enabled: false, telegramBotToken: "rotated-bot-token", telegramWebhookSecret: "rotated-webhook", sessionTtlHours: 72 });
    expect(saved.status).toBe(200);
    const safe = await saved.json();
    expect(safe.telegramBotToken).toBe(""); expect(safe.telegramBotTokenSet).toBe(true);
    const stored = (await dbModule.pool.query("SELECT value FROM site_settings WHERE key='ai_registration_config'")).rows[0].value;
    expect(stored.telegramBotToken).toMatch(/^enc:v1:/);
    expect(JSON.stringify(stored)).not.toContain("rotated-bot-token");
    expect((await api("/admin/settings").then(r => r.json())).settings.ai_registration_config).toBeUndefined();
    const updated = await api("/admin/registration-settings", "PUT", { telegramBotToken: "", rateLimitPerMin: 30 });
    expect(updated.status).toBe(200);
    const { getRegistrationConfig } = await import("../src/services/registration/config");
    const config = await getRegistrationConfig();
    expect(config.enabled).toBe(false); expect(config.sessionTtlHours).toBe(72);
    expect(config.telegramBotToken).toBe("rotated-bot-token"); expect(config.rateLimitPerMin).toBe(30);
  });
  it("applies webhook secret rotation and enabling without a process restart", async () => {
    const rotation = await api("/admin/registration-settings", "PUT", { telegramWebhookSecret: "new-secret", enabled: true });
    expect(rotation.status, rotation.ok ? undefined : (await rotation.json()).error).toBe(200);
    const body = { update_id: ++sequence, message: { message_id: sequence, chat: { id: 800, type: "private" }, text: "/start" } };
    const webhook = (secret: string) => fetch(`${baseUrl}/telegram/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(body) });
    expect((await webhook("test-secret")).status).toBe(401);
    expect((await webhook("new-secret")).status).toBe(200);
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE channel_user_id='800'")).rows).toHaveLength(1);
    expect((await api("/admin/registration-settings", "PUT", { enabled: false })).status).toBe(200);
    await webhook("new-secret");
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE channel_user_id='800'")).rows).toHaveLength(1);
  });
  it("encrypts storage credentials and prevents moving the location of existing documents", async () => {
    expect((await api("/admin/registration-settings", "PUT", { enabled: false, r2AccountId: "a".repeat(32), r2AccessKeyId: "storage-id", r2SecretAccessKey: "storage-secret" })).status).toBe(200);
    expect((await api("/admin/registration-settings", "PUT", { r2BucketName: "different-bucket" })).status).toBe(400);
    expect((await api("/admin/registration-settings", "PUT", { r2SecretAccessKey: "rotated-storage-secret" })).status).toBe(200);
    const { getRegistrationConfig } = await import("../src/services/registration/config");
    expect((await getRegistrationConfig()).r2SecretAccessKey).toBe("rotated-storage-secret");
    const safe = await api("/admin/registration-settings").then(r => r.json());
    expect(safe.r2SecretAccessKey).toBe(""); expect(safe.r2SecretAccessKeySet).toBe(true);
  });
  it("protects registration secrets from staff, generic writes, invalid config and lost encryption keys", async () => {
    expect((await api("/admin/settings/ai_registration_config", "PUT", { value: {} })).status).toBe(400);
    expect((await api("/admin/registration-settings", "PUT", { rateLimitPerMin: 999 })).status).toBe(400);
    expect((await api("/admin/registration-settings", "PUT", { unknown: "field" })).status).toBe(400);
    const key = process.env.SETTINGS_ENCRYPTION_KEY;
    delete process.env.SETTINGS_ENCRYPTION_KEY;
    try { expect((await api("/admin/registration-settings", "PUT", { telegramBotToken: "replacement" })).status).toBe(400); }
    finally { process.env.SETTINGS_ENCRYPTION_KEY = key; }
    expect((await dbModule.pool.query("SELECT * FROM site_settings WHERE key='ai_registration_config'")).rows).toHaveLength(0);
    await dbModule.pool.query("UPDATE profiles SET role='staff'");
    expect((await api("/admin/registration-settings")).status).toBe(403);
    expect((await api("/admin/registration-settings", "PUT", {})).status).toBe(403);
    expect((await api("/admin/settings/gemini_api_key", "PUT", { value: "replacement" })).status).toBe(403);
  });
  it("registers a bulk group as separate confirmed drafts and independently approved bookings", async () => {
    await turn("/bulk 2"); await turn("Test Pilgrim"); await turn("08031234567"); await turn(packageId);
    await turn("", "image"); await turn("confirm");
    let rows = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions ORDER BY created_at")).rows;
    expect(rows).toHaveLength(1); expect(rows[0].status).toBe("pending_review");
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status='collecting'")).rows).toHaveLength(1);
    mocks.extract.mockResolvedValue({ ok: true, provider: "gemini", fallbackTriggered: false, data: {
      isAcceptableQuality: true, firstName: "Jane", lastName: "Pilgrim", documentNumber: "B12345678", nationality: "NIGERIAN",
      dateOfBirth: "1991-01-01", sex: "F", dateOfExpiry: "2030-01-01", dateOfIssue: "2025-01-01", rejectionReason: "",
    } });
    await turn("Jane Pilgrim"); await turn("", "image"); await turn("confirm");
    rows = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions ORDER BY created_at")).rows;
    expect(rows).toHaveLength(2);
    expect(rows[1].snapshot).toMatchObject({ fullName: "Jane Pilgrim", phone: "08031234567", packageId, bulkIndex: 2, bulkSize: 2, bulkId: rows[0].snapshot.bulkId });
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status='collecting'")).rows).toHaveLength(0);
    // The fixture uses the same image bytes twice; staff must explicitly
    // override that duplicate warning, just as for any real repeated passport.
    expect((await api(`/admin/ai-registrations/${rows[0].id}/approve`, "POST", { duplicateOverrideReason: "Synthetic test image used for both fixtures" })).status).toBe(200);
    expect((await api(`/admin/ai-registrations/${rows[1].id}/approve`, "POST", { duplicateOverrideReason: "Synthetic test image used for both fixtures" })).status).toBe(200);
    expect((await dbModule.pool.query("SELECT DISTINCT ai_session_id FROM bookings")).rows).toHaveLength(2);
    expect((await dbModule.pool.query("SELECT DISTINCT batch_id FROM bookings")).rows).toEqual([{ batch_id: rows[0].snapshot.bulkId }]);
  });
  it("limits bulk group size and stops intake on cancellation without losing submitted pilgrims", async () => {
    await turn("/bulk 21");
    expect((await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions")).rows[0].collected_data.bulkId).toBeUndefined();
    await turn("/bulk 3"); await turn("Test Pilgrim"); await turn("08031234567"); await turn(packageId); await turn("", "image"); await turn("confirm");
    await turn("/cancel");
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows).toHaveLength(1);
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status='collecting'")).rows).toHaveLength(0);
    await turn("/start");
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status='collecting'")).rows).toHaveLength(1);
  });
  it("resumes the current group pilgrim instead of returning an older pending draft", async () => {
    await turn("/bulk 2"); await turn("Test Pilgrim"); await turn("08031234567"); await turn(packageId); await turn("", "image"); await turn("confirm");
    const child = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status='collecting'")).rows[0];
    await dbModule.pool.query("UPDATE ai_registration_sessions SET expires_at=(now() AT TIME ZONE 'UTC')-interval '1 minute' WHERE id=$1", [child.id]);
    await turn("hello"); await turn("resume"); await turn("Jane Pilgrim");
    const updated = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE id=$1", [child.id])).rows[0];
    expect(updated.status).toBe("collecting"); expect(updated.collected_data).toMatchObject({ bulkIndex: 2, fullName: "Jane Pilgrim", phone: "08031234567" });
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows).toHaveLength(1);
  });
  it("applies reliability migrations repeatedly without changing existing data", async () => {
    const { migrateAiRegistration } = await import("../scripts/migrate-ai-registration.mjs");
    const client = await dbModule.pool.connect();
    try { await migrateAiRegistration(client); await migrateAiRegistration(client); }
    finally { client.release(); }
    expect((await dbModule.pool.query("SELECT id FROM profiles")).rows).toHaveLength(1);
  });
  it("preserves the order of messages batched in one webhook", async () => {
    await queue.enqueueInbound(["Test Pilgrim", "08031234567", packageId].map((text) => ({ channel: "telegram" as const,
      channelUserId: "100", channelMessageId: String(++sequence), type: "text" as const, text })));
    for (let i = 0; i < 10 && await queue.processNextJob(); i++);
    const session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows[0];
    expect(session.collected_data).toEqual({ fullName: "Test Pilgrim", phone: "08031234567", packageId });
  });
  it("rolls back failed processing and resumes from the durable job after a retry", async () => {
    mocks.upload.mockRejectedValueOnce(new Error("Storage offline"));
    await queue.enqueueInbound([{ channel: "telegram", channelUserId: "100", channelMessageId: String(++sequence), type: "image", mediaBase64: jpg }]);
    await queue.processNextJob();
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows).toHaveLength(0);
    expect((await dbModule.pool.query("SELECT attempts FROM ai_registration_jobs")).rows[0].attempts).toBe(1);
    await dbModule.pool.query("UPDATE ai_registration_jobs SET available_at=now()");
    await queue.processNextJob();
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows).toHaveLength(1);
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_messages WHERE direction='inbound'")).rows).toHaveLength(1);
  });
  it("denies staff without a grant and allows staff after a grant", async () => {
    await dbModule.pool.query("UPDATE profiles SET role='staff'");
    expect((await api("/admin/ai-registrations")).status).toBe(403);
    expect((await api(`/admin/staff/${staffId}/permissions`, "PUT", { permissions: ["ai_registrations"] })).status).toBe(403);
    expect((await api(`/admin/staff/${staffId}/role`, "PUT", { role: "admin" })).status).toBe(403);
    expect((await api(`/admin/users/${staffId}/role`, "PUT", { role: "admin" })).status).toBe(403);
    await dbModule.pool.query("INSERT INTO staff_permissions(id,user_id,permission) VALUES ($1,$2,'ai_registrations')", [randomUUID(), staffId]);
    expect((await api("/admin/ai-registrations")).status).toBe(200);
  });
  it("filters by collected name and rejects invalid list filters", async () => {
    await submission();
    const response = await api("/admin/ai-registrations?q=Test%20Pilgrim&channel=telegram");
    expect((await response.json()).total).toBe(1);
    expect((await api("/admin/ai-registrations?status=invalid")).status).toBe(400);
  });
  it("retries outbound messages durably and records the transcript after success", async () => {
    await turn("/start");
    await queue.enqueueReply("telegram", "100", { text: "Test retry" }, "test-retry", (await dbModule.pool.query("SELECT id FROM ai_registration_sessions")).rows[0].id);
    mocks.send.mockRejectedValueOnce(new Error("Network unavailable"));
    await queue.processNextJob();
    expect((await dbModule.pool.query("SELECT status FROM ai_registration_jobs WHERE dedupe_key='test-retry'")).rows[0].status).toBe("pending");
    await dbModule.pool.query("UPDATE ai_registration_jobs SET available_at=now()");
    await queue.processNextJob();
    expect((await dbModule.pool.query("SELECT status FROM ai_registration_jobs WHERE dedupe_key='test-retry'")).rows[0].status).toBe("completed");
  });
  it("rejects edits and extraction retries once the review is final", async () => {
    const row = await submission(); await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {});
    expect((await api(`/admin/ai-registrations/${row.id}`, "PUT", { fullName: "Changed Name" })).status).toBe(409);
    expect((await api(`/admin/ai-registrations/${row.id}/retry-extraction`, "POST", {})).status).toBe(409);
  });
  it("rejects invalid state transitions", async () => {
    await turn("/start");
    const id = (await dbModule.pool.query("SELECT id FROM ai_registration_sessions")).rows[0].id;
    await expect(transaction.registrationTransaction(() => conversation.transitionStatus(id, "approved"))).rejects.toThrow("Invalid registration state transition");
  });
  it("blocks later messages behind a failed job until staff skip it", async () => {
    await queue.enqueueInbound(["Test Pilgrim", "08031234567"].map((text) => ({ channel: "telegram" as const, channelUserId: "100",
      channelMessageId: String(++sequence), type: "text" as const, text })));
    const id = (await dbModule.pool.query("UPDATE ai_registration_jobs SET status='failed' WHERE sequence=(SELECT min(sequence) FROM ai_registration_jobs) RETURNING id")).rows[0].id;
    expect(await queue.processNextJob()).toBe(false);
    expect((await api(`/admin/ai-registrations/jobs/${id}/skip`, "POST", { reason: "Discarded invalid message" })).status).toBe(200);
    expect(await queue.processNextJob()).toBe(true);
  });
  it("keeps the existing passport-extraction response contract", async () => {
    const response = await api("/passport/extract", "POST", { imageBase64: jpg, mimeType: "image/jpeg" });
    expect(response.status).toBe(200);
    expect((await response.json()).documentNumber).toBe("A12345678");
  });
  it("does not create a booking before review; approval creates booking, visa, capacity and metadata", async () => {
    const row = await submission();
    expect(row.status).toBe("pending_review");
    expect((await dbModule.pool.query("SELECT * FROM bookings")).rows).toHaveLength(0);
    const result = await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {});
    expect(result.status).toBe(200);
    const { booking } = await result.json();
    expect(booking.source).toBe("telegram_ai"); expect(booking.reviewStatus).toBe("approved");
    expect((await dbModule.pool.query("SELECT current_bookings FROM packages")).rows[0].current_bookings).toBe(1);
    expect((await dbModule.pool.query("SELECT * FROM visa_applications WHERE booking_id=$1", [booking.id])).rows).toHaveLength(1);
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE dedupe_key=$1", [`review:${row.id}:approved`])).rows).toHaveLength(1);
  });
  it("serializes concurrent approvals so only one booking is created", async () => {
    const row = await submission();
    const responses = await Promise.all([api(`/admin/ai-registrations/${row.id}/approve`, "POST", {}), api(`/admin/ai-registrations/${row.id}/approve`, "POST", {})]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await dbModule.pool.query("SELECT * FROM bookings")).rows).toHaveLength(1);
  });
  it("rolls back booking and capacity if updating the review record fails", async () => {
    const row = await submission();
    await dbModule.pool.query(`CREATE FUNCTION fail_review() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test rollback'; END $$;
      CREATE TRIGGER fail_review BEFORE UPDATE ON ai_registration_submissions FOR EACH ROW EXECUTE FUNCTION fail_review()`);
    try {
      expect((await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {})).status).toBe(500);
      expect((await dbModule.pool.query("SELECT * FROM bookings")).rows).toHaveLength(0);
      expect((await dbModule.pool.query("SELECT current_bookings FROM packages")).rows[0].current_bookings).toBe(0);
    } finally { await dbModule.pool.query("DROP TRIGGER fail_review ON ai_registration_submissions; DROP FUNCTION fail_review()"); }
  });
  it("blocks approval of a full package without changing the submission", async () => {
    const row = await submission(); await dbModule.pool.query("UPDATE packages SET current_bookings=capacity");
    expect((await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {})).status).toBe(409);
    expect((await dbModule.pool.query("SELECT status FROM ai_registration_submissions")).rows[0].status).toBe("pending_review");
  });
  it("lets a rejected image go to manual review without an instant booking", async () => {
    await turn("/start"); await turn("Test Pilgrim"); await turn("08031234567"); await turn(packageId);
    mocks.extract.mockResolvedValueOnce({ok:true, data:{isAcceptableQuality:false,rejectionReason:"Glare"}});
    await turn("", "image");
    await turn("/manual_review");
    await turn("instant_book");
    const session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows[0];
    expect(session.current_step).toBe("awaiting_confirmation");
    expect(session.collected_data.manualReview).toBe(true);
    await turn("confirm");
    expect((await dbModule.pool.query("SELECT status FROM ai_registration_submissions")).rows[0].status).toBe("pending_review");
    expect((await dbModule.pool.query("SELECT id FROM bookings")).rowCount).toBe(0);
  });
  it("keeps the new image for review without reusing the old passport after a provider exception", async () => {
    await turn("/start"); await turn("Test Pilgrim"); await turn("08031234567"); await turn(packageId);
    await turn("", "image");
    mocks.extract.mockRejectedValueOnce(new Error("timeout"));
    await turn("", "image");
    const session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows[0];
    expect(session.collected_data).toMatchObject({manualReview:true, packageId, confirmed:false});
    expect(session.collected_data.passportNumber).toBeUndefined();
    expect(session.extraction_result).toBeNull();
  });
  it("supports failed extraction through manual review, with required-field validation", async () => {
    const row = await submission(true); expect(row.extraction_provider).toBeNull();
    expect((await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {})).status).toBe(400);
    expect((await api(`/admin/ai-registrations/${row.id}/approve`, "POST", { passportNumber: "A12345678", dateOfBirth: "1990-01-01", passportExpiry: "2030-01-01" })).status).toBe(200);
  });
  it("requires duplicate override and recognizes image hashes", async () => {
    const row = await submission();
    await dbModule.pool.query("INSERT INTO ai_registration_sessions(id,channel,channel_user_id,expires_at) VALUES ('other','telegram','other',now()+interval '1 day')");
    await dbModule.pool.query("INSERT INTO ai_registration_submissions(session_id,snapshot,passport_image_hash) VALUES ('other','{}',$1)", [row.passport_image_hash]);
    const result = await duplicate.detectDuplicate({ passportImageHash: row.passport_image_hash, excludeSessionId: row.session_id });
    expect(result.status).toBe("duplicate_confirmed");
    expect((await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {})).status).toBe(409);
    expect((await api(`/admin/ai-registrations/${row.id}/approve`, "POST", { duplicateOverrideReason: "Reviewed identity in person" })).status).toBe(200);
  });
  it("persists webhooks before ack and deduplicates repeated delivery", async () => {
    const payload = { update_id: ++sequence, message: { message_id: 1, chat: { id: 100, type: "private" }, text: "/start" } };
    const send = () => fetch(baseUrl + "/telegram/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test-secret" }, body: JSON.stringify(payload) });
    expect((await send()).status).toBe(200); expect((await send()).status).toBe(200);
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_jobs")).rows).toHaveLength(1);
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows).toHaveLength(0);
    await queue.processNextJob();
    expect((await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows).toHaveLength(1);
  });
  it("rejects unauthenticated review and invalid channel signatures", async () => {
    expect((await api("/admin/ai-registrations", "GET", undefined, "")).status).toBe(401);
    expect((await api("/telegram/webhook", "POST", { update_id: 1 })).status).toBe(401);
    const raw = JSON.stringify({ entry: [] });
    const signed = createHmac("sha256", "test-secret").update(raw).digest("hex");
    expect((await fetch(baseUrl + "/whatsapp/webhook", { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${signed}` }, body: raw })).status).toBe(200);
    expect((await api("/whatsapp/webhook", "POST", { entry: [] })).status).toBe(401);
  });
  it("routes stats correctly, retries Mistral and saves extracted fields", async () => {
    expect((await api("/admin/ai-registrations/stats")).status).toBe(200);
    const row = await submission(true);
    await dbModule.pool.query("UPDATE ai_registration_submissions SET review_data=$1 WHERE id=$2", [{fullName:"Corrected Name"}, row.id]);
    mocks.extract.mockResolvedValue({ ok: true, provider: "mistral", data: { isAcceptableQuality: true, firstName: "Updated", lastName: "Pilgrim", documentNumber: "B99999999", dateOfBirth: "1990-01-01", dateOfExpiry: "2030-01-01" } });
    expect((await api(`/admin/ai-registrations/${row.id}/retry-extraction`, "POST", {})).status).toBe(200);
    expect(mocks.extract.mock.calls.at(-1)?.[2]).toEqual({ forceProvider: "mistral" });
    expect((await dbModule.pool.query("SELECT review_data FROM ai_registration_submissions")).rows[0].review_data.passportNumber).toBe("B99999999");
    expect((await dbModule.pool.query("SELECT review_data FROM ai_registration_submissions")).rows[0].review_data.fullName).toBe("Corrected Name");
  });
  it("resumes an expired session and accepts corrections without losing data", async () => {
    await turn("Test Pilgrim");
    await dbModule.pool.query("UPDATE ai_registration_sessions SET expires_at=(now() AT TIME ZONE 'UTC')-interval '1 hour'");
    await transaction.registrationTransaction(() => conversation.expireStaleSessions());
    await turn("resume"); await turn("phone: 08031234567");
    const rows = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions")).rows;
    expect(rows).toHaveLength(1); expect(rows[0].status).toBe("collecting"); expect(rows[0].collected_data.fullName).toBe("Test Pilgrim");
  });
  it("purges only rejected or expired media older than 30 days", async () => {
    const row = await submission();
    await api(`/admin/ai-registrations/${row.id}/reject`, "POST", { reason: "Test rejection" });
    expect((await api("/admin/ai-registrations/purge", "POST", {})).status).toBe(200); expect(mocks.delete).not.toHaveBeenCalled();
    await dbModule.pool.query("UPDATE ai_registration_sessions SET updated_at=now()-interval '31 days'");
    await api("/admin/ai-registrations/purge", "POST", {});
    expect(mocks.delete).toHaveBeenCalledOnce();
    expect((await dbModule.pool.query("SELECT passport_image_r2_key FROM ai_registration_submissions")).rows[0].passport_image_r2_key).toBeNull();
  });
  it("cleans abandoned uploads after 30 days while preserving approved passports", async () => {
    const row = await submission();
    await api(`/admin/ai-registrations/${row.id}/approve`, "POST", {});
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    mocks.list.mockResolvedValue({ Contents: [{ Key: row.passport_image_r2_key, LastModified: old }, { Key: "passports/ai/telegram/orphan.image", LastModified: old }] });
    await api("/admin/ai-registrations/purge", "POST", {});
    expect(mocks.delete).toHaveBeenCalledOnce();
    expect(mocks.delete.mock.calls[0][0].input.Key).toBe("passports/ai/telegram/orphan.image");
  });
  it("allows starting unlimited new registrations while an earlier submission is pending review", async () => {
    const first = await submission();
    expect(first.status).toBe("pending_review");
    await turn("/start");
    const activeSessions = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status = 'collecting'")).rows;
    expect(activeSessions).toHaveLength(1);
    expect(activeSessions[0].id).not.toBe(first.session_id);
    mocks.extract.mockResolvedValue({ ok: true, provider: "gemini", fallbackTriggered: false, data: {
      isAcceptableQuality: true, rejectionReason: "", firstName: "Second", lastName: "Pilgrim", documentNumber: "C12345678",
      nationality: "NIGERIAN", dateOfBirth: "1992-01-01", sex: "M", dateOfIssue: "2025-01-01", dateOfExpiry: "2030-01-01",
    } });
    await turn("Second Pilgrim"); await turn("08098765432"); await turn(packageId); await turn("", "image"); await turn("confirm");
    const rows = (await dbModule.pool.query("SELECT status, snapshot FROM ai_registration_submissions ORDER BY created_at")).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe("pending_review");
    expect(rows[1].status).toBe("pending_review");
    expect(rows[1].snapshot.fullName).toBe("Second Pilgrim");
  });
  it("answers company and package questions like a live agent without losing registration progress", async () => {
    await dbModule.pool.query(
      "INSERT INTO site_settings (key, value) VALUES ('contact_info', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify({ address: "Raudah Building, Zungeru Road, Kano", phone: "08034803504", email: "info@flyraudah.com.ng" })],
    );
    await turn("What packages do you have and how much?");
    expect(mocks.send.mock.calls.at(-1)?.[1]?.text).toContain("Test Umrah");
    await turn("Where is your office located?");
    expect(mocks.send.mock.calls.at(-1)?.[1]?.text).toContain("Raudah Building, Zungeru Road, Kano");
    // User can still register seamlessly right after asking questions
    await turn("Ibrahim Musa");
    await turn("How do payments work?");
    expect(mocks.send.mock.calls.at(-1)?.[1]?.text).toMatch(/Paystack/i);
    const sessionRow = (await dbModule.pool.query("SELECT current_step, collected_data FROM ai_registration_sessions WHERE status = 'collecting'")).rows[0];
    expect(sessionRow.collected_data).toMatchObject({ fullName: "Ibrahim Musa" });
    expect(sessionRow.current_step).toBe("awaiting_contact");
  });
  it("supports single registration button and custom group size selection", async () => {
    // 1. /new offers both 1 Pilgrim (Single) and Group (2-20 / Custom)
    await turn("/new");
    const newReply = mocks.send.mock.calls.at(-1)?.[1];
    expect(newReply?.buttons?.some((b: any) => b.id === "/single")).toBe(true);
    expect(newReply?.buttons?.some((b: any) => b.id === "/bulk")).toBe(true);

    // 2. /bulk offers 1 Pilgrim + 2/3/5 + Custom Number
    await turn("/bulk");
    const bulkReply = mocks.send.mock.calls.at(-1)?.[1];
    expect(bulkReply?.buttons?.some((b: any) => b.id === "/single")).toBe(true);
    expect(bulkReply?.buttons?.some((b: any) => b.id === "/bulk_custom")).toBe(true);

    // 3. Tapping Custom and replying "4" starts a 4-pilgrim group
    await turn("/bulk_custom");
    await turn("25"); // out of range stays on custom prompt
    expect((await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions WHERE status='collecting'")).rows[0].collected_data.bulkId).toBeUndefined();
    await turn("4");
    const active = (await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions WHERE status='collecting'")).rows[0];
    expect(active.collected_data).toMatchObject({ bulkSize: 4, bulkIndex: 1 });
    expect(mocks.send.mock.calls.at(-1)?.[1]?.text).toContain("4 pilgrims");
  });

  it("quotes and charges full child and zero-fare infant fares via chat without expiring free bookings", async () => {
    await dbModule.pool.query(
      "INSERT INTO site_settings(id, key, value) VALUES ($1, 'child_infant_pricing', $2::jsonb)",
      [randomUUID(), JSON.stringify({ childPrice: 65000, infantPrice: 0 })],
    );
    const childDob = new Date(Date.now() - 6 * 365 * 86400000).toISOString().slice(0, 10);
    const infantDob = new Date(Date.now() - 200 * 86400000).toISOString().slice(0, 10);

    // 1. Child (6 years old): quoted Child fare (₦65,000) and booked with pilgrim_type='child', total_price=65000
    mocks.extract.mockResolvedValueOnce({
      ok: true, provider: "gemini", fallbackTriggered: false,
      data: {
        isAcceptableQuality: true, rejectionReason: "", firstName: "Young", lastName: "Child",
        documentNumber: "CH1234567", nationality: "NIGERIAN", dateOfBirth: childDob,
        sex: "M", dateOfIssue: "2025-01-01", dateOfExpiry: "2030-01-01",
      },
    });
    await turn("/start", "text", "child-chat");
    await turn("Young Child", "text", "child-chat");
    await turn("08031234567", "text", "child-chat");
    await turn(packageId, "text", "child-chat");
    await turn("", "image", "child-chat");
    const childSummary = mocks.send.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(childSummary).toContain("₦65,000");
    expect(childSummary).toContain("Child fare");
    await turn("confirm", "text", "child-chat");
    const childSub = (await dbModule.pool.query("SELECT id FROM ai_registration_submissions ORDER BY created_at DESC LIMIT 1")).rows[0];
    expect((await api(`/admin/ai-registrations/${childSub.id}/approve`, "POST", {})).status).toBe(200);
    const childBooking = (await dbModule.pool.query("SELECT pilgrim_type, total_price, capacity_hold_expires_at FROM bookings WHERE passport_number='CH1234567'")).rows[0];
    expect(childBooking.pilgrim_type).toBe("child");
    expect(Number(childBooking.total_price)).toBe(65000);
    expect(childBooking.capacity_hold_expires_at).not.toBeNull();

    // 2. Infant (<2 years old) with ₦0 fare: quoted "₦0 (Infant fare)", not "Price on request", and gets NO unpaid expiry hold
    mocks.extract.mockResolvedValueOnce({
      ok: true, provider: "gemini", fallbackTriggered: false,
      data: {
        isAcceptableQuality: true, rejectionReason: "", firstName: "Baby", lastName: "Infant",
        documentNumber: "IN1234567", nationality: "NIGERIAN", dateOfBirth: infantDob,
        sex: "F", dateOfIssue: "2025-01-01", dateOfExpiry: "2030-01-01",
      },
    });
    await turn("/start", "text", "infant-chat");
    await turn("Baby Infant", "text", "infant-chat");
    await turn("08031234568", "text", "infant-chat");
    await turn(packageId, "text", "infant-chat");
    await turn("", "image", "infant-chat");
    const infantSummary = mocks.send.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(infantSummary).toContain("₦0 (Infant fare)");
    expect(infantSummary).not.toContain("Price on request");
    await turn("confirm", "text", "infant-chat");
    const infantSub = (await dbModule.pool.query("SELECT id FROM ai_registration_submissions ORDER BY created_at DESC LIMIT 1")).rows[0];
    expect((await api(`/admin/ai-registrations/${infantSub.id}/approve`, "POST", { duplicateOverrideReason: "Distinct infant passport fixture" })).status).toBe(200);
    const infantBooking = (await dbModule.pool.query("SELECT pilgrim_type, total_price, capacity_hold_expires_at FROM bookings WHERE passport_number='IN1234567'")).rows[0];
    expect(infantBooking.pilgrim_type).toBe("infant");
    expect(Number(infantBooking.total_price)).toBe(0);
    expect(infantBooking.capacity_hold_expires_at).toBeNull();
  });
});

it("isolates consented callbacks, enforces phone completion and closes booked journeys", async () => {
  vi.stubEnv("PACKAGE_FOLLOWUPS_FROM","2020-01-01T00:00:00Z");
  try {
    const id = randomUUID();
    await dbModule.pool.query("INSERT INTO profiles(id,clerk_user_id,email,full_name,role) VALUES ($1,'member','new@example.test','New','user')", [id]);
    const path="/package-followups";
    expect((await api("/auth/profile","GET",undefined,"member").then(r=>r.json())).needsPhone).toBe(true);
    expect((await api("/auth/profile","PUT",{phone:"123"},"member")).status).toBe(400);
    expect((await api("/auth/profile","PUT",{phone:"08035550001"},"member")).status).toBe(200);
    expect((await api(path,"GET",undefined,"member")).status).toBe(403);
    const progress = (step:number,consent?:boolean)=>api(path+"/progress","POST",{step,packageId:step?packageId:null,consent},"member").then(r=>r.json());
    expect(await progress(1)).toEqual({saved:false});
    expect(await progress(0,true)).toEqual({saved:true});
    await Promise.all([progress(1),progress(3)]);
    const list = ()=>api(path).then(r=>r.json());
    expect((await list()).items).toHaveLength(0);
    await dbModule.pool.query("UPDATE package_followups SET due_at=now()-interval '1 minute'");
    const cases = (await list()).items;
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({phone:null,step:3});
    const claim=()=>api(path+"/"+cases[0].id,"PATCH",{revision:cases[0].revision,action:"claim"});
    expect((await Promise.all([claim(),claim()])).map(r=>r.status).sort()).toEqual([204,409]);
    expect((await list()).items[0].phone).toBe("+2348035550001");
    await dbModule.pool.query("INSERT INTO bookings(id,user_id,package_id,status,total_price) VALUES ($1,$2,$3,'pending',100000)",[randomUUID(),id,packageId]);
    expect((await list()).items).toHaveLength(0);
    const guest={packageId,phone:"+2348035550001",consent:true};
    expect((await api(path+"/callback","POST",{...guest,consent:false})).status).toBe(400);
    for(let i=0;i<2;i++) expect((await api(path+"/callback","POST",guest)).status).toBe(202);
    expect((await list()).items).toHaveLength(1);
    const visitor=(await list()).items[0];
    expect(visitor.visitor).toBe(true);
    const edit=(action:string,revision:number)=>api(path+"/"+visitor.id,"PATCH",{action,revision,note:"Call later"});
    expect((await edit("claim",0)).status).toBe(204);
    expect((await edit("save",1)).status).toBe(204);
    expect((await list()).items[0].note).toBe("Call later");
    expect((await edit("snooze",2)).status).toBe(204);
    expect((await list()).items).toHaveLength(0);
    await dbModule.pool.query("UPDATE package_followups SET due_at=now() WHERE id=$1",[visitor.id]);
    expect((await edit("resolved",3)).status).toBe(204);
    expect((await api(path+"/callback","POST",guest)).status).toBe(202);
    expect((await list()).items[0]).toMatchObject({assigned:false,note:null,revision:5});
    expect((await api(path+"/callback","POST",{...guest,reason:"signup"})).status).toBe(202);
    expect((await list()).items).toHaveLength(2);
    expect((await list()).items.some((row:{step:number})=>row.step===0)).toBe(true);
    expect((await edit("claim",5)).status).toBe(204);
    expect((await edit("declined",6)).status).toBe(204);
    expect((await list()).items).toHaveLength(0);
    expect((await api(path+"/callback","POST",{phone:"+2348035550002",reason:"signup",consent:true})).status).toBe(429);
    const {pruneFollowups}=await import("../src/routes/packageFollowups");
    await dbModule.pool.query("UPDATE package_followups SET activity_at=now()-interval '31 days'");
    await pruneFollowups();
    expect((await dbModule.pool.query("SELECT id FROM package_followups")).rows).toHaveLength(0);
  } finally { vi.unstubAllEnvs(); }
});

it("redacts link suggestions and preserves payment review through bot handback", async () => {
  await turn("@link LINK-ABCD12");
  expect(JSON.stringify((await dbModule.pool.query("SELECT body FROM ai_registration_messages")).rows)).not.toContain("LINK-ABCD12");
  await turn("/payment_help");
  await turn("/bot");
  const review = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions ORDER BY created_at DESC")).rows[0];
  expect(review).toMatchObject({needs_assistance:true,assistance_reason:"payment_review",human_takeover:false});
  await conversation.flagSessionAssistance(review.id,"ocr_failed");
  expect((await conversation.clearSessionAssistance(review.id)).assistanceReason).toBe("payment_review");
  const url = "/admin/ai-registrations/conversations/"+review.id+"/assistance";
  await dbModule.pool.query("UPDATE profiles SET role='staff' WHERE id=$1",[staffId]);
  await dbModule.pool.query("INSERT INTO staff_permissions(id,user_id,permission) VALUES ($1,$2,'ai_registrations')",[randomUUID(),staffId]);
  expect((await api(url,"PATCH",{needsAssistance:false})).status).toBe(403);
  expect((await api(url,"PATCH",{humanTakeover:false})).status).toBe(200);
  await dbModule.pool.query("INSERT INTO staff_permissions(id,user_id,permission) VALUES ($1,$2,'payments')",[randomUUID(),staffId]);
  expect((await api(url,"PATCH",{needsAssistance:false})).status).toBe(200);
  expect((await dbModule.pool.query("SELECT id FROM ai_registration_sessions WHERE needs_assistance")).rows).toHaveLength(0);
});

it("preserves an existing passport when a receipt cannot be decoded", async () => {
  await turn("/start");
  await dbModule.pool.query("UPDATE ai_registration_sessions SET passport_image_r2_key='keep-me'");
  await queue.enqueueInbound([{ channel:"telegram",channelUserId:"100",channelMessageId:String(++sequence),
    type:"image",mediaMimeType:"image/jpeg",mediaBase64:Buffer.from([255,216,255,123,45]).toString("base64") }]);
  while (await queue.processNextJob()) {}
  expect(mocks.extract).not.toHaveBeenCalled();
  expect((await dbModule.pool.query("SELECT passport_image_r2_key FROM ai_registration_sessions")).rows[0].passport_image_r2_key).toBe("keep-me");
});

it("serializes competing group reservations on a shared departure and reports actual seats", async () => {
  const { departureAvailable } = await import("../src/services/registration/departure");
  const { scheduleAvailability } = await import("../src/services/registration/scheduleAvailability");
  const { inventoryLine } = await import("../src/services/payments/holdTiming");
  const id=randomUUID();
  await dbModule.pool.query("INSERT INTO package_dates(id,outbound,return_date,capacity) VALUES ($1,'2099-01-01','2099-01-10',3)",[id]);
  const reserve = () => dbModule.db.transaction(async tx => {
    if (!await departureAvailable(tx,packageId,"umrah",id,2)) return false;
    await tx.insert(dbModule.bookingsTable).values({id:randomUUID(),userId:staffId,packageId,
      packageDateId:id,pilgrimCount:2,totalPrice:"200000",fullName:"Group Test",phone:"08012345678",roomPreference:"Quad"});
    return true;
  });
  expect((await Promise.all([reserve(),reserve()])).filter(Boolean)).toHaveLength(1);
  const date={id,capacity:3};
  const show=await scheduleAvailability(dbModule.db,[date]);
  expect(show({currentBookings:2,capacity:10,status:"active",isActive:true},date)).toMatchObject({placesLeft:1});
  expect(await inventoryLine(dbModule.db,packageId,id)).toContain("departure: 1");
  expect(show({currentBookings:0,capacity:0,status:"active",isActive:true},{id,capacity:0})).toMatchObject({placesLeft:0});
  await dbModule.pool.query("UPDATE package_dates SET capacity=0 WHERE id=$1",[id]);
  expect(await dbModule.db.transaction(tx=>departureAvailable(tx,packageId,"umrah",id))).toBe(false);
});

it("restores a checked selection atomically without sending notifications or disabling foreign keys", async () => {
  const {pool}=dbModule;
  const url="/admin/backup";
  expect((await api(url+"/export","POST",{})).status).toBe(403);
  await pool.query("UPDATE profiles SET role='super_admin' WHERE id=$1",[staffId]);
  await pool.query(await readFile(path.resolve("../../lib/db/drizzle/0035_package_notices.sql"),"utf8"));
  await pool.query("INSERT INTO bookings(id,package_id,reference,total_price) VALUES('b',$1,'SAMPLE',25000)",[packageId]);
  await pool.query("INSERT INTO payments(id,booking_id,method,status,amount) VALUES('t','b','wallet','verified',25000)");
  await pool.query(`INSERT INTO site_settings(id,key,value) VALUES ('s','smtp_pass','"example"')`);
  const response=await api(url+"/export","POST",{tables:["packages","bookings","payments","site_settings"]});
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const snapshot=await response.json();
  expect(snapshot.data.site_settings).toEqual([]);
  const restore=async (file:unknown, preview?:boolean)=>{
    const body=new FormData();
    body.set("mode","upsert");
    if(preview!==undefined) body.set("dryRun",String(preview));
    body.set("file",new Blob([JSON.stringify(file)],{type:"application/json"}),"snapshot.json");
    return fetch(baseUrl+url+"/import",{headers:{"x-test-user":"test-admin"},method:"POST",body});
  };
  await pool.query("DELETE FROM payments; DELETE FROM bookings; UPDATE packages SET name='New name'");
  expect((await (await restore(snapshot)).json()).dryRun).toBe(true);
  expect((await restore({...snapshot,data:{payments:[]}},false)).status).toBe(400);
  await pool.query("ALTER TABLE payments ADD CONSTRAINT test_limit CHECK (amount<100)");
  expect((await restore(snapshot,false)).status).toBe(409);
  expect((await pool.query("SELECT name FROM packages")).rows[0].name).toBe("New name");
  expect((await pool.query("SELECT * FROM bookings")).rowCount).toBe(0);
  await pool.query("ALTER TABLE payments DROP CONSTRAINT test_limit");
  expect((await restore(snapshot,false)).status).toBe(200);
  expect((await pool.query("SELECT amount FROM payments")).rows[0].amount).toBe("25000.00");
  expect((await pool.query("SELECT * FROM package_notices")).rowCount).toBe(0);
  expect((await pool.query("SELECT * FROM pg_trigger WHERE tgname LIKE 'package_notice_%' AND tgenabled='O'")).rowCount).toBe(3);
  expect((await pool.query("SELECT * FROM backup_history WHERE type='import' AND status='completed'")).rowCount).toBe(1);
});

it("queues current package updates only, deduplicates workers and retries failed wallet receipts",async()=>{
  const pool=dbModule.pool;
  const migration=await readFile(path.resolve("../../lib/db/drizzle/0035_package_notices.sql"),"utf8");
  await pool.query(migration);
  await pool.query(migration);
  const {maintainNotices,sendBookingReceipt}=await import("../src/services/payments/packageNotices");
  const email=await import("../src/utils/email");
  const sent=vi.spyOn(email,"sendEmail").mockResolvedValue(true);
  const receipt=vi.spyOn(email,"sendPaymentReceipt").mockResolvedValueOnce(false).mockResolvedValue(true);
  try {
    await pool.query("UPDATE packages SET departure_date='2020-01-01',return_date='2020-01-08'");
    await pool.query("INSERT INTO bookings(id,package_id,reference,email,total_price,capacity_hold_expires_at) VALUES('b',$1,'RDH-test','user@example.org',100000,now()+interval '1 day')",[packageId]);
    await Promise.all([maintainNotices(),maintainNotices()]);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0].subject).toContain("awaiting payment");
    await pool.query(`UPDATE bookings SET status='confirmed',amount_paid=100000 WHERE id='b';
      INSERT INTO payments(id,booking_id,method,amount,status,verified_at) VALUES('p','b','wallet',100000,'verified',now());
      UPDATE payments SET status='verified' WHERE id='p';
      INSERT INTO visa_applications(id,booking_id,status) VALUES('v','b','processing');
      UPDATE visa_applications SET status='approved',ticket_document_url='private' WHERE id='v';
      UPDATE bookings SET ticket_document_url='private' WHERE id='b';`);
    await Promise.all([maintainNotices(),sendBookingReceipt("p","b",100000)]);
    expect(receipt).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(4);
    expect(sent.mock.calls.map(([m])=>m.html).join(" ")).not.toContain("processing");
    await pool.query("UPDATE package_notices SET available_at=now() WHERE kind='receipt'");
    await Promise.all([maintainNotices(),maintainNotices()]);
    expect(receipt).toHaveBeenCalledTimes(2);
    expect(receipt.mock.calls[1][0]).toMatchObject({email:"user@example.org",paymentId:"p",method:"wallet"});
    await pool.query(`INSERT INTO site_settings(key,value) VALUES('email_provider','"resend"') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      UPDATE package_notices SET attempts=4, outcome='failed', finished_at=now() WHERE kind='receipt'`);
    const {notices} = await (await api("/admin/ai-registrations/jobs")).json();
    expect(notices).toMatchObject([{kind:"receipt",reference:"RDH-test",retryable:true}]);
    const url = "/admin/ai-registrations/notices/"+notices[0].id+"/retry";
    const results = await Promise.all([api(url,"POST",{}), api(url,"POST",{})]);
    expect(results.map(r=>r.status).sort()).toEqual([200,409]);
    await Promise.all([maintainNotices(),maintainNotices()]);
    expect(receipt).toHaveBeenCalledTimes(3);
    expect(receipt.mock.calls[2][0].paymentId).toBe("p");
    expect((await api(url,"POST",{})).status).toBe(409);
    await pool.query("UPDATE package_notices SET attempts=4,outcome='failed',created_at=now()-interval '24 hours' WHERE kind='receipt'");
    expect((await api(url,"POST",{})).status).toBe(409);
    await pool.query("UPDATE bookings SET status='cancelled',custom_data=json_build_object('cancelReason','unpaid_24h_expired') WHERE id='b'; UPDATE visa_applications SET status='rejected' WHERE id='v'");
    await maintainNotices();
    expect(sent).toHaveBeenCalledTimes(4);
  } finally {
    sent.mockRestore();
    receipt.mockRestore();
  }
});

it("applies shared departures consistently and keeps package-only exports restricted",async()=>{
 const {pool,db}=dbModule;
 const {stillDeparting}=await import("../src/services/payments/packageNotices");
 await pool.query("INSERT INTO package_dates(id,outbound,return_date,airline,status) VALUES ('shared','2099-03-12','2099-03-19','Egypt Air','open')");
 await pool.query("INSERT INTO bookings(id,package_id,package_date_id,status,reference,total_price,amount_paid,full_name,passport_number,phone,special_requests) VALUES ('b',$1,'shared','confirmed','RDH-test',100,100,'Private Name','Private Passport','Private Phone','Private Notes')",[packageId]);
 expect(await stillDeparting(db,"b","2099-03-12")).toBe(true);
 const slipRenderer=await import("../src/services/payments/bookingSlip");
 const {bookingSlipPdf}=await import("../src/services/payments/bookingSlipData");
 const render=vi.spyOn(slipRenderer,"renderReceipt").mockResolvedValue(Buffer.from("sample"));
 try {
   await pool.query("INSERT INTO payments(id,booking_id,amount,status,method) VALUES ('sample','b',100,'verified','paystack')");
   await bookingSlipPdf("sample",{channel:"whatsapp"});
   await bookingSlipPdf("sample",{channel:"email",bookingId:"b"});
   expect(render).toHaveBeenCalledTimes(2);
   for(const [data] of render.mock.calls) expect(data).toMatchObject({airline:"Egypt Air",departure:"12 Mar 2099",returnDate:"19 Mar 2099"});
 } finally {render.mockRestore()}

 await pool.query("UPDATE package_dates SET status='cancelled' WHERE id='shared'");
 expect(await stillDeparting(db,"b","2099-03-12")).toBe(false);
 await pool.query("UPDATE package_dates SET status='open' WHERE id='shared'");
 const result=await api("/admin/pilgrims?airline=egyptair&departureDateFrom=2099-03-12&departureDateTo=2099-03-12");
 expect(result.status).toBe(200);
 expect((await result.json()).total).toBe(1);
 const url="/admin/packages/"+packageId+"/pilgrims?exportAll=true&filter=passport";
 const full=await api(url);
 expect((await full.json()).pilgrims[0].passportNumber).toBe("Private Passport");
 await pool.query("UPDATE profiles SET role='staff' WHERE id=$1",[staffId]);
 await pool.query("INSERT INTO staff_permissions(id,user_id,permission) VALUES ($1,$2,'packages')",[randomUUID(),staffId]);
 const restricted=await api(url);
 expect(restricted.status).toBe(200);
 const data=await restricted.json();
 expect(data.pilgrims[0]).toMatchObject({hasPassport:true,reference:"RDH-test"});
 expect(JSON.stringify(data)).not.toContain("Private");
 expect(data.pilgrims[0]).not.toHaveProperty("customData");
});

it("validates fallback receipts and escapes email text",async()=>{
 const {pool}=dbModule;
 const {deliverBookingReceipt}=await import("../src/services/payments/bookingReceiptEmail");
 const email=await import("../src/utils/email");
 const {resolveNotificationEmail}=await import("../src/services/payments/packageHolds");
 expect(email.escapeEmailText("<b>A & B</b>")).toBe("&lt;b&gt;A &amp; B&lt;/b&gt;");
 expect(resolveNotificationEmail({email:"first@example.org,second@example.org"} as any,null)).toBeNull();
 const spy=vi.spyOn(email,"sendPaymentReceipt").mockResolvedValue(true);
 try {
  await pool.query("INSERT INTO bookings(id,package_id,status,email,total_price,amount_paid) VALUES ('b',$1,'confirmed','user@example.org',100,100)",[packageId]);
  await pool.query("INSERT INTO payments(id,booking_id,amount,status,method) VALUES ('p','b',100,'pending','wallet')");
  const deliver=()=>deliverBookingReceipt("p","b",999,"wrong");
  await deliver();
  await pool.query("UPDATE payments SET status='verified',checkout_mode='test'");
  await deliver();
  await pool.query("UPDATE payments SET checkout_mode=NULL,is_archived=true");
  await deliver();
  expect(spy).not.toHaveBeenCalled();
  await pool.query("UPDATE payments SET is_archived=false");
  await deliver();
  expect(spy.mock.calls[0][0]).toMatchObject({amount:100,method:"wallet"});
 } finally {spy.mockRestore()}
});

it("rejects revoked or settled delivery and reports duplicate attachment requests",async()=>{
 const {db,pool}=dbModule;
 const {authorizedDelivery}=await import("../src/services/channels/bookingDelivery");
 const {enqueueOutboundJob}=await import("../src/services/payments/channelNotifications");
 await pool.query("INSERT INTO ai_registration_sessions(id,channel,channel_user_id,status,expires_at,collected_data) VALUES ('s','telegram','123','approved',now()+interval '1 day',jsonb_build_object('actorRole','staff','actorProfileId',$1::text))",[staffId]);
 await pool.query("INSERT INTO bookings(id,package_id,status,total_price,registered_by_staff_id,ai_session_id) VALUES ('b',$1,'pending',100,$2,'s')",[packageId,staffId]);
 await pool.query("INSERT INTO payments(id,booking_id,amount,status,method,reference,checkout_url) VALUES ('p','b',100,'pending','paystack','ref','https://example.test/pay')");
 await pool.query("INSERT INTO ai_channel_links(id,channel,channel_user_id,role,profile_id) VALUES ('l','telegram','123','staff',$1)",[staffId]);
 const enqueue=()=>enqueueOutboundJob("telegram","123",{text:"test",delivery:{kind:"checkout",bookingId:"b",amount:100,reference:"ref",url:"https://example.test/pay"}},"paystack_link:b","s",db);
 expect(await enqueue()).toBe(true);
 expect(await enqueue()).toBe(false);
 const message=(await pool.query("select payload from ai_registration_jobs where dedupe_key='paystack_link:b'")).rows[0].payload;
 const valid=()=>authorizedDelivery(db,"telegram","123","s",message);
 expect(await valid()).toBe(true);
 await pool.query("UPDATE payments SET status='verified'");
 expect(await valid()).toBe(false);
 await pool.query("UPDATE payments SET status='pending';DELETE FROM ai_channel_links");
 expect(await valid()).toBe(false);
});
