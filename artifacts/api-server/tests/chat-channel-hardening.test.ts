import { trackTestPool } from "./helpers/test-pool";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { createHmac, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import express from "express";
import EmbeddedPostgres from "embedded-postgres";

const mocks = vi.hoisted(() => ({
  extract: vi.fn(),
  twilioSend: vi.fn(),
  telegramSend: vi.fn(),
  upload: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
  head: vi.fn(),
  r2Configured: true,
  r2BodyFactory: null as null | (() => unknown),
}));

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const JPEG_BYTES_ALT = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x12, 0x45, 0x78]);
const jpg = Buffer.from(JPEG_BYTES).toString("base64");
const jpgAlt = Buffer.from(JPEG_BYTES_ALT).toString("base64");

vi.mock("../src/services/payments/slipReader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/payments/slipReader")>();
  return {
    ...actual,
    inspectMedia: (bytes: Buffer) =>
      bytes.length <= 12 &&
      [JPEG_BYTES, JPEG_BYTES_ALT].some((marker) => bytes.subarray(0, 8).equals(marker))
        ? Promise.resolve(null)
        : actual.inspectMedia(bytes),
  };
});

vi.mock("../src/services/passport/PassportExtractionService", () => ({
  extractPassport: mocks.extract,
  PASSPORT_PROMPT: "test",
}));

vi.mock("../src/lib/r2", () => ({
  isR2Configured: () => mocks.r2Configured,
  uploadToR2: mocks.upload,
  getFromR2: async () => ({
    contentType: "image/jpeg",
    contentLength: JPEG_BYTES.length,
    body: mocks.r2BodyFactory
      ? mocks.r2BodyFactory()
      : { transformToByteArray: async () => JPEG_BYTES },
  }),
  signTravelFile: async (key: string) => `https://storage.invalid/${encodeURIComponent(key)}?sig=mock`,
  r2Client: {
    send: (command: any) => {
      if (command.constructor.name === "DeleteObjectCommand") return mocks.delete(command);
      if (command.constructor.name === "HeadObjectCommand") return mocks.head(command);
      return mocks.list(command);
    },
  },
  BUCKET_NAME: "test",
}));

vi.mock("@clerk/express", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/express")>()),
  getAuth: (req: any) => ({ userId: req.headers["x-test-user"] }),
}));

vi.mock("../src/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const TWILIO_SID = "AC" + "a1b2c3d4".repeat(4);
const TWILIO_TOKEN = "twilio-hardening-secret-token";
const TWILIO_NUMBER = "whatsapp:+14155238886";

let pg: EmbeddedPostgres;
let directory: string;
let dbModule: typeof import("@workspace/db");
let queue: typeof import("../src/services/channels/ChannelQueue");
let twilioMod: typeof import("../src/services/channels/TwilioWhatsAppAdapter");
let metaMod: typeof import("../src/services/channels/WhatsAppAdapter");
let telegramMod: typeof import("../src/services/channels/TelegramAdapter");
let mediaMod: typeof import("../src/services/channels/media");
let templatesMod: typeof import("../src/services/channels/packageTemplates");
let validationMod: typeof import("../src/services/registration/validation");
let chatCommandsMod: typeof import("../src/services/registration/chatCommands");
let identityMod: typeof import("../src/services/registration/ChannelIdentityService");
let duplicateMod: typeof import("../src/services/registration/DuplicateDetectionService");
let retentionMod: typeof import("../src/services/registration/RetentionService");
let deptMod: typeof import("../src/services/registration/DepartmentCollaborationService");
let regServiceMod: typeof import("../src/services/registration/RegistrationService");
let app: ReturnType<typeof express>;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let baseUrl: string;
let originUrl: string;

let adminId: string;
let staffId: string;
let agentProfileId: string;
let agentId: string;
let packageId: string;
let sequence = 0;
let closeTestPool: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const n = (socket.address() as any).port;
      socket.close(() => resolve(n));
    });
  });

  directory = await mkdtemp(path.join(tmpdir(), "raudah-chat-hardening-test-"));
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
  await pg.createDatabase("chat_hardening_test");

  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/chat_hardening_test`;
  process.env.AI_REGISTRATION_ENABLED = "true";
  process.env.SETTINGS_ENCRYPTION_KEY = "56".repeat(32);
  process.env.WHATSAPP_PROVIDER = "twilio";
  process.env.TWILIO_ACCOUNT_SID = TWILIO_SID;
  process.env.TWILIO_AUTH_TOKEN = TWILIO_TOKEN;
  process.env.TWILIO_WHATSAPP_NUMBER = TWILIO_NUMBER;
  process.env.WHATSAPP_ACCESS_TOKEN = "meta-test-token";
  process.env.WHATSAPP_APP_SECRET = "meta-test-secret";
  process.env.WHATSAPP_VERIFY_TOKEN = "meta-verify";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";
  process.env.TELEGRAM_BOT_TOKEN = "123456:hardening-tg-token";
  process.env.TELEGRAM_WEBHOOK_SECRET = "hardening-tg-secret";

  dbModule = await import("@workspace/db");
  closeTestPool = trackTestPool(dbModule.pool);

  const root = path.resolve(process.cwd(), "../..");
  const schema = execFileSync(
    process.execPath,
    [path.join(root, "lib/db/node_modules/drizzle-kit/bin.cjs"), "export", "--config=./drizzle.config.ts"],
    { cwd: path.join(root, "lib/db"), env: { ...process.env }, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
  );
  await dbModule.pool.query(schema);
  await dbModule.pool.query(
    "DROP TABLE IF EXISTS ai_channel_link_codes, ai_channel_links, ai_registration_jobs, ai_registration_audit, ai_registration_messages, ai_registration_submissions, ai_registration_sessions CASCADE",
  );
  await dbModule.pool.query(
    "DROP TYPE ai_channel, ai_session_status, ai_session_step, ai_duplicate_status, ai_extraction_provider, ai_submission_status, ai_message_direction, ai_message_type CASCADE",
  );
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0007_ai_registration.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0008_ai_registration_reliability.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0031_ai_channel_links.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0032_channel_desk_and_dept_collab.sql"), "utf8"));
  await dbModule.pool.query(await readFile(path.join(root, "lib/db/drizzle/0034_channel_capacity.sql"), "utf8"));
  await dbModule.pool.query("CREATE SEQUENCE IF NOT EXISTS bookings_id_number_seq START WITH 2001");

  queue = await import("../src/services/channels/ChannelQueue");
  twilioMod = await import("../src/services/channels/TwilioWhatsAppAdapter");
  metaMod = await import("../src/services/channels/WhatsAppAdapter");
  telegramMod = await import("../src/services/channels/TelegramAdapter");
  mediaMod = await import("../src/services/channels/media");
  templatesMod = await import("../src/services/channels/packageTemplates");
  validationMod = await import("../src/services/registration/validation");
  chatCommandsMod = await import("../src/services/registration/chatCommands");
  identityMod = await import("../src/services/registration/ChannelIdentityService");
  duplicateMod = await import("../src/services/registration/DuplicateDetectionService");
  retentionMod = await import("../src/services/registration/RetentionService");
  deptMod = await import("../src/services/registration/DepartmentCollaborationService");
  regServiceMod = await import("../src/services/registration/RegistrationService");

  app = express();
  app.use(
    express.json({
      verify: (req, _res, buffer) => {
        (req as any).rawBody = buffer;
      },
    }),
  );
  app.use((req, _res, next) => {
    req.log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as any;
    next();
  });
  app.use("/api", (await import("../src/routes/index")).default);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  originUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  baseUrl = `${originUrl}/api`;
  process.env.APP_URL = originUrl;
}, 120000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeTestPool?.();
  await pg?.stop();
  if (
    directory &&
    path.dirname(directory) === tmpdir() &&
    path.basename(directory).startsWith("raudah-chat-hardening-test-")
  ) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  process.env.APP_URL = originUrl;
  mocks.r2Configured = true;
  mocks.r2BodyFactory = null;
  mocks.list.mockResolvedValue({ Contents: [] });
  mocks.head.mockResolvedValue({
    Metadata: { owner: "other-user" },
    ContentType: "image/jpeg",
    ContentLength: 1024,
  });

  const tables = await dbModule.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  await dbModule.pool.query(`TRUNCATE ${tables.rows.map((r) => `"${r.tablename}"`).join(",")} CASCADE`);

  adminId = randomUUID();
  staffId = randomUUID();
  agentProfileId = randomUUID();
  agentId = randomUUID();
  packageId = randomUUID();

  await dbModule.pool.query(
    `INSERT INTO profiles(id, clerk_user_id, email, full_name, phone, role, account_status)
     VALUES
       ($1, 'clerk-admin', 'admin@test.invalid', 'Admin Desk', '08011110000', 'admin', 'active'),
       ($2, 'clerk-staff', 'staff@test.invalid', 'Staff Desk', '08022220000', 'staff', 'active'),
       ($3, 'clerk-agent', 'agent@test.invalid', 'Agent Desk', '08055551234', 'agent', 'active')`,
    [adminId, staffId, agentProfileId],
  );
  await dbModule.pool.query(
    `INSERT INTO agents(id, user_id, business_name, company_name, phone, agent_code, commission_rate, commission_type, status)
     VALUES ($1, $2, 'Arewa Travels', 'Arewa Ltd', '08055551234', 'AGT-100', 5, 'percentage', 'active')`,
    [agentId, agentProfileId],
  );
  await dbModule.pool.query(
    `INSERT INTO packages(id, name, type, description, price, duration_days, departure_date, return_date, capacity, max_capacity, status, is_active)
     VALUES ($1, 'Umrah Hardening', 'umrah', 'Umrah package', 150000, 10, '2027-06-01', '2027-06-11', 20, 20, 'active', true)`,
    [packageId],
  );

  mocks.extract.mockResolvedValue({
    ok: true,
    provider: "gemini",
    fallbackTriggered: false,
    data: {
      isAcceptableQuality: true,
      rejectionReason: "",
      firstName: "Musa",
      lastName: "Ibrahim",
      documentNumber: "A12345678",
      nationality: "NIGERIAN",
      dateOfBirth: "1990-05-15",
      sex: "M",
      dateOfIssue: "2024-01-01",
      dateOfExpiry: "2030-01-01",
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function api(endpoint: string, method = "GET", body?: unknown, user = "clerk-admin") {
  return fetch(baseUrl + endpoint, {
    method,
    headers: { "Content-Type": "application/json", "x-test-user": user },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function drainQueue() {
  for (let i = 0; i < 25 && (await queue.processNextJob()); i++);
}

describe("1. Validation & chatCommands hardening", () => {
  it("requires >= 5 alphanumeric characters for non-empty passportNumber while allowing empty string", () => {
    expect(validationMod.reviewFieldsSchema.safeParse({ passportNumber: "-" }).success).toBe(false);
    expect(validationMod.reviewFieldsSchema.safeParse({ passportNumber: "  -  " }).success).toBe(false);
    expect(validationMod.reviewFieldsSchema.safeParse({ passportNumber: "A-12" }).success).toBe(false);
    expect(validationMod.reviewFieldsSchema.safeParse({ passportNumber: "" }).success).toBe(true);
    expect(validationMod.reviewFieldsSchema.safeParse({ passportNumber: "A1234" }).success).toBe(true);
    expect(validationMod.reviewFieldsSchema.safeParse({ passportNumber: "A 1234-5678" }).success).toBe(true);
  });

  it("blocks bare cancel/unlink/logout/direct in freeText modals without leading slash", () => {
    for (const word of ["cancel", "unlink", "logout", "direct"]) {
      const res = chatCommandsMod.interpretCommand(word, { freeText: true, staff: true });
      expect(res.hint).toContain(`Did you mean /${word}?`);
      expect(res.command).toBe(word);
    }
    // Multi-word free-text notes remain untouched
    expect(chatCommandsMod.interpretCommand("cancel wheelchair request", { freeText: true })).toEqual({
      command: "cancel wheelchair request",
    });
    // Explicit leading slash still executes
    expect(chatCommandsMod.interpretCommand("/cancel", { freeText: true })).toEqual({
      command: "/cancel",
    });
  });
});

describe("2. Adapters & template pagination hardening", () => {
  it("throws UnsupportedMediaError on permanent 400/404/410 media errors and Telegram >8MB file_size", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Telegram getFile 400 (file too big)
    fetchMock.mockResolvedValueOnce(new Response("Bad Request: file is too big", { status: 400 }));
    await expect(telegramMod.TelegramAdapter.fetchMedia({ mediaId: "big-file" })).rejects.toBeInstanceOf(
      mediaMod.UnsupportedMediaError,
    );

    // Telegram file_size > MAX_MEDIA_BYTES
    fetchMock.mockResolvedValueOnce(
      Response.json({ ok: true, result: { file_path: "photos/big.jpg", file_size: mediaMod.MAX_MEDIA_BYTES + 1 } }),
    );
    await expect(telegramMod.TelegramAdapter.fetchMedia({ mediaId: "oversized" })).rejects.toBeInstanceOf(
      mediaMod.UnsupportedMediaError,
    );

    // Meta WhatsApp 404/410 media lookup
    fetchMock.mockResolvedValueOnce(new Response("Gone", { status: 410 }));
    await expect(metaMod.WhatsAppAdapter.fetchMedia({ mediaId: "expired-meta" })).rejects.toBeInstanceOf(
      mediaMod.UnsupportedMediaError,
    );

    // Twilio 404 media download
    fetchMock.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({
        mediaId: `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/SM1/Media/ME404`,
      }),
    ).rejects.toBeInstanceOf(mediaMod.UnsupportedMediaError);
  });

  it("Twilio checks TWILIO_JOURNEY_CONTENT_SID before preparePackageTemplate, falls back on 400 inside 24h, and falls back to text when paystackReceiptId media fails", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // 1. TWILIO_JOURNEY_CONTENT_SID works even when requiresPackageTemplate=true in sandbox
    const journeySid = "HX" + "e".repeat(32);
    vi.stubEnv("TWILIO_JOURNEY_CONTENT_SID", journeySid);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ sid: "SM_J1" }), { status: 201 }));
    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
      text: "Journey update",
      requiresPackageTemplate: true,
      packageNotice: { kind: "visa", reference: "RDH-001", value: "Approved" },
      journeyUpdate: { reference: "RDH-001", summary: "Visa approved" },
    });
    const jParams = new URLSearchParams(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(jParams.get("ContentSid")).toBe(journeySid);
    vi.unstubAllEnvs();

    // 2. HTTP 400 on twilioPaymentContentSid with packageNotice set STILL falls back to Body inside 24h window
    fetchMock.mockReset();
    const paySid = "HX" + "f".repeat(32);
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 20404 }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ sid: "SM_FALLBACK" }), { status: 201 }));
    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
      text: "Complete your secure payment via Paystack: https://checkout.paystack.com/xyz",
      packageNotice: { kind: "reserved", reference: "RDH-002", value: "tomorrow" },
      requiresPackageTemplate: false,
      twilioContent: { contentSid: paySid, variables: { "1": "RDH-002" } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const fbParams = new URLSearchParams(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(fbParams.get("Body")).toContain("https://checkout.paystack.com/xyz");

    // 3. paystackReceiptId media failure inside 24h window falls back cleanly to plain-text receipt
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 21610 }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ sid: "SM_TXT_RCPT" }), { status: 201 }));
    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
      text: "Official Payment Receipt — RDH-003",
      paystackReceiptId: "pay-123",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const rcptFb = new URLSearchParams(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(rcptFb.get("Body")).toContain("Official Payment Receipt — RDH-003");
  });

  it("Meta WhatsAppAdapter respects requiresPackageTemplate and strips paystackReceiptId outside 24h window", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ messages: [{ id: "wamid.1" }] }));
    vi.stubGlobal("fetch", fetchMock);

    // Without Meta template env configured -> fails cleanly without calling Graph API with free-form document
    await expect(
      metaMod.WhatsAppAdapter.sendReply("2348031234567", {
        text: "Receipt text",
        requiresPackageTemplate: true,
        paystackReceiptId: "pay-meta-1",
        packageNotice: { kind: "receipt", reference: "RDH-M1", value: "₦150,000" },
      }),
    ).rejects.toThrow("Approved WhatsApp utility template unavailable");
    expect(fetchMock).not.toHaveBeenCalled();

    // With WHATSAPP_PACKAGE_TEMPLATE_RECEIPT configured -> sends template and never sends document
    vi.stubEnv("WHATSAPP_PACKAGE_TEMPLATE_RECEIPT", "flyraudah_receipt_v1");
    await metaMod.WhatsAppAdapter.sendReply("2348031234567", {
      text: "Receipt text",
      requiresPackageTemplate: true,
      paystackReceiptId: "pay-meta-1",
      packageNotice: { kind: "receipt", reference: "RDH-M1", value: "₦150,000" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(sent.type).toBe("template");
    expect(sent.template.name).toBe("flyraudah_receipt_v1");
    expect(sent.document).toBeUndefined();
  });

  it("TelegramAdapter sends travelMedia with caption and retries transient 500 via sendWithRetry", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("%PDF-1.7"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, description: "Internal" }), { status: 500 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await telegramMod.TelegramAdapter.sendReply("999001", {
      text: "FlyRaudah visa attachment",
      travelMedia: { link: "https://storage.invalid/visa.pdf", filename: "FlyRaudah-visa.pdf" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const lastForm = fetchMock.mock.calls[2][1].body as FormData;
    expect(lastForm.get("caption")).toBe("FlyRaudah visa attachment");
    expect(lastForm.get("chat_id")).toBe("999001");
  });

  it("packageTemplates paginates ContentAndApprovals across meta.next_page_url", async () => {
    const page2Sid = "HX" + "9".repeat(32);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          contents: [{ friendly_name: "other_template", sid: "HX" + "1".repeat(32), language: "en" }],
          meta: { next_page_url: "https://content.twilio.com/v1/ContentAndApprovals?PageSize=100&Page=1" },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          contents: [
            {
              friendly_name: "flyraudah_receipt_v1",
              sid: page2Sid,
              language: "en",
              types: { "twilio/text": { body: templatesMod.packageTemplates.receipt } },
              approval_requests: { status: "approved", category: "UTILITY" },
            },
          ],
          meta: { next_page_url: null },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const found = await templatesMod.packageSid(
      {
        twilioAccountSid: "AC" + "9".repeat(32),
        twilioAuthToken: "secret",
        twilioWhatsAppNumber: "+2348012345678",
      } as any,
      "receipt",
    );
    expect(found).toBe(page2Sid);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("3. Real PostgreSQL + Express integration hardening", () => {
  beforeEach(() => {
    vi.spyOn(twilioMod.TwilioWhatsAppAdapter, "sendReply").mockImplementation(mocks.twilioSend);
    vi.spyOn(telegramMod.TelegramAdapter, "sendReply").mockImplementation(mocks.telegramSend);
  });

  it("handles mid-stream R2 errors safely via pipeline(), skips Paystack on ₦0 approval, and enforces ownsPrivateDocument on profilePhotoUrl", async () => {
    // Seed a pending submission + session + message
    const sessionId = randomUUID();
    const subId = randomUUID();
    const msgId = randomUUID();
    const infantDob = new Date(Date.now() - 200 * 86400000).toISOString().slice(0, 10);

    await dbModule.pool.query(
      "INSERT INTO site_settings(id, key, value) VALUES ($1, 'child_infant_pricing', $2::jsonb)",
      [randomUUID(), JSON.stringify({ childPrice: 60000, infantPrice: 0 })],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, current_step, passport_image_r2_key, expires_at)
       VALUES ($1, 'telegram', '555111', 'pending_review', 'done', 'passports/ai/telegram/p1.image', now() + interval '1 day')`,
      [sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_messages(id, session_id, direction, type, channel_message_id, media_r2_key, media_mime_type)
       VALUES ($1, $2, 'inbound', 'image', 'tg:m1', 'passports/ai/telegram/p1.image', 'image/jpeg')`,
      [msgId, sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_submissions(id, session_id, status, passport_image_r2_key, snapshot)
       VALUES ($1, $2, 'pending_review', 'passports/ai/telegram/p1.image', $3::jsonb)`,
      [
        subId,
        sessionId,
        JSON.stringify({
          fullName: "Infant Pilgrim",
          phone: "08031234567",
          packageId,
          passportNumber: "INF123456",
          dateOfBirth: infantDob,
          passportExpiry: "2030-01-01",
        }),
      ],
    );

    // 1. Mid-stream R2 stream reset on passport-image & conversation media is caught by pipeline() without crashing Node
    mocks.r2BodyFactory = () =>
      new Readable({
        read() {
          this.destroy(new Error("ECONNRESET"));
        },
      });
    const mediaOutcome = await api(`/admin/ai-registrations/conversations/${sessionId}/messages/${msgId}/media`)
      .then((r) => r.status)
      .catch(() => "socket_closed");
    expect([500, "socket_closed"]).toContain(mediaOutcome);
    const passOutcome = await api(`/admin/ai-registrations/${subId}/passport-image`)
      .then((r) => r.status)
      .catch(() => "socket_closed");
    expect([500, "socket_closed"]).toContain(passOutcome);
    mocks.r2BodyFactory = null;
    // Server remains healthy and serves subsequent R2 stream requests cleanly
    const healthyPass = await api(`/admin/ai-registrations/${subId}/passport-image`);
    expect(healthyPass.status).toBe(200);

    // 2. Unowned profilePhotoUrl is rejected on PUT and POST /approve
    mocks.head.mockResolvedValue({
      Metadata: { owner: "some-other-staff" },
      ContentType: "image/jpeg",
      ContentLength: 2048,
    });
    const badPut = await api(`/admin/ai-registrations/${subId}`, "PUT", {
      profilePhotoUrl: "/api/files/photos/stolen-photo.jpg",
    });
    expect(badPut.status).toBe(400);
    const badApprove = await api(`/admin/ai-registrations/${subId}/approve`, "POST", {
      profilePhotoUrl: "/api/files/photos/stolen-photo.jpg",
    });
    expect(badApprove.status).toBe(400);

    // 3. Owned profilePhotoUrl + ₦0 infant booking approves cleanly without Paystack 409 error
    mocks.head.mockResolvedValue({
      Metadata: { owner: adminId },
      ContentType: "image/jpeg",
      ContentLength: 2048,
    });
    const okApprove = await api(`/admin/ai-registrations/${subId}/approve`, "POST", {
      profilePhotoUrl: "/api/files/photos/owned-photo.jpg",
    });
    expect(okApprove.status, okApprove.ok ? undefined : await okApprove.text()).toBe(200);
    const approvedBody = await okApprove.json();
    expect(Number(approvedBody.booking.totalPrice)).toBe(0);
    expect(approvedBody.paymentCheckout).toBeNull();
    expect(approvedBody.paymentCheckoutError).toBeNull();
  });

  it("allows /cancel and /human to bypass failed inbound media jobs, exempts broadcast:* from HoL-blocking receipts, and never silently swallows transactional receipts in isHoldWindowSkip", async () => {
    const waUser = "2348091112222";
    const sessionId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, current_step, expires_at)
       VALUES ($1, 'whatsapp', $2, 'collecting', 'awaiting_name', now() + interval '1 day')`,
      [sessionId, waUser],
    );

    // 1. Dead-lettered failed inbound media job does NOT HoL-block /human
    await dbModule.pool.query(
      `INSERT INTO ai_registration_jobs(dedupe_key, direction, channel, channel_user_id, payload, status, attempts)
       VALUES ('in:whatsapp:dead-media', 'inbound', 'whatsapp', $1, $2::jsonb, 'failed', 6)`,
      [waUser, JSON.stringify({ channel: "whatsapp", channelUserId: waUser, channelMessageId: "dead-media", type: "image", text: "bad" })],
    );
    await queue.enqueueInbound([
      { channel: "whatsapp", channelUserId: waUser, channelMessageId: "escape-human", type: "text", text: "/human" },
    ]);
    await drainQueue();
    const [humanJob] = (
      await dbModule.pool.query("SELECT status FROM ai_registration_jobs WHERE dedupe_key = 'in:whatsapp:escape-human'")
    ).rows;
    expect(humanJob.status).toBe("completed");
    const [sessAfterHuman] = (
      await dbModule.pool.query("SELECT human_takeover, needs_assistance FROM ai_registration_sessions WHERE id = $1", [sessionId])
    ).rows;
    expect(sessAfterHuman.human_takeover).toBe(true);
    expect(sessAfterHuman.needs_assistance).toBe(true);

    // 2. Backing-off broadcast:* outbound job does NOT HoL-block a transactional reply
    await dbModule.pool.query(
      `INSERT INTO ai_registration_jobs(dedupe_key, direction, channel, channel_user_id, payload, status, available_at)
       VALUES ('broadcast:batch1:user', 'outbound', 'whatsapp', $1, '{"text":"Promo"}'::jsonb, 'pending', now() + interval '5 minutes')`,
      [waUser],
    );
    await queue.enqueueReply("whatsapp", waUser, { text: "Transactional reply" }, "reply:txn-1", sessionId);
    mocks.twilioSend.mockClear();
    expect(await queue.processNextJob()).toBe(true);
    expect(mocks.twilioSend).toHaveBeenCalledWith(waUser, expect.objectContaining({ text: "Transactional reply" }));

    // 3. Transactional payment_receipt:* job hitting WhatsApp 63016/template unavailable is NOT silently marked completed
    const bookingId = randomUUID();
    const paymentId = randomUUID();
    const receiptSessionId = randomUUID();
    const waUser2 = "2348091113333";
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'whatsapp', $2, 'approved', now() + interval '1 day')`,
      [receiptSessionId, waUser2],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, package_id, status, total_price, amount_paid, full_name, source, ai_session_id)
       VALUES ($1, 'RDH-RCPT-WIN', $2, 'confirmed', 150000, 150000, 'Aisha Window', 'whatsapp_ai', $3)`,
      [bookingId, packageId, receiptSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, amount, method, status, reference)
       VALUES ($1, $2, 150000, 'paystack', 'verified', 'PAY-WIN-1')`,
      [paymentId, bookingId],
    );
    const { enqueueOutboundJob } = await import("../src/services/payments/channelNotifications");
    await enqueueOutboundJob(
      "whatsapp",
      waUser2,
      {
        text: "Official Payment Receipt",
        delivery: { kind: "receipt", bookingId, paymentId, role: "pilgrim", paid: "150000", amount: "150000" },
        packageNotice: { kind: "receipt", reference: "RDH-RCPT-WIN", value: "₦150,000" },
      },
      `payment_receipt:${paymentId}:whatsapp:${waUser2}`,
      receiptSessionId,
      dbModule.db,
    );
    await dbModule.pool.query(
      "UPDATE ai_registration_jobs SET attempts = 5 WHERE dedupe_key = $1",
      [`payment_receipt:${paymentId}:whatsapp:${waUser2}`],
    );
    mocks.twilioSend.mockRejectedValueOnce(new Error("Approved WhatsApp utility template unavailable"));
    expect(await queue.processNextJob()).toBe(true);
    const [rcptJob] = (
      await dbModule.pool.query(
        "SELECT status, last_error FROM ai_registration_jobs WHERE dedupe_key = $1",
        [`payment_receipt:${paymentId}:whatsapp:${waUser2}`],
      )
    ).rows;
    expect(rcptJob.status).toBe("failed");
    const [rcptSession] = (
      await dbModule.pool.query(
        "SELECT needs_assistance, assistance_reason FROM ai_registration_sessions WHERE id = $1",
        [receiptSessionId],
      )
    ).rows;
    expect(rcptSession.needs_assistance).toBe(true);
    expect(rcptSession.assistance_reason).toBe("delivery_failed");
  });

  it("allows re-queuing POST /admin/visa/:id/send-document after skipped/failed job while preserving 409 for pending and delivered jobs", async () => {
    const pilgrimId = randomUUID();
    const sessionId = randomUUID();
    const bookingId = randomUUID();
    const visaId = randomUUID();
    const subId = randomUUID();
    const version = new Date("2027-03-01T12:00:00.000Z");

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status)
       VALUES ($1, 'clerk-pilgrim-doc', 'doc@test.invalid', 'Pilgrim Doc', 'user', 'active')`,
      [pilgrimId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'telegram', '777888', 'approved', now() + interval '1 day')`,
      [sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, source, ai_session_id)
       VALUES ($1, 'RDH-DOC1', $2, $3, 'confirmed', 150000, 150000, 'Pilgrim Doc', 'telegram_ai', $4)`,
      [bookingId, pilgrimId, packageId, sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_submissions(id, session_id, booking_id, status, snapshot)
       VALUES ($1, $2, $3, 'approved', '{}'::jsonb)`,
      [subId, sessionId, bookingId],
    );
    await dbModule.pool.query(
      `INSERT INTO visa_applications(id, booking_id, pilgrim_name, status, visa_document_url, updated_at)
       VALUES ($1, $2, 'Pilgrim Doc', 'approved', '/api/files/documents/visa-test1.pdf', $3)`,
      [visaId, bookingId, version],
    );

    const savedVisa = await dbModule.db.query.visaApplicationsTable.findFirst({
      where: (v, { eq }) => eq(v.id, visaId),
    });
    const versionIso = savedVisa!.updatedAt.toISOString();

    // 1. First enqueue succeeds (202)
    const first = await api(`/admin/visa/${visaId}/send-document`, "POST", {
      kind: "visa",
      channel: "telegram",
      version: versionIso,
    });
    expect(first.status, first.ok ? undefined : await first.text()).toBe(202);

    // 2. While pending -> 409 dedupe preserved
    const dupPending = await api(`/admin/visa/${visaId}/send-document`, "POST", {
      kind: "visa",
      channel: "telegram",
      version: versionIso,
    });
    expect(dupPending.status).toBe(409);

    // 3. Simulate prior skipped job (status='completed', last_error='Document or recipient changed') -> re-queue now succeeds (202)!
    await dbModule.pool.query(
      `UPDATE ai_registration_jobs
       SET status = 'completed', payload = '{}'::jsonb, last_error = 'Document or recipient changed'
       WHERE dedupe_key LIKE 'travel_document:%'`,
    );
    const retryAfterSkip = await api(`/admin/visa/${visaId}/send-document`, "POST", {
      kind: "visa",
      channel: "telegram",
      version: versionIso,
    });
    expect(retryAfterSkip.status, retryAfterSkip.ok ? undefined : await retryAfterSkip.text()).toBe(202);

    // 4. After clean successful delivery (status='completed', last_error IS NULL) -> 409 dedupe preserved!
    await drainQueue();
    const dupDelivered = await api(`/admin/visa/${visaId}/send-document`, "POST", {
      kind: "visa",
      channel: "telegram",
      version: versionIso,
    });
    expect(dupDelivered.status).toBe(409);
  });

  it("strips internal staff notes from customer visa-approved alerts and blocks unlinked/reassigned delivery at dispatch", async () => {
    const pilgrimId = randomUUID();
    const sessionId = randomUUID();
    const bookingId = randomUUID();
    const subId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, role, account_status)
       VALUES ($1, 'clerk-tg-pilgrim', 'tgp@test.invalid', 'Hauwa Telegram', 'user', 'active')`,
      [pilgrimId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at, collected_data)
       VALUES ($1, 'telegram', '888999', 'approved', now() + interval '1 day', '{}'::jsonb)`,
      [sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, source, ai_session_id)
       VALUES ($1, 'RDH-VISA-TG', $2, $3, 'confirmed', 150000, 150000, 'Hauwa Telegram', 'telegram_ai', $4)`,
      [bookingId, pilgrimId, packageId, sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_submissions(id, session_id, booking_id, status, snapshot)
       VALUES ($1, $2, $3, 'approved', '{}'::jsonb)`,
      [subId, sessionId, bookingId],
    );

    await deptMod.updateVisaFromChannel({
      bookingId,
      staffProfileId: adminId,
      staffRole: "admin",
      staffName: "Admin Desk",
      status: "approved",
      visaNumber: "VSA-TG-1",
      notes: "INTERNAL: verify VIP hotel voucher before handover",
    });

    await drainQueue();
    const sentTexts = mocks.telegramSend.mock.calls.map(([, reply]) => String(reply?.text || ""));
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("Visa Approved · RDH-VISA-TG");
    expect(sentTexts[0]).not.toContain("INTERNAL: verify VIP hotel voucher");

    // Reassigned chat between enqueue and dispatch must be dropped by ChannelQueue
    const bookingId2 = randomUUID();
    const sessionId2 = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at, collected_data)
       VALUES ($1, 'telegram', '888998', 'approved', now() + interval '1 day', $2::jsonb)`,
      [sessionId2, JSON.stringify({ actorRole: "staff", actorProfileId: adminId })],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, profile_id, role, linked_via)
       VALUES ($1, 'telegram', '888998', $2, 'staff', 'portal_code')`,
      [randomUUID(), adminId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, package_id, status, total_price, amount_paid, full_name, registered_by_staff_id, source, ai_session_id)
       VALUES ($1, 'RDH-VISA-UNLINK', $2, 'confirmed', 150000, 150000, 'Unlink Test', $3, 'telegram_ai', $4)`,
      [bookingId2, packageId, adminId, sessionId2],
    );
    await deptMod.updateVisaFromChannel({
      bookingId: bookingId2,
      staffProfileId: adminId,
      staffRole: "admin",
      staffName: "Admin Desk",
      status: "approved",
      visaNumber: "VSA-TG-2",
    });
    // Staff unlinks BEFORE ChannelQueue dispatches!
    await dbModule.pool.query("DELETE FROM ai_channel_links WHERE channel_user_id = '888998'");
    mocks.telegramSend.mockClear();
    await drainQueue();
    expect(mocks.telegramSend).not.toHaveBeenCalled();
  });

  it("prevents cross-actor & post-unlink PII leaks in getRecentActorSubmissions", async () => {
    const staffSessionId = randomUUID();
    const pilgrimSessionId = randomUUID();
    const chatId = "2348094445555";

    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'whatsapp', $3, 'approved', now() + interval '1 day'),
              ($2, 'whatsapp', $3, 'approved', now() + interval '1 day')`,
      [staffSessionId, pilgrimSessionId, chatId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_submissions(id, session_id, status, snapshot)
       VALUES ($1, $2, 'pending_review', $3::jsonb),
              ($4, $5, 'pending_review', $6::jsonb)`,
      [
        randomUUID(),
        staffSessionId,
        JSON.stringify({ fullName: "Confidential VIP Client", actorRole: "staff", actorProfileId: adminId }),
        randomUUID(),
        pilgrimSessionId,
        JSON.stringify({ fullName: "Self Service Pilgrim" }),
      ],
    );

    // Unlinked user (e.g. after Staff ran /unlink) must NOT see Staff's VIP client!
    const afterUnlink = await identityMod.getRecentActorSubmissions(
      { isLinked: false, actorRole: "user", canDirectBook: false, canChargeApprovedWallet: false },
      "whatsapp",
      chatId,
      10,
    );
    expect(afterUnlink.map((x) => x.fullName)).toEqual(["Self Service Pilgrim"]);

    // Another linked Agent on the same chat must NOT see Staff's or Pilgrim's submissions!
    const otherAgent = await identityMod.getRecentActorSubmissions(
      {
        isLinked: true,
        actorRole: "agent",
        profileId: agentProfileId,
        agentId,
        canDirectBook: false,
        canChargeApprovedWallet: false,
      },
      "whatsapp",
      chatId,
      10,
    );
    expect(otherAgent).toHaveLength(0);

    // Suspended linked account (stale link row) must receive []
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, profile_id, role, linked_via)
       VALUES ($1, 'whatsapp', $2, $3, 'staff', 'portal_code')`,
      [randomUUID(), chatId, adminId],
    );
    const deactivatedFallback = await identityMod.getRecentActorSubmissions(
      { isLinked: false, actorRole: "user", canDirectBook: false, canChargeApprovedWallet: false },
      "whatsapp",
      chatId,
      10,
    );
    expect(deactivatedFallback).toHaveLength(0);
  });

  it("excludes same-batch walkin- profiles from duplicate detection and deletes support/ai/ R2 objects without aborting on unexpected keys", async () => {
    const batchId = randomUUID();
    await regServiceMod.createBooking({
      fullName: "Pilgrim One",
      phone: "08039998888",
      packageId,
      passportNumber: "BLK111111",
      dateOfBirth: "1990-01-01",
      passportExpiry: "2030-01-01",
      batchId,
      source: "whatsapp_ai",
    });

    // Pilgrim 2 in same bulk batch with same contact phone & distinct passport must NOT be flagged!
    const dupInBatch = await duplicateMod.detectDuplicate({
      fullName: "Pilgrim Two",
      phone: "08039998888",
      passportNumber: "BLK222222",
      dateOfBirth: "1992-02-02",
      excludeBatchId: batchId,
    });
    expect(dupInBatch.status).toBe("no_duplicate_detected");

    // RetentionService: deletes support/ai/ message keys and skips unexpected keys without throwing
    const oldSessionId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, passport_image_r2_key, attachments, updated_at, expires_at)
       VALUES ($1, 'whatsapp', '2348077776666', 'cancelled', 'passports/ai/whatsapp/old1.image', '[{"r2Key":"unexpected/key.png"}]'::json, now() - interval '35 days', now() - interval '33 days')`,
      [oldSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_messages(id, session_id, direction, type, channel_message_id, media_r2_key)
       VALUES ($1, $2, 'inbound', 'image', 'wa:sup1', 'support/ai/whatsapp/receipt1.image')`,
      [randomUUID(), oldSessionId],
    );
    const purged = await retentionMod.purgeRetainedMedia();
    expect(purged).toBe(1);
    const deletedKeys = mocks.delete.mock.calls.map((c) => c[0].input.Key).sort();
    expect(deletedKeys).toEqual(["passports/ai/whatsapp/old1.image", "support/ai/whatsapp/receipt1.image"]);
    const [msgAfter] = (
      await dbModule.pool.query("SELECT media_r2_key FROM ai_registration_messages WHERE session_id = $1", [oldSessionId])
    ).rows;
    expect(msgAfter.media_r2_key).toBeNull();
  });

  it("enforces RegistrationAgentService guardrails: inline passport manualReview, name split, /special->/menu quote guard, /unlink draft reset, /for_agent RBAC, /pay_link live grants, and !isR2Configured handling", async () => {
    const waTurn = async (sender: string, text: string, type: "text" | "image" | "button" = "text", mediaBase64?: string) => {
      await queue.enqueueInbound([
        {
          channel: "whatsapp",
          channelUserId: sender,
          channelMessageId: `msg-${++sequence}`,
          type,
          text,
          ...(mediaBase64 ? { mediaBase64, mediaMimeType: "image/jpeg" } : {}),
        },
      ]);
      await drainQueue();
    };

    // 1. Inline passport: edit forces manualReview=true, passportExtracted=false, and inline name: re-splits firstName/lastName
    const user1 = "2348031000001";
    await waTurn(user1, "/start");
    await waTurn(user1, "Musa Ibrahim");
    await waTurn(user1, "08031000001");
    await waTurn(user1, packageId);
    await waTurn(user1, "", "image", jpg);
    await waTurn(user1, "name: Bello Sani");
    await waTurn(user1, "passport: Z99999999");

    const [s1] = (
      await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions WHERE channel_user_id = $1", [user1])
    ).rows;
    expect(s1.collected_data.manualReview).toBe(true);
    expect(s1.collected_data.passportExtracted).toBe(false);
    expect(s1.collected_data.firstName).toBe("Bello");
    expect(s1.collected_data.lastName).toBe("Sani");
    expect(s1.collected_data.fullName).toBe("Bello Sani");

    // 2. /special -> /menu clears displayedQuote; tapping confirm re-renders Final Check instead of bypassing quote
    const user2 = "2348031000002";
    await waTurn(user2, "/start");
    await waTurn(user2, "Amina Yusuf");
    await waTurn(user2, "08031000002");
    await waTurn(user2, packageId);
    await waTurn(user2, "", "image", jpgAlt);
    await waTurn(user2, "/special");
    await waTurn(user2, "/menu");
    mocks.twilioSend.mockClear();
    await waTurn(user2, "confirm");
    const subAfterBypassAttempt = (
      await dbModule.pool.query(
        "SELECT s.id FROM ai_registration_submissions s JOIN ai_registration_sessions sess ON sess.id = s.session_id WHERE sess.channel_user_id = $1",
        [user2],
      )
    ).rows;
    expect(subAfterBypassAttempt).toHaveLength(0);
    const reRenderText = mocks.twilioSend.mock.calls.map(([, r]) => String(r?.text || "")).join("\n");
    expect(reRenderText).toContain("Final Check");

    // 3. /unlink clears active collecting draft (PII cannot persist to next user)
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, profile_id, role, linked_via)
       VALUES ($1, 'whatsapp', $2, $3, 'staff', 'portal_code')`,
      [randomUUID(), user2, adminId],
    );
    await waTurn(user2, "/unlink");
    const activeAfterUnlink = (
      await dbModule.pool.query(
        "SELECT collected_data FROM ai_registration_sessions WHERE channel_user_id = $1 AND status = 'collecting'",
        [user2],
      )
    ).rows;
    expect(activeAfterUnlink).toHaveLength(1);
    expect(activeAfterUnlink[0].collected_data.fullName).toBeUndefined();

    // 4. Zero-permission staff is blocked from /for_agent and select_agent:
    const zeroStaffWa = "2348031000003";
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, profile_id, role, linked_via)
       VALUES ($1, 'whatsapp', $2, $3, 'staff', 'portal_code')`,
      [randomUUID(), zeroStaffWa, staffId],
    );
    mocks.twilioSend.mockClear();
    await waTurn(zeroStaffWa, "/for_agent");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toMatch(/Register Pilgrim|AI Registrations permission/i);
    mocks.twilioSend.mockClear();
    await waTurn(zeroStaffWa, `select_agent:${agentId}`, "button");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toMatch(/Register Pilgrim|AI Registrations permission/i);

    // 5. Revoked staff cannot /pay_link their own old booking; register_pilgrim-only staff cannot revoke open wallet_approvals
    const staffBookingId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, package_id, status, total_price, amount_paid, full_name, agent_id, registered_by_staff_id)
       VALUES ($1, 'RDH-STF-PAY', $2, 'pending', 150000, 0, 'Staff Client', $3, $4)`,
      [staffBookingId, packageId, agentId, staffId],
    );
    mocks.twilioSend.mockClear();
    await waTurn(zeroStaffWa, "/pay_link RDH-STF-PAY");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("do not have permission");

    // Grant register_pilgrim ONLY + add open wallet approval -> cannot revoke wallet approval without payments grant
    await dbModule.pool.query(
      `INSERT INTO staff_permissions(id, user_id, permission) VALUES ($1, $2, 'register_pilgrim')`,
      [randomUUID(), staffId],
    );
    await dbModule.pool.query(
      `INSERT INTO wallet_approvals(id, booking_id, staff_id, agent_id, owner_id, snapshot, amount, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'snap123', 150000, now() + interval '1 hour')`,
      [randomUUID(), staffBookingId, staffId, agentId, agentProfileId],
    );
    mocks.twilioSend.mockClear();
    await waTurn(zeroStaffWa, "/pay_link RDH-STF-PAY");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toMatch(/Payments permission or Admin access is required/i);

    // 6. !isR2Configured() inside handlePassportImage returns friendly retry feedback without poison-pilling queue
    const r2OffUser = "2348031000004";
    await waTurn(r2OffUser, "/start");
    await waTurn(r2OffUser, "Storage Test");
    await waTurn(r2OffUser, "08031000004");
    await waTurn(r2OffUser, packageId);
    mocks.r2Configured = false;
    mocks.twilioSend.mockClear();
    await waTurn(r2OffUser, "", "image", jpg);
    const r2Jobs = (
      await dbModule.pool.query("SELECT status FROM ai_registration_jobs WHERE channel_user_id = $1 AND status = 'failed'", [r2OffUser])
    ).rows;
    expect(r2Jobs).toHaveLength(0);
    expect(mocks.twilioSend.mock.calls.map(([, r]) => String(r?.text || "")).join("\n")).toContain(
      "temporarily unavailable",
    );
  });

  it("returns valid <Response/> TwiML XML when Twilio webhook hits rate limit", async () => {
    const url = `${originUrl}/api/whatsapp/twilio/webhook`;
    const params = {
      MessageSid: "SM_RATE_TEST",
      From: "whatsapp:+2348031119999",
      Body: "hi",
      NumMedia: "0",
    };
    const sig = twilioMod.computeTwilioSignature(TWILIO_TOKEN, url, params);
    const body = new URLSearchParams(params).toString();

    // Exhaust the per-IP rate limit via allowChannelMessage directly so we don't fire 1500 HTTP requests
    const { allowChannelMessage } = await import("../src/services/channels/channelRateLimit");
    for (let i = 0; i < 1500; i++) {
      allowChannelMessage("whatsapp-ip", "::ffff:127.0.0.1", 1500);
      allowChannelMessage("whatsapp-ip", "127.0.0.1", 1500);
    }

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "x-twilio-signature": sig,
      },
      body,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("text/xml");
    expect(await res.text()).toBe("<Response/>");
  });
});
