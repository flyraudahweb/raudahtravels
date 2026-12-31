import { trackTestPool } from "./helpers/test-pool";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import EmbeddedPostgres from "embedded-postgres";

const mocks = vi.hoisted(() => ({
  extract: vi.fn(),
  twilioSend: vi.fn(),
  metaSend: vi.fn(),
  telegramSend: vi.fn(),
  upload: vi.fn(),
  delete: vi.fn(),
  list: vi.fn(),
}));

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const JPEG_BYTES_ALT = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x12, 0x45, 0x78]);
// These truncated JPEG markers represent known passport fixtures only.
vi.mock("../src/services/payments/slipReader", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/services/payments/slipReader")>();
  return { ...actual, inspectMedia: (bytes: Buffer) =>
    bytes.length <= 11 && [JPEG_BYTES, JPEG_BYTES_ALT].some(marker => bytes.subarray(0, 8).equals(marker))
      ? Promise.resolve(null) : actual.inspectMedia(bytes) };
});

const jpg = Buffer.from(JPEG_BYTES).toString("base64");
const jpgAlt = Buffer.from(JPEG_BYTES_ALT).toString("base64");

vi.mock("../src/services/passport/PassportExtractionService", () => ({
  extractPassport: mocks.extract,
  PASSPORT_PROMPT: "test",
}));
vi.mock("../src/lib/r2", () => ({
  isR2Configured: () => true,
  uploadToR2: mocks.upload,
  getFromR2: async () => ({
    contentType: "image/jpeg",
    contentLength: JPEG_BYTES.length,
    body: { transformToByteArray: async () => JPEG_BYTES },
  }),
  r2Client: {
    send: (command: any) =>
      command.constructor.name === "DeleteObjectCommand"
        ? mocks.delete(command)
        : mocks.list(command),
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
const TWILIO_TOKEN = "twilio-test-auth-token-secret";
const TWILIO_NUMBER = "whatsapp:+14155238886";
const META_SECRET = "meta-test-app-secret";
const META_TOKEN = "meta-test-access-token";
const META_VERIFY = "meta-test-verify-token";
const TG_TOKEN = "123456:test-telegram-bot-token";
const TG_SECRET = "test-telegram-webhook-secret";

let pg: EmbeddedPostgres;
let directory: string;
let dbModule: typeof import("@workspace/db");
let queue: typeof import("../src/services/channels/ChannelQueue");
let twilioMod: typeof import("../src/services/channels/TwilioWhatsAppAdapter");
let metaMod: typeof import("../src/services/channels/WhatsAppAdapter");
let telegramMod: typeof import("../src/services/channels/TelegramAdapter");
let identityMod: typeof import("../src/services/registration/ChannelIdentityService");
let mediaMod: typeof import("../src/services/channels/media");
let walletApprovalsMod: typeof import("../src/services/payments/walletApprovals");
let channelNotificationsMod: typeof import("../src/services/payments/channelNotifications");
let app: ReturnType<typeof express>;
let server: ReturnType<ReturnType<typeof express>["listen"]>;
let baseUrl: string;
let originUrl: string;

let adminProfileId: string;
let staffProfileId: string;
let agentProfileId: string;
let agentId: string;
let packageIds: string[];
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

  directory = await mkdtemp(path.join(tmpdir(), "raudah-twilio-reg-test-"));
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
  await pg.createDatabase("twilio_registration_test");

  process.env.DATABASE_URL = `postgresql://postgres:test-only@127.0.0.1:${port}/twilio_registration_test`;
  process.env.AI_REGISTRATION_ENABLED = "true";
  process.env.SETTINGS_ENCRYPTION_KEY = "34".repeat(32);
  process.env.WHATSAPP_PROVIDER = "twilio";
  process.env.TWILIO_ACCOUNT_SID = TWILIO_SID;
  process.env.TWILIO_AUTH_TOKEN = TWILIO_TOKEN;
  process.env.TWILIO_WHATSAPP_NUMBER = TWILIO_NUMBER;
  process.env.WHATSAPP_ACCESS_TOKEN = META_TOKEN;
  process.env.WHATSAPP_APP_SECRET = META_SECRET;
  process.env.WHATSAPP_VERIFY_TOKEN = META_VERIFY;
  process.env.WHATSAPP_PHONE_NUMBER_ID = "987654321";
  process.env.WHATSAPP_REVIEW_TEMPLATE = "test_review";
  process.env.TELEGRAM_BOT_TOKEN = TG_TOKEN;
  process.env.TELEGRAM_WEBHOOK_SECRET = TG_SECRET;
  process.env.TELEGRAM_BOT_USERNAME = "flyraudah_test_bot";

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
  await dbModule.pool.query("CREATE SEQUENCE IF NOT EXISTS bookings_id_number_seq START WITH 1001");

  queue = await import("../src/services/channels/ChannelQueue");
  twilioMod = await import("../src/services/channels/TwilioWhatsAppAdapter");
  metaMod = await import("../src/services/channels/WhatsAppAdapter");
  telegramMod = await import("../src/services/channels/TelegramAdapter");
  identityMod = await import("../src/services/registration/ChannelIdentityService");
  mediaMod = await import("../src/services/channels/media");
  walletApprovalsMod = await import("../src/services/payments/walletApprovals");
  channelNotificationsMod = await import("../src/services/payments/channelNotifications");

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
  const addrPort = (server.address() as any).port;
  originUrl = `http://127.0.0.1:${addrPort}`;
  baseUrl = `${originUrl}/api`;
  process.env.APP_URL = originUrl;
}, 120000);

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await closeTestPool?.();
  await pg?.stop();
  if (
    directory &&
    path.dirname(directory) === tmpdir() &&
    path.basename(directory).startsWith("raudah-twilio-reg-test-")
  ) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rm(directory, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  process.env.APP_URL = originUrl;
  mocks.list.mockResolvedValue({ Contents: [] });

  const tables = await dbModule.pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  await dbModule.pool.query(
    `TRUNCATE ${tables.rows.map((r) => `"${r.tablename}"`).join(",")} CASCADE`,
  );

  adminProfileId = randomUUID();
  staffProfileId = randomUUID();
  agentProfileId = randomUUID();
  agentId = randomUUID();
  packageIds = [];

  await dbModule.pool.query(
    `INSERT INTO profiles(id, clerk_user_id, email, full_name, phone, role, account_status)
     VALUES
       ($1, 'clerk-admin', 'admin@test.invalid', 'Admin Desk', '08011110000', 'admin', 'active'),
       ($2, 'clerk-staff', 'staff@test.invalid', 'Amina Staff', '08022220000', 'staff', 'active'),
       ($3, 'clerk-agent', 'agent@test.invalid', 'Bello Agent', '08055551234', 'agent', 'active')`,
    [adminProfileId, staffProfileId, agentProfileId],
  );
  await dbModule.pool.query(
    `INSERT INTO staff_permissions(id, user_id, permission)
     VALUES ($1, $2, 'register_pilgrim'), ($3, $2, 'ai_registrations')`,
    [randomUUID(), staffProfileId, randomUUID()],
  );
  await dbModule.pool.query(
    `INSERT INTO agents(id, user_id, business_name, company_name, phone, agent_code, commission_rate, commission_type, status)
     VALUES ($1, $2, 'Kano Al-Huda Travels', 'Kano Al-Huda Ltd', '08055551234', 'AGT-777', 5, 'percentage', 'active')`,
    [agentId, agentProfileId],
  );

  for (let i = 1; i <= 7; i++) {
    const id = randomUUID();
    packageIds.push(id);
    await dbModule.pool.query(
      `INSERT INTO packages(id, name, type, description, price, duration_days, departure_date, return_date, capacity, max_capacity, status, is_active)
       VALUES ($1, $2, 'umrah', 'Umrah package', $3, 10, '2027-02-01', '2027-02-11', 20, 20, 'active', true)`,
      [id, `Umrah Tier ${i}`, 100000 + i * 50000],
    );
  }

  mocks.extract.mockResolvedValue({
    ok: true,
    provider: "gemini",
    fallbackTriggered: false,
    data: {
      isAcceptableQuality: true,
      rejectionReason: "",
      firstName: "Musa",
      lastName: "Kano",
      documentNumber: "A90011223",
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
});

async function api(endpoint: string, method = "GET", body?: unknown, user = "clerk-admin") {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (user) headers["x-test-user"] = user;
  return fetch(baseUrl + endpoint, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function drainQueue() {
  for (let i = 0; i < 20 && (await queue.processNextJob()); i++);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 1. UNIT / ADAPTER LAYER
 * ═══════════════════════════════════════════════════════════════════════════ */

describe("unit / adapter layer", () => {
  it("Umrah request recognises plain booking phrases without interpreting questions or mixed-age prices", async () => {
    const { umrahPartySize } = await import("../src/services/registration/umrahIntent");
    expect(umrahPartySize("Umrah for two, please")).toBe(2);
    expect(umrahPartySize("  Please book UMRAH for 2 adults! ")).toBe(2);
    expect(umrahPartySize("Umrah for twenty pilgrims")).toBe(20);
    expect(umrahPartySize("Umrah for one")).toBe(1);
    for (const text of ["How much is Umrah for two?", "Umrah for 2 children", "Umrah for two and a baby", "Umrah for two?", "Umrah Musa", "/bulk 2"]) {
      expect(umrahPartySize(text)).toBeUndefined();
    }
  });
  it("computes official Twilio HMAC-SHA1 signatures and verifies webhooks strictly", async () => {
    const webhookUrl = "https://flyraudah.test/api/whatsapp/twilio/webhook";
    const params = {
      Body: "Hello Raudah",
      From: "whatsapp:+2348031234567",
      MessageSid: "SM1234567890",
      NumMedia: "0",
    };

    const manualExpected = createHmac("sha1", TWILIO_TOKEN)
      .update(
        webhookUrl +
          "BodyHello Raudah" +
          "Fromwhatsapp:+2348031234567" +
          "MessageSidSM1234567890" +
          "NumMedia0",
        "utf8",
      )
      .digest("base64");

    const computed = twilioMod.computeTwilioSignature(TWILIO_TOKEN, webhookUrl, params);
    expect(computed).toBe(manualExpected);

    // Valid signature with parsed body
    expect(
      await twilioMod.TwilioWhatsAppAdapter.verifyWebhook({
        headers: { "x-twilio-signature": computed },
        body: params,
        url: webhookUrl,
      }),
    ).toBe(true);

    // Valid signature via uppercase header + rawBody fallback
    const rawForm = new URLSearchParams(params).toString();
    expect(
      await twilioMod.TwilioWhatsAppAdapter.verifyWebhook({
        headers: { "X-Twilio-Signature": computed },
        rawBody: Buffer.from(rawForm, "utf8"),
        url: webhookUrl,
      }),
    ).toBe(true);

    // Wrong auth token
    const wrongSig = twilioMod.computeTwilioSignature("wrong-auth-token", webhookUrl, params);
    expect(
      await twilioMod.TwilioWhatsAppAdapter.verifyWebhook({
        headers: { "x-twilio-signature": wrongSig },
        body: params,
        url: webhookUrl,
      }),
    ).toBe(false);

    // Tampered parameter
    expect(
      await twilioMod.TwilioWhatsAppAdapter.verifyWebhook({
        headers: { "x-twilio-signature": computed },
        body: { ...params, Body: "Tampered" },
        url: webhookUrl,
      }),
    ).toBe(false);

    // Missing header or missing URL
    expect(
      await twilioMod.TwilioWhatsAppAdapter.verifyWebhook({
        headers: {},
        body: params,
        url: webhookUrl,
      }),
    ).toBe(false);
    expect(
      await twilioMod.TwilioWhatsAppAdapter.verifyWebhook({
        headers: { "x-twilio-signature": computed },
        body: params,
      }),
    ).toBe(false);
  });

  it("parses Twilio inbound text, ButtonPayload, ListId, multi-media, and ignores status callbacks", () => {
    const textMsgs = twilioMod.TwilioWhatsAppAdapter.parseInbound({
      MessageSid: "SM_TXT_1",
      From: "whatsapp:+2348031234567",
      ProfileName: "Musa Kano",
      Body: "Assalamu Alaikum",
      NumMedia: "0",
    });
    expect(textMsgs).toEqual([
      {
        channel: "whatsapp",
        channelUserId: "2348031234567",
        phone: "2348031234567",
        displayName: "Musa Kano",
        channelMessageId: "SM_TXT_1",
        type: "text",
        text: "Assalamu Alaikum",
      },
    ]);

    const btnMsgs = twilioMod.TwilioWhatsAppAdapter.parseInbound({
      MessageSid: "SM_BTN_1",
      From: "whatsapp:+2348031234567",
      ButtonPayload: "instant_book",
      Body: "Confirm & Book Now",
    });
    expect(btnMsgs).toHaveLength(1);
    expect(btnMsgs[0]).toMatchObject({ type: "button", text: "instant_book", channelUserId: "2348031234567" });

    const listMsgs = twilioMod.TwilioWhatsAppAdapter.parseInbound({
      MessageSid: "SM_LIST_1",
      From: "whatsapp:+2348031234567",
      ListId: "pkg_umrah_1",
    });
    expect(listMsgs).toHaveLength(1);
    expect(listMsgs[0]).toMatchObject({ type: "button", text: "pkg_umrah_1" });

    const mediaMsgs = twilioMod.TwilioWhatsAppAdapter.parseInbound({
      MessageSid: "SM_MED_1",
      From: "whatsapp:+2348031234567",
      NumMedia: "2",
      MediaUrl0: "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME0",
      MediaContentType0: "image/jpeg; charset=binary",
      MediaUrl1: "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME1",
      MediaContentType1: "application/pdf",
    });
    expect(mediaMsgs).toHaveLength(2);
    expect(mediaMsgs[0]).toMatchObject({
      channelMessageId: "SM_MED_1",
      type: "image",
      mediaMimeType: "image/jpeg",
      text: "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME0",
    });
    expect(mediaMsgs[1]).toMatchObject({
      channelMessageId: "SM_MED_1:1",
      type: "document",
      mediaMimeType: "application/pdf",
      text: "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME1",
    });

    // Status callback with no user content must be ignored
    expect(
      twilioMod.TwilioWhatsAppAdapter.parseInbound({
        MessageSid: "SM_STAT_1",
        From: "whatsapp:+2348031234567",
        MessageStatus: "delivered",
        NumMedia: "0",
        Body: "",
      }),
    ).toEqual([]);
  });

  it("enforces Twilio fetchMedia SSRF guards, credential-free CDN redirects, and image magic bytes", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // Rejects non-Twilio hosts, non-HTTPS, embedded credentials, non-default ports, and mismatched Account SID before hitting network
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({ mediaId: "https://evil.example.com/passport.jpg" }),
    ).rejects.toThrow(/Disallowed Twilio media URL/);
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({ mediaId: "http://api.twilio.com/media/1" }),
    ).rejects.toThrow(/Disallowed Twilio media URL/);
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({ mediaId: "https://user:pass@api.twilio.com/media/1" }),
    ).rejects.toThrow(/Disallowed Twilio media URL/);
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({
        mediaId: `https://api.twilio.com:8443/2010-04-01/Accounts/${TWILIO_SID}/Messages/SM1/Media/ME1`,
      }),
    ).rejects.toThrow(/Disallowed Twilio media URL/);
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({
        mediaId: "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages/SM1/Media/ME1",
      }),
    ).rejects.toThrow(/Disallowed Twilio media URL/);
    expect(fetchMock).not.toHaveBeenCalled();

    // Rejects redirect to disallowed host (e.g. cloud metadata IP)
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { location: "https://169.254.169.254/latest/meta-data" },
      }),
    );
    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({
        mediaId: `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/SM1/Media/ME1`,
      }),
    ).rejects.toThrow(/Disallowed Twilio media redirect host/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // A trusted CDN hop must not grant trust to the next location.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { location: "https://media.twiliocdn.com/ME123" },
    })).mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { location: "https://untrusted.example/photo" },
    }));
    await expect(twilioMod.TwilioWhatsAppAdapter.fetchMedia({
      mediaId: `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/SM1/Media/ME1`,
    })).rejects.toThrow(/Disallowed Twilio media redirect host/);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Follows HTTPS redirect to media.twiliocdn.com WITHOUT Authorization header and validates JPEG bytes
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: "https://media.twiliocdn.com/ME123?token=signed" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JPEG_BYTES, { status: 200, headers: { "content-type": "image/jpeg" } }),
      );

    const downloaded = await twilioMod.TwilioWhatsAppAdapter.fetchMedia({
      mediaId: `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/SM1/Media/ME123`,
    });
    expect(downloaded).toEqual({ base64: jpg, mimeType: "image/jpeg" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstOpts] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [secondUrl, secondOpts] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(firstUrl).toContain("https://api.twilio.com/");
    expect(firstOpts.redirect).toBe("manual");
    expect((firstOpts.headers as Record<string, string>).Authorization).toMatch(/^Basic /);
    expect(secondUrl).toBe("https://media.twiliocdn.com/ME123?token=signed");
    expect(secondOpts.redirect).toBe("manual");
    expect(secondOpts.headers).toBeUndefined();

    // Rejects invalid magic bytes (e.g. PDF masquerading as image)
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://media.twiliocdn.com/ME999" },
        }),
      )
      .mockResolvedValueOnce(new Response("%PDF-1.7 fake passport", { status: 200 }));

    await expect(
      twilioMod.TwilioWhatsAppAdapter.fetchMedia({
        mediaId: `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/SM1/Media/ME999`,
      }),
    ).rejects.toBeInstanceOf(mediaMod.UnsupportedMediaError);
  });

  it("formats Twilio replies, splits messages >1,550 chars, and sends ContentSid payloads", async () => {
    const withMenu = twilioMod.formatTwilioBody({
      text: "Choose an option:",
      buttons: [
        { id: "/single", label: "1 Pilgrim" },
        { id: "/bulk", label: "Group" },
        { id: "pay", label: "Pay with Paystack", url: "https://checkout.paystack.com/abc" },
      ],
    });
    expect(withMenu).toContain("Reply with a number:\n1. 1 Pilgrim\n2. Group");
    expect(withMenu).toContain("👉 Pay with Paystack:\nhttps://checkout.paystack.com/abc");

    const suppressed = twilioMod.formatTwilioBody({
      text: "1. Package A\n2. Package B",
      buttons: [
        { id: "pkg_a", label: "Package A" },
        { id: "pay", label: "Open Portal", url: "https://flyraudah.com.ng" },
      ],
      suppressButtonMenu: true,
    });
    expect(suppressed).not.toContain("Reply with a number:");
    expect(suppressed).toContain("👉 Open Portal:\nhttps://flyraudah.com.ng");

    const longParagraphs = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: ${"Pilgrim details ".repeat(8)}`).join("\n\n");
    expect(longParagraphs.length).toBeGreaterThan(3000);
    const chunks = twilioMod.splitWhatsAppMessage(longParagraphs, 1550);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(1550);
      expect(chunk.length).toBeGreaterThan(0);
    }

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ sid: "SM_OUT" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);

    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", { text: "Receipt", paystackReceiptId: "receipt-test" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const mediaParams = new URLSearchParams(fetchMock.mock.calls[0][1].body);
    expect(mediaParams.get("MediaUrl")).toContain("/payments/receipts/FlyRaudah.pdf?");
    expect(mediaParams.has("Body")).toBe(false);
    fetchMock.mockClear();

    vi.stubEnv("TWILIO_JOURNEY_CONTENT_SID", "HX" + "b".repeat(32));
    try {
      await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
        text: "Update", journeyUpdate: {reference:"RDH-01", summary:"Visa submitted"},
      });
      const vars = new URLSearchParams(fetchMock.mock.calls[0][1].body);
      expect(JSON.parse(vars.get("ContentVariables")!)).toEqual({"1":"RDH-01", "2":"Visa submitted"});
    } finally { vi.unstubAllEnvs(); }
    fetchMock.mockClear();

    // ContentSid outbound payload
    const contentSid = "HX" + "c".repeat(32);
    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
      text: "Fallback body",
      twilioContent: {
        contentSid,
        variables: { "1": "RDH-TEST01", "2": "₦150,000" },
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(endpoint).toBe(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`);
    const sentParams = new URLSearchParams(String(init.body));
    expect(sentParams.get("From")).toBe("whatsapp:+14155238886");
    expect(sentParams.get("To")).toBe("whatsapp:+2348031234567");
    expect(sentParams.get("ContentSid")).toBe(contentSid);
    expect(JSON.parse(sentParams.get("ContentVariables")!)).toEqual({ "1": "RDH-TEST01", "2": "₦150,000" });

    // Multi-chunk plain text send
    fetchMock.mockClear();
    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", { text: longParagraphs });
    expect(fetchMock.mock.calls.length).toBe(chunks.length);
  });

  it("hardens Meta WhatsAppAdapter contact matching, list_reply parsing, and text fallbacks", async () => {
    const parsed = metaMod.WhatsAppAdapter.parseInbound({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [
                  { wa_id: "2348011111111", profile: { name: "First Contact" } },
                  { wa_id: "2348099999999", profile: { name: "Matched Pilgrim" } },
                ],
                messages: [
                  {
                    id: "wamid.1",
                    from: "2348099999999",
                    type: "interactive",
                    interactive: { list_reply: { id: "pkg_selected", title: "Umrah Tier 1" } },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      channelUserId: "2348099999999",
      displayName: "Matched Pilgrim",
      type: "button",
      text: "pkg_selected",
    });

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await metaMod.WhatsAppAdapter.sendReply("2348099999999", { text: "Receipt", paystackReceiptId: "receipt-test" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      type: "document", document: { filename: "FlyRaudah-Receipt.pdf", link: expect.stringContaining("FlyRaudah.pdf?") },
    });
    fetchMock.mockClear();

    vi.stubEnv("WHATSAPP_JOURNEY_TEMPLATE", "travel_update");
    try {
      await metaMod.WhatsAppAdapter.sendReply("2348099999999", {
        text:"Update", journeyUpdate:{reference:"RDH-01",summary:"Visa submitted"},
      });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).template.name).toBe("travel_update");
    } finally { vi.unstubAllEnvs(); }
    fetchMock.mockClear();

    // 1) <=3 buttons, <=1000 chars, no URL -> interactive buttons
    await metaMod.WhatsAppAdapter.sendReply("2348099999999", {
      text: "Confirm?",
      buttons: [
        { id: "confirm", label: "Yes, submit" },
        { id: "/cancel", label: "Cancel" },
      ],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).type).toBe("interactive");

    // 2) >3 buttons -> text fallback
    fetchMock.mockClear();
    await metaMod.WhatsAppAdapter.sendReply("2348099999999", {
      text: "Pick one:",
      buttons: [
        { id: "1", label: "A" },
        { id: "2", label: "B" },
        { id: "3", label: "C" },
        { id: "4", label: "D" },
      ],
    });
    const fourBtnBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(fourBtnBody.type).toBe("text");
    expect(fourBtnBody.text.body).toContain("4. D");

    // 3) >1000 chars -> text fallback
    fetchMock.mockClear();
    await metaMod.WhatsAppAdapter.sendReply("2348099999999", {
      text: "A".repeat(1050),
      buttons: [{ id: "confirm", label: "Confirm" }],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body)).type).toBe("text");

    // 4) URL button -> text fallback
    fetchMock.mockClear();
    await metaMod.WhatsAppAdapter.sendReply("2348099999999", {
      text: "Pay here:",
      buttons: [{ id: "pay", label: "Paystack", url: "https://checkout.paystack.com/xyz" }],
    });
    const urlBtnBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(urlBtnBody.type).toBe("text");
    expect(urlBtnBody.text.body).toContain("https://checkout.paystack.com/xyz");
  });

  it("extracts Telegram callback_query displayName/callbackQueryId and attaches reply_markup only on final chunk", async () => {
    const parsed = telegramMod.TelegramAdapter.parseInbound({
      update_id: 5001,
      callback_query: {
        id: "cbq-789",
        data: "instant_book",
        from: { first_name: "Amina", last_name: "Yusuf", username: "amina_y" },
        message: { chat: { id: 777001, type: "private" } },
      },
    });
    expect(parsed).toEqual([
      {
        channel: "telegram",
        channelUserId: "777001",
        channelMessageId: "5001",
        type: "button",
        text: "instant_book",
        displayName: "Amina Yusuf",
        telegramUsername: "amina_y",
        callbackQueryId: "cbq-789",
      },
    ]);

    const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const longText = Array.from({ length: 45 }, (_, i) => `Line ${i + 1}: ${"Raudah Travels Umrah itinerary details. ".repeat(3)}`).join("\n");
    expect(longText.length).toBeGreaterThan(4200);

    await telegramMod.TelegramAdapter.sendReply("777001", {
      text: longText,
      buttons: [{ id: "confirm", label: "Confirm" }],
    });

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    const payloads = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)));
    for (let i = 0; i < payloads.length - 1; i++) {
      expect(payloads[i].reply_markup).toBeUndefined();
      expect(payloads[i].text.length).toBeLessThanOrEqual(4000);
    }
    const last = payloads[payloads.length - 1];
    expect(last.reply_markup).toEqual({
      inline_keyboard: [[{ text: "Confirm", callback_data: "confirm" }]],
    });
  });

  it("falls back to plain Body when Twilio ContentSid returns HTTP 400 and surfaces (code 63016) without leaking credentials", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // 1. ContentSid returns HTTP 400 -> automatically falls back to plain Body
    const contentSid = "HX" + "d".repeat(32);
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 20404, message: "ContentSid not found" }), { status: 400 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ sid: "SM_FALLBACK_OK" }), { status: 201 }));

    await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
      text: "Your FlyRaudah payment link is ready!",
      twilioContent: {
        contentSid,
        variables: { "1": "RDH-FALLBACK", "2": "₦135,000" },
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstParams = new URLSearchParams(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    const secondParams = new URLSearchParams(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(firstParams.get("ContentSid")).toBe(contentSid);
    expect(firstParams.get("Body")).toBeNull();
    expect(secondParams.get("ContentSid")).toBeNull();
    expect(secondParams.get("Body")).toBe("Your FlyRaudah payment link is ready!");
    expect(secondParams.get("From")).toBe("whatsapp:+14155238886");
    expect(secondParams.get("To")).toBe("whatsapp:+2348031234567");

    // 2. HTTP 400 with Twilio code 63016 (outside 24h session window) surfaces (code 63016) with zero credential leakage
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 63016,
          message: `Outside 24h window for ${TWILIO_SID} token=${TWILIO_TOKEN} Basic dXNlcjpwYXNz`,
        }),
        { status: 400 },
      ),
    );

    let thrown: Error | undefined;
    try {
      await twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
        text: "Proactive Official Payment Receipt",
      });
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown!.message).toBe("Twilio send failed: HTTP 400 (code 63016)");
    expect(thrown!.message).toContain("(code 63016)");
    expect(thrown!.message).not.toContain(TWILIO_TOKEN);
    expect(thrown!.message).not.toContain(TWILIO_SID);
    expect(thrown!.message).not.toContain("Basic ");

    // 3. ContentSid HTTP 400 followed by plain Body HTTP 400 (code 63016) surfaces (code 63016) cleanly
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 20404 }), { status: 400 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ code: "63016", message: `Sensitive ${TWILIO_TOKEN}` }),
          { status: 400 },
        ),
      );

    await expect(
      twilioMod.TwilioWhatsAppAdapter.sendReply("2348031234567", {
        text: "Fallback message",
        twilioContent: { contentSid, variables: { "1": "RDH-63016" } },
      }),
    ).rejects.toThrow("Twilio send failed: HTTP 400 (code 63016)");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 4. Queue error sanitizer keeps (code 63016) while stripping URLs, SIDs, and auth secrets
    const sanitized = queue.sanitizeQueueError(
      `Twilio send failed: HTTP 400 (code 63016) https://api.twilio.com/Accounts/${TWILIO_SID} Basic c2VjcmV0 token=${TWILIO_TOKEN}`,
    );
    expect(sanitized).toContain("(code 63016)");
    expect(sanitized).not.toContain(TWILIO_SID);
    expect(sanitized).not.toContain(TWILIO_TOKEN);
    expect(sanitized).not.toContain("https://");
    expect(sanitized).not.toContain("c2VjcmV0");
  });
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 2. REAL POSTGRESQL + EXPRESS E2E LAYER
 * ═══════════════════════════════════════════════════════════════════════════ */

describe("real PostgreSQL + Express E2E layer", () => {
  beforeEach(() => {
    vi.spyOn(twilioMod.TwilioWhatsAppAdapter, "sendReply").mockImplementation(mocks.twilioSend);
    vi.spyOn(metaMod.WhatsAppAdapter, "sendReply").mockImplementation(mocks.metaSend);
    vi.spyOn(telegramMod.TelegramAdapter, "sendReply").mockImplementation(mocks.telegramSend);
    vi.spyOn(twilioMod.TwilioWhatsAppAdapter, "fetchMedia").mockResolvedValue({ base64: jpg, mimeType: "image/jpeg" });
    vi.spyOn(telegramMod.TelegramAdapter, "fetchMedia").mockResolvedValue({ base64: jpg, mimeType: "image/jpeg" });
  });

  it("tracks signed multipart delivery without replaying failed or delivered WhatsApp messages", async () => {
    const session = randomUUID(), phone="2348081234555";
    process.env.APP_URL="https://flyraudah.test";
    await dbModule.pool.query(`INSERT INTO ai_registration_sessions(id,channel,channel_user_id,status,expires_at)
      VALUES ($1,'whatsapp',$2,'approved',now()+interval '1 day')`,[session,phone]);
    let callback="";
    const first="SM"+"1".repeat(32), second="SM"+"2".repeat(32);
    mocks.twilioSend.mockImplementationOnce(async (_to,_reply,tracker) => {
      callback=tracker.url;
      tracker.accepted(first);
      tracker.accepted(second);
    });
    await queue.enqueueReply("whatsapp",phone,{text:"Update"},"delivery-test",session);
    await queue.processNextJob();
    const sendStatus = (sid:string, status:string, invalid=false, recipient=phone) => {
      const params={MessageSid:sid,MessageStatus:status,AccountSid:TWILIO_SID,To:"whatsapp:+"+recipient,ErrorCode:"63015"};
      const url=new URL(callback);
      return fetch(originUrl+url.pathname+url.search,{method:"POST",body:new URLSearchParams(params),
        headers:{"X-Twilio-Signature":invalid?"bad":twilioMod.computeTwilioSignature(TWILIO_TOKEN,callback,params)}});
    };
    const state=async()=> (await dbModule.pool.query("SELECT metadata->>'deliveryStatus' AS state FROM ai_registration_messages WHERE session_id=$1",[session])).rows[0].state;
    expect(await state()).toBe("accepted");
    expect((await sendStatus(first,"failed",true)).status).toBe(401);
    expect((await sendStatus(first,"failed",false,"9876543210")).status).toBe(204);
    await sendStatus("SM"+"4".repeat(32),"failed");
    expect(await state()).toBe("accepted");
    await sendStatus(first,"read");
    await sendStatus(first,"failed");
    await sendStatus(second,"sent");
    expect(await state()).toBe("sent");
    await Promise.all([sendStatus(second,"undelivered"),sendStatus(second,"undelivered")]);
    await sendStatus(second,"sent");
    expect(await state()).toBe("failed");
    const job=(await dbModule.pool.query("SELECT id,status,payload FROM ai_registration_jobs WHERE dedupe_key='delivery-test'")).rows[0];
    expect(job).toMatchObject({status:"failed",payload:{}});
    expect((await api("/admin/ai-registrations/jobs/"+job.id+"/retry","POST",{},"clerk-admin")).status).toBe(409);
    expect((await dbModule.pool.query("SELECT needs_assistance FROM ai_registration_sessions WHERE id=$1",[session])).rows[0].needs_assistance).toBe(true);
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
  });

  it("does not replay accepted WhatsApp chunks on a later failure", async () => {
    process.env.APP_URL="https://flyraudah.test";
    mocks.twilioSend.mockImplementationOnce(async (_to,_reply,tracker) => {
      tracker.accepted("SM"+"1".repeat(32));
      throw new Error("second part failed");
    });
    await queue.enqueueReply("whatsapp","2348012341234",{text:"Update"},"partially-accepted");
    await queue.processNextJob();
    const result = await dbModule.pool.query("SELECT status,payload FROM ai_registration_jobs WHERE dedupe_key='partially-accepted'");
    expect(result.rows[0]).toEqual({status:"failed",payload:{}});
    expect(await queue.processNextJob()).toBe(false);
  });

  it("honours STOP before processing a queued broadcast and keeps reminder consent separate",async()=>{
    const user="2348012341234";
    await queue.enqueueReply("whatsapp",user,{text:"Package"},"broadcast:one:wa");
    const inbound=(text:string)=>({type:"text" as const,text,channel:"whatsapp" as const,channelUserId:user,channelMessageId:randomUUID()});
    await queue.enqueueInbound([inbound("STOP")]);
    await queue.processNextJob();
    expect(mocks.twilioSend).not.toHaveBeenCalled();
    await queue.enqueueInbound([inbound("/resume_reminders")]);
    await queue.enqueueReply("whatsapp",user,{text:"Package"},"broadcast:two:wa");
    for(let i=0;i<10 && await queue.processNextJob();i++);
    const rows=await dbModule.pool.query("SELECT last_error FROM ai_registration_jobs WHERE dedupe_key LIKE 'broadcast:%'");
    expect(rows.rows.map(r=>r.last_error)).toEqual(["Skipped by recipient preference","Skipped by recipient preference"]);
    expect((await dbModule.pool.query("SELECT metadata FROM ai_registration_audit WHERE event='channel_preference'")).rows[0].metadata).toMatchObject({paused:false,broadcastsBlocked:true});
  });

  it("drains ordered channel bursts across workers with retry isolation", async () => {
    const size = process.env.CHANNEL_BENCHMARK === "1" ? 10000 : 100;
    const senders = size / 10;
    const start = performance.now();
    await dbModule.pool.query(`INSERT INTO ai_registration_jobs
      (dedupe_key,direction,channel,channel_user_id,payload)
      SELECT 'synthetic:'||n, 'outbound', 'telegram', sender,
        jsonb_build_object('text',n::text)
      FROM (SELECT n, (CASE WHEN n <= $1 / 20 THEN 0 ELSE n % $2 END)::text AS sender
        FROM generate_series(1,$1::integer) n) batch ORDER BY n
      ON CONFLICT (dedupe_key) DO NOTHING`, [size, senders]);
    const sent = new Set<number>();
    const latest = new Map<string, number>();
    const errors: string[] = [];
    let offline = true;
    mocks.telegramSend.mockImplementation(async (id: string, reply: { text: string }) => {
      if (id === "0" && offline) throw new Error("synthetic temporary outage");
      const n = Number(reply.text);
      if (sent.has(n) || n <= (latest.get(id) ?? 0)) errors.push(reply.text);
      sent.add(n);
      latest.set(id,n);
    });
    const drain = async () => { while (await queue.processNextJob()) { /* work until empty */ } };
    try {
      await queue.processNextJob();
      await dbModule.pool.query("UPDATE ai_registration_jobs SET available_at=now()+interval '1 hour' WHERE attempts=1");
      await Promise.all([drain(),drain()]);
      expect(latest.size).toBe(senders-1);
      expect(latest.has("0")).toBe(false);
      offline = false;
      await dbModule.pool.query("UPDATE ai_registration_jobs SET available_at=now() WHERE attempts=1");
      await Promise.all([drain(),drain()]);
      expect(errors).toEqual([]);
      expect(sent.size).toBe(size);
      expect(latest.size).toBe(senders);
      const totals = await dbModule.pool.query("SELECT count(*)::int AS done, sum(attempts)::int AS retries FROM ai_registration_jobs WHERE status='completed' AND payload='{}'::jsonb");
      expect(totals.rows[0]).toEqual({done:size,retries:1});
      if (size === 10000) process.stdout.write("Channel benchmark ms: "+Math.round(performance.now()-start)+"\n");
    } finally { mocks.telegramSend.mockReset(); }
  }, 600000);

  async function postTwilioWebhook(
    routePath: "/whatsapp/twilio/webhook" | "/whatsapp/webhook",
    params: Record<string, string>,
    signatureOverride?: string,
  ) {
    const fullUrl = `${originUrl}/api${routePath}`;
    const sig = signatureOverride ?? twilioMod.computeTwilioSignature(TWILIO_TOKEN, fullUrl, params);
    return fetch(`${baseUrl}${routePath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": sig,
      },
      body: new URLSearchParams(params).toString(),
    });
  }

  async function waTurn(
    sender: string,
    text: string,
    type: "text" | "image" | "button" = "text",
    mediaBase64 = jpg,
  ) {
    await queue.enqueueInbound([
      {
        channel: "whatsapp",
        channelUserId: sender,
        phone: sender,
        displayName: "WA User",
        channelMessageId: `SM_${++sequence}`,
        type,
        text: type === "image" ? undefined : text,
        ...(type === "image" ? { mediaBase64, mediaMimeType: "image/jpeg" } : {}),
      },
    ]);
    await drainQueue();
  }

  async function tgTurn(
    sender: string,
    text: string,
    type: "text" | "image" | "button" = "text",
    mediaBase64 = jpg,
  ) {
    await queue.enqueueInbound([
      {
        channel: "telegram",
        channelUserId: sender,
        displayName: "TG User",
        telegramUsername: `tg_${sender}`,
        channelMessageId: String(++sequence),
        type,
        text: type === "image" ? undefined : text,
        ...(type === "image" ? { mediaBase64, mediaMimeType: "image/jpeg" } : {}),
      },
    ]);
    await drainQueue();
  }

  it("verifies Twilio webhooks on both endpoints, returns TwiML, and hot-switches between Twilio and Meta", async () => {
    const badRes = await postTwilioWebhook(
      "/whatsapp/twilio/webhook",
      { MessageSid: "SM_BAD", From: "whatsapp:+2348031234567", Body: "/start" },
      "invalid-signature",
    );
    expect(badRes.status).toBe(401);

    const twilioRes = await postTwilioWebhook("/whatsapp/twilio/webhook", {
      MessageSid: "SM_TWILIO_1",
      From: "whatsapp:+2348031234567",
      ProfileName: "Aisha",
      Body: "/start",
      NumMedia: "0",
    });
    expect(twilioRes.status).toBe(200);
    expect(twilioRes.headers.get("content-type")).toContain("text/xml");
    expect(await twilioRes.text()).toBe("<Response/>");

    // Shared /api/whatsapp/webhook auto-routes Twilio form requests too
    const sharedTwilioRes = await postTwilioWebhook("/whatsapp/webhook", {
      MessageSid: "SM_TWILIO_2",
      From: "whatsapp:+2348031234567",
      ProfileName: "Aisha",
      Body: "/status",
      NumMedia: "0",
    });
    expect(sharedTwilioRes.status).toBe(200);
    expect(sharedTwilioRes.headers.get("content-type")).toContain("text/xml");
    expect(await sharedTwilioRes.text()).toBe("<Response/>");

    const jobs = (await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE channel='whatsapp'")).rows;
    expect(jobs).toHaveLength(2);

    await drainQueue();
    expect(mocks.twilioSend).toHaveBeenCalled();
    expect(mocks.metaSend).not.toHaveBeenCalled();

    // Hot-switch provider to Meta via admin API
    const switchToMeta = await api("/admin/registration-settings", "PUT", {
      enabled: true,
      whatsappProvider: "meta",
    });
    expect(switchToMeta.status, switchToMeta.ok ? undefined : await switchToMeta.text()).toBe(200);

    mocks.twilioSend.mockClear();
    mocks.metaSend.mockClear();

    const metaPayload = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "2348090001111", profile: { name: "Meta Pilgrim" } }],
                messages: [{ id: "wamid.meta.1", from: "2348090001111", type: "text", text: { body: "/start" } }],
              },
            },
          ],
        },
      ],
    });
    const metaSig = createHmac("sha256", META_SECRET).update(metaPayload).digest("hex");

    expect(
      (
        await fetch(`${baseUrl}/whatsapp/webhook`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Hub-Signature-256": "sha256=" + "0".repeat(64) },
          body: metaPayload,
        })
      ).status,
    ).toBe(401);

    const metaOk = await fetch(`${baseUrl}/whatsapp/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${metaSig}` },
      body: metaPayload,
    });
    expect(metaOk.status).toBe(200);
    expect(await metaOk.json()).toEqual({ received: true });

    await drainQueue();
    expect(mocks.metaSend).toHaveBeenCalledTimes(1);
    expect(mocks.twilioSend).not.toHaveBeenCalled();

    // Hot-switch back to Twilio
    expect((await api("/admin/registration-settings", "PUT", { whatsappProvider: "twilio" })).status).toBe(200);
    mocks.twilioSend.mockClear();
    mocks.metaSend.mockClear();

    await postTwilioWebhook("/whatsapp/twilio/webhook", {
      MessageSid: "SM_TWILIO_3",
      From: "whatsapp:+2348090002222",
      Body: "/start",
    });
    await drainQueue();
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    expect(mocks.metaSend).not.toHaveBeenCalled();
  });

  it("exposes GET /api/public/channel-registration cleanly across disabled, Twilio, and Telegram states with zero secrets", async () => {
    // 1) Disabled state
    expect((await api("/admin/registration-settings", "PUT", { enabled: false })).status).toBe(200);
    const disabledRes = await fetch(`${baseUrl}/public/channel-registration`);
    expect(disabledRes.status).toBe(200);
    const disabledBody = await disabledRes.json();
    expect(disabledBody).toMatchObject({
      enabled: false,
      whatsappEnabled: false,
      telegramEnabled: false,
      whatsappUrl: null,
      telegramUrl: null,
    });

    // 2) Twilio enabled, Telegram username cleared
    expect(
      (
        await api("/admin/registration-settings", "PUT", {
          enabled: true,
          whatsappProvider: "twilio",
          twilioAccountSid: TWILIO_SID,
          twilioAuthToken: TWILIO_TOKEN,
          twilioWhatsAppNumber: TWILIO_NUMBER,
          telegramBotUsername: "",
        })
      ).status,
    ).toBe(200);

    const twilioOnly = await fetch(`${baseUrl}/public/channel-registration`).then((r) => r.json());
    expect(twilioOnly).toMatchObject({
      enabled: true,
      whatsappEnabled: true,
      whatsappProvider: "twilio",
      whatsappNumber: "14155238886",
      whatsappSandbox: true,
      whatsappStartText: "Join total-lead",
      telegramEnabled: false,
      telegramUrl: null,
    });
    expect(twilioOnly.whatsappUrl).toBe("https://wa.me/14155238886?text=Join%20total-lead");

    // 3) Both Twilio and Telegram enabled + custom editable WhatsApp start message
    expect(
      (
        await api("/admin/registration-settings", "PUT", {
          enabled: true,
          telegramBotUsername: "@flyraudah_reg_bot",
          whatsappStartMessage: "Join custom-code",
        })
      ).status,
    ).toBe(200);

    const both = await fetch(`${baseUrl}/public/channel-registration`).then((r) => r.json());
    expect(both).toMatchObject({
      enabled: true,
      whatsappEnabled: true,
      whatsappStartText: "Join custom-code",
      whatsappUrl: "https://wa.me/14155238886?text=Join%20custom-code",
      telegramEnabled: true,
      telegramBotUsername: "flyraudah_reg_bot",
      telegramUrl: "https://t.me/flyraudah_reg_bot",
    });

    // Clear custom override back to automatic sandbox default
    expect(
      (
        await api("/admin/registration-settings", "PUT", {
          whatsappStartMessage: "",
        })
      ).status,
    ).toBe(200);

    const serialized = JSON.stringify(both);
    for (const secret of [TWILIO_TOKEN, META_TOKEN, META_SECRET, META_VERIFY, TG_TOKEN, TG_SECRET]) {
      expect(serialized).not.toContain(secret);
    }
    expect(both).not.toHaveProperty("twilioAuthToken");
    expect(both).not.toHaveProperty("telegramBotToken");
  });

  it("Umrah request picks a live tier and suitable date, then submits two distinct pilgrims without reusing a passport", async () => {
    const sender = "2348078112233";
    const last = () => String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    const sessions = async () => (await dbModule.pool.query(
      "SELECT * FROM ai_registration_sessions WHERE channel_user_id=$1 ORDER BY created_at", [sender],
    )).rows;
    await dbModule.pool.query("UPDATE packages SET capacity=1");
    await dbModule.pool.query("UPDATE packages SET name='Economy Umrah', price=2700000, capacity=2 WHERE id=$1", [packageIds[0]]);
    await dbModule.pool.query("UPDATE packages SET name='Luxury Umrah', price=3000000, capacity=2 WHERE id=$1", [packageIds[1]]);
    await dbModule.pool.query("UPDATE packages SET type='hajj', capacity=20 WHERE id=$1", [packageIds[2]]);
    await dbModule.pool.query("UPDATE packages SET countdown_enabled=true, countdown_expiry='2021-01-01', capacity=20 WHERE id=$1", [packageIds[3]]);
    const date = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO package_dates (id, package_id, outbound, outbound_route, return_date, return_route, airline, capacity, status)
       VALUES ($1, $3, '2027-02-10', 'KANO-JEDDAH', '2027-02-24', 'MADINAH-KANO', 'Air Peace', 1, 'open'),
              ($2, $3, '2027-02-18', 'ABUJA-MADINAH', '2027-03-04', 'JEDDAH-ABUJA', 'EgyptAir', 2, 'open')`,
      [randomUUID(), date, packageIds[1]],
    );
    await waTurn(sender, "Umrah for two, please");
    expect(last()).toContain("Umrah for 2 pilgrims");
    expect(last()).toContain("₦5,400,000 for 2");
    expect(last()).toContain("₦6,000,000 for 2");
    expect(last()).toContain("paid for separately");
    expect(last()).not.toContain("Umrah Tier");
    const group = (await sessions())[0].collected_data.bulkId;
    expect(group).toBeTruthy();
    await waTurn(sender, "Umrah for two, please");
    expect((await sessions())[0].collected_data.bulkId).toBe(group);
    await waTurn(sender, "Luxury");
    expect(last()).toContain("EgyptAir");
    expect(last()).not.toContain("Air Peace");
    await waTurn(sender, "18 February");
    expect(last()).toContain("₦6,000,000 before extras");
    expect((await sessions())[0].collected_data.packageDateId).toBe(date);
    await waTurn(sender, "18 February");
    expect((await sessions())[0].collected_data.fullName).toBeUndefined();
    await waTurn(sender, "Musa Kano");
    await waTurn(sender, "1");
    await waTurn(sender, "", "image");
    expect(last()).toContain("Musa Kano");
    await waTurn(sender, "confirm");
    expect(last()).toContain("Pilgrim 2 of 2");
    await waTurn(sender, "confirm");
    const next = (await sessions())[1];
    expect(next.current_step).toBe("awaiting_name");
    expect(next.collected_data).toMatchObject({ bulkId: group, bulkIndex: 2, packageDateId: date, packageId: packageIds[1], phone: "+" + sender });
    expect(next.collected_data.fullName).toBeUndefined();
    expect(next.passport_image_r2_key).toBeNull();
    mocks.extract.mockResolvedValueOnce({
      ok: true, provider: "gemini", fallbackTriggered: false,
      data: { isAcceptableQuality: true, firstName: "Ali", lastName: "Bello", documentNumber: "A80012456",
        nationality: "NIGERIAN", dateOfBirth: "1992-05-12", sex: "M", dateOfIssue: "2024-01-01", dateOfExpiry: "2030-01-01" },
    });
    await waTurn(sender, "Ali Bello");
    await waTurn(sender, "", "image", jpgAlt);
    await waTurn(sender, "confirm");
    const subs = (await dbModule.pool.query("SELECT snapshot FROM ai_registration_submissions")).rows;
    expect(subs.map(s => s.snapshot.fullName).sort()).toEqual(["Ali Bello", "Musa Kano"]);
    for (const sub of subs) {
      expect(sub.snapshot).toMatchObject({ packageId: packageIds[1], packageDateId: date, bulkId: group });
      expect(sub.snapshot.umrahPartySize).toBeUndefined();
    }
  });

  it("Umrah request initiates one full Paystack checkout per distinct booking, only after commit", async () => {
    const sender = "2348078112236";
    await dbModule.pool.query("UPDATE packages SET capacity=2 WHERE id=$1", [packageIds[0]]);
    const { registrationTransaction } = await import("../src/services/registration/database");
    const { handleInboundMessage } = await import("../src/services/registration/RegistrationAgentService");
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_group"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_group"'::jsonb),
        ($4, 'ai_registration_config', '{"autoApproveCleanRegistrations":true}'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    );
    const checkouts: Array<{ amount: number; currency: string; reference: string }> = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      if (String(input).endsWith("/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (!String(input).endsWith("/transaction/initialize")) throw new Error("Unexpected network request");
      const body = JSON.parse(String(init?.body));
      checkouts.push(body);
      return Response.json({ status: true, data: {
        authorization_url: "https://checkout.paystack.com/group-" + checkouts.length,
        access_code: "group_ac_" + checkouts.length, reference: body.reference,
      } });
    });
    await waTurn(sender, "Umrah for two, please");
    await waTurn(sender, "1");
    await waTurn(sender, "Musa Kano");
    await waTurn(sender, "1");
    await waTurn(sender, "", "image", jpg);
    const confirm = () => handleInboundMessage({ channel: "whatsapp", channelUserId: sender,
      phone: sender, channelMessageId: "confirm-one", type: "text", text: "confirm" });
    await expect(registrationTransaction(async () => {
      const result = await confirm();
      expect(result.reply?.text).toContain("Confirmed & Booked");
      throw new Error("simulate rollback");
    })).rejects.toThrow("simulate rollback");
    expect(checkouts).toHaveLength(0);
    await registrationTransaction(async () => {
      await confirm();
      expect(checkouts).toHaveLength(0);
    });
    expect((await confirm()).deduped).toBe(true);
    const expectDelivered = async (n: number) => vi.waitFor(async () => {
      await drainQueue();
      expect(mocks.twilioSend.mock.calls.some(([to, reply]) =>
        to === sender && reply?.text?.includes("https://checkout.paystack.com/group-" + n)
      )).toBe(true);
    }, { timeout: 10000, interval: 100 });
    await expectDelivered(1);
    mocks.extract.mockResolvedValueOnce({
      ok: true, provider: "gemini", fallbackTriggered: false,
      data: { isAcceptableQuality: true, firstName: "Ali", lastName: "Bello", documentNumber: "A80012456",
        nationality: "NIGERIAN", dateOfBirth: "1992-05-12", sex: "M", dateOfIssue: "2024-01-01", dateOfExpiry: "2030-01-01" },
    });
    await waTurn(sender, "Ali Bello");
    await waTurn(sender, "", "image", jpgAlt);
    await waTurn(sender, "confirm");
    expect((await dbModule.pool.query("SELECT id FROM bookings")).rowCount).toBe(2);
    await expectDelivered(2);
    expect(checkouts).toHaveLength(2);
    expect(new Set(checkouts.map(c => c.reference)).size).toBe(2);
    for (const c of checkouts) expect(c).toMatchObject({ currency: "NGN", amount: 15000000 });
    const payments = (await dbModule.pool.query("SELECT booking_id, amount, status FROM payments")).rows;
    expect(new Set(payments.map(p => p.booking_id)).size).toBe(2);
    expect(payments.every(p => p.status === "pending" && Number(p.amount) === 150000)).toBe(true);
  });

  it("Umrah request avoids ambiguous tiers, stale package and flight picks and preserves an in-progress registration", async () => {
    const sender = "2348078112234";
    const last = () => String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    const data = async () => (await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0].collected_data;
    await dbModule.pool.query("UPDATE packages SET name='Luxury ' || name");
    await waTurn(sender, "Umrah for 21");
    expect(last()).toContain("1–20");
    await waTurn(sender, "Umrah for 2");
    await waTurn(sender, "Luxury");
    expect(last()).toContain("Several packages match");
    expect((await data()).packageId).toBeUndefined();
    await dbModule.pool.query("UPDATE packages SET capacity=1 WHERE id=$1", [packageIds[0]]);
    await waTurn(sender, "1");
    expect((await data()).packageId).toBeUndefined();
    await dbModule.pool.query(
      `INSERT INTO package_dates (id, package_id, outbound, outbound_route, return_date, return_route, airline, capacity, status)
       VALUES ($1, $2, '2027-02-10', 'KANO-JEDDAH', '2027-02-24', 'MADINAH-KANO', 'Air Peace', 2, 'open')`,
      [randomUUID(), packageIds[1]],
    );
    await waTurn(sender, "1");
    expect(last()).toContain("Air Peace");
    await dbModule.pool.query("UPDATE package_dates SET capacity=1 WHERE package_id=$1", [packageIds[1]]);
    await waTurn(sender, "1");
    expect(last()).toContain("No listed departure");
    expect((await data()).packageId).toBeUndefined();
    await waTurn(sender, "2");
    await waTurn(sender, "Aisha Musa");
    await waTurn(sender, "Umrah for 3");
    expect(await data()).toMatchObject({ fullName: "Aisha Musa", bulkSize: 2, packageId: packageIds[2] });
  });

  it("Umrah request keeps dates unambiguous and respects takeover and mixed-age enquiries", async () => {
    const sender = "2348078112237";
    const last = () => String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    const data = async () => (await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0].collected_data;
    await waTurn(sender, "Umrah for 2 children");
    expect((await data()).fullName).toBeUndefined();
    expect(last()).toContain("/human");
    await dbModule.pool.query(
      `INSERT INTO package_dates (id, package_id, outbound, outbound_route, return_date, return_route, airline, capacity, status)
       VALUES ($1, $3, '2027-02-18', 'KANO-JEDDAH', '2027-02-24', 'MADINAH-KANO', 'Air Peace', 2, 'open'),
              ($2, $3, '2027-02-18', 'ABUJA-MADINAH', '2027-03-04', 'JEDDAH-ABUJA', 'EgyptAir', 2, 'open')`,
      [randomUUID(), randomUUID(), packageIds[0]],
    );
    await waTurn(sender, "Umrah for two");
    await waTurn(sender, "1");
    await waTurn(sender, "18 Feb 2027");
    expect(last()).toContain("Several flights");
    expect((await data()).packageDateId).toBeUndefined();
    await waTurn(sender, "2");
    expect((await data()).departureCity).toBe("Abuja");
    await waTurn(sender, "/human");
    const before = mocks.twilioSend.mock.calls.length;
    await waTurn(sender, "Umrah for three");
    expect(mocks.twilioSend.mock.calls.length).toBe(before);
    expect((await data()).bulkSize).toBe(2);
  });

  it("Umrah request serializes simultaneous turns and ignores replays after a cancellation before creating another draft", async () => {
    const { handleInboundMessage } = await import("../src/services/registration/RegistrationAgentService");
    const sender = "2348078112235";
    const send = (id: string, text: string) => handleInboundMessage({
      channel: "whatsapp", channelUserId: sender, phone: sender, displayName: "WA User",
      channelMessageId: id, type: "text", text,
    });
    const same = () => send("same-message", "Umrah for two, please");
    const turns = await Promise.all([same(), same(), same()]);
    expect(turns.filter(t => !t.deduped)).toHaveLength(1);
    expect(new Set(turns.map(t => t.session.id)).size).toBe(1);
    await send("cancel-message", "/cancel");
    expect((await same()).deduped).toBe(true);
    const sessions = (await dbModule.pool.query("SELECT status FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows;
    expect(sessions).toEqual([{ status: "cancelled" }]);
  });

  it("handles Normal User smooth flow: pkg deep link, Nigerian name, 1-tap phone, pagination, edit package, /back, OCR quality feedback, and pending_review", async () => {
    const sender = "2348031234567";

    // 1. /start pkg_<id> pre-selects package
    await waTurn(sender, `/start pkg_${packageIds[0]}`);
    const deepLinkReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(deepLinkReply?.text).toContain("Umrah Tier 1");

    // 2. Nigerian name "Musa Kano" must NOT be hijacked by company Q&A
    await waTurn(sender, "Musa Kano");
    let session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0];
    expect(session.collected_data.fullName).toBe("Musa Kano");
    expect(session.current_step).toBe("awaiting_contact");
    const phonePrompt = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(phonePrompt?.buttons?.some((b: any) => b.id === "use_my_phone")).toBe(true);

    // 3. WhatsApp 1-tap use_my_phone via "1"
    await waTurn(sender, "1");
    session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0];
    expect(session.collected_data.phone).toBe("+2348031234567");
    expect(session.current_step).toBe("awaiting_passport_image");

    // 4. "edit package" re-opens package list with pagination (7 active packages -> 2 pages)
    await waTurn(sender, "edit package");
    const page1 = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(page1?.text).toContain("Page 1 of 2");
    expect(page1?.text).toContain("Umrah Tier 1");
    expect(page1?.text).toContain("Reply N for more packages");
    expect(page1?.suppressButtonMenu).toBe(true);

    // Next page ("N") -> Page 2 of 2
    await waTurn(sender, "N");
    const page2 = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(page2?.text).toContain("Page 2 of 2");
    expect(page2?.text).toContain("Umrah Tier 6");
    expect(page2?.text).toContain("Reply P for previous packages");

    // Previous page ("P") -> Page 1 of 2
    await waTurn(sender, "P");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Page 1 of 2");

    // Numbered selection ("2" -> 2nd package on Page 1)
    await waTurn(sender, "2");
    session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0];
    expect(session.collected_data.packageId).toBe(packageIds[1]);
    expect(session.current_step).toBe("awaiting_passport_image");

    // 5. /back returns from awaiting_passport_image to awaiting_package
    await waTurn(sender, "/back");
    session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0];
    expect(session.current_step).toBe("awaiting_package");
    expect(session.collected_data.packageId).toBeUndefined();

    // Select package 1 again
    await waTurn(sender, "1");

    // 6. OCR quality rejection feedback is surfaced clearly in the reply
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: false,
        rejectionReason: "Heavy glare across the passport MRZ line. Retake without flash.",
      },
    });
    await waTurn(sender, "", "image", jpg);
    const qualityReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(qualityReply?.text).toContain("Heavy glare across the passport MRZ line");
    session = (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0];
    expect(session.current_step).toBe("awaiting_passport_image");

    // 7. Clear passport upload -> confirmation -> submit pending_review
    await waTurn(sender, "", "image", jpg);
    const confirmPrompt = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(confirmPrompt?.text).toContain("Musa Kano");
    expect(confirmPrompt?.text).not.toContain("A90011223");
    expect(confirmPrompt?.text).toContain("••••223");

    await waTurn(sender, "1"); // quickChoice for "confirm"
    const submissions = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows;
    expect(submissions).toHaveLength(1);
    expect(submissions[0].status).toBe("pending_review");
    expect(submissions[0].snapshot).toMatchObject({
      fullName: "Musa Kano",
      phone: "+2348031234567",
      packageId: packageIds[0],
    });
  });

  it("handles Agent flow: portal LINK code, WhatsApp /agent phone verification, agent attribution, packageId: null approval, /my, and /logout", async () => {
    // 1. Agent generates portal 1-tap link code
    const codeRes = await api("/channel-links/code", "POST", {}, "clerk-agent");
    expect(codeRes.status).toBe(200);
    const codeData = await codeRes.json();
    expect(codeData.code).toMatch(/^LINK-[A-Z0-9]{6}$/);
    expect(codeData.whatsappUrl).toContain(`text=${encodeURIComponent(codeData.code)}`);
    expect(codeData.telegramUrl).toContain(`start=${encodeURIComponent(codeData.code)}`);

    // 2. 1-tap Telegram redemption via /start LINK-XXXXXX
    await tgTurn("tg-agent-1", `/start ${codeData.code}`);
    const tgLinkedReply = mocks.telegramSend.mock.calls.at(-1)?.[1];
    expect(tgLinkedReply?.text).toContain("Connected as Travel Agent");
    expect(tgLinkedReply?.text).toContain("Kano Al-Huda Travels");

    // Verify GET /api/channel-links reflects linked Telegram account
    const linksRes = await api("/channel-links", "GET", undefined, "clerk-agent");
    expect(linksRes.status).toBe(200);
    const linksBody = await linksRes.json();
    expect(linksBody.role).toBe("agent");
    expect(linksBody.agentCode).toBe("AGT-777");
    expect(linksBody.links).toHaveLength(1);
    expect(linksBody.links[0].channel).toBe("telegram");

    // 3. WhatsApp /agent CODE rejects mismatched phone AND rejects Telegram with needsPortalCode
    const mismatchDirect = await identityMod.linkByAgentCode("whatsapp", "2348099999999", "AGT-777", "2348099999999");
    expect(mismatchDirect).toMatchObject({ ok: false, needsPortalCode: true });

    const telegramDirect = await identityMod.linkByAgentCode("telegram", "tg-other", "AGT-777", "08055551234");
    expect(telegramDirect).toMatchObject({ ok: false, needsPortalCode: true });

    await waTurn("2348099999999", "/agent AGT-777");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toMatch(/Agent Portal|Link Code/i);

    // 4. WhatsApp /agent CODE succeeds from matching agent phone (08055551234 -> 2348055551234)
    const waAgent = "2348055551234";
    await waTurn(waAgent, "/agent AGT-777");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Connected as Travel Agent");

    // 5. Agent registers a client choosing "0" (Let staff choose -> packageId: null in snapshot)
    await waTurn(waAgent, "Zainab Umar");
    await waTurn(waAgent, "08077778888");
    await waTurn(waAgent, "0"); // staff_assign
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Zainab",
        lastName: "Umar",
        documentNumber: "A55443322",
        nationality: "NIGERIAN",
        dateOfBirth: "1988-03-20",
        sex: "F",
        dateOfIssue: "2024-02-01",
        dateOfExpiry: "2030-02-01",
      },
    });
    await waTurn(waAgent, "", "image", jpg);
    await waTurn(waAgent, "confirm");

    const sub = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows[0];
    expect(sub.status).toBe("pending_review");
    expect(sub.snapshot).toMatchObject({
      actorRole: "agent",
      agentId,
      agentName: "Kano Al-Huda Travels",
      packageId: null,
    });

    // List endpoint exposes agent attribution metadata
    const listRes = await api("/admin/ai-registrations", "GET", undefined, "clerk-admin").then((r) => r.json());
    expect(listRes.submissions[0]).toMatchObject({
      actorRole: "agent",
      agentId,
      agentName: "Kano Al-Huda Travels",
    });

    // Staff approves while assigning a real package (verifies snapshot.packageId: null is handled cleanly)
    const approveRes = await api(`/admin/ai-registrations/${sub.id}/approve`, "POST", { packageId: packageIds[0] }, "clerk-admin");
    expect(approveRes.status, approveRes.ok ? undefined : await approveRes.text()).toBe(200);
    const { booking } = await approveRes.json();
    expect(booking.agentId).toBe(agentId);
    const commissions = (await dbModule.pool.query("SELECT * FROM commissions WHERE booking_id=$1", [booking.id])).rows;
    expect(commissions).toHaveLength(1);
    expect(commissions[0].agent_id).toBe(agentId);

    // 6. /my lists recent submissions with booking reference
    await waTurn(waAgent, "/my");
    const myReply = mocks.twilioSend.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(myReply).toContain("Zainab Umar");
    expect(myReply).toContain(booking.reference);

    // 7. /logout unlinks the WhatsApp chat cleanly
    await waTurn(waAgent, "/logout");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Disconnected");
    const remainingWaLinks = (
      await dbModule.pool.query("SELECT * FROM ai_channel_links WHERE channel='whatsapp' AND channel_user_id=$1", [waAgent])
    ).rows;
    expect(remainingWaLinks).toHaveLength(0);
  });

  it("handles Staff flow: instant_book, /bulk 2 chaining, duplicate_confirmed fallback, review queue choice, and passport file streaming", async () => {
    // 1. Staff generates portal link code and connects WhatsApp
    const codeRes = await api("/channel-links/code", "POST", {}, "clerk-staff");
    expect(codeRes.status).toBe(200);
    const { code } = await codeRes.json();

    const staffWa = "2348022220000";
    await waTurn(staffWa, code);
    const linkedReply = mocks.twilioSend.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(linkedReply).toContain("Connected as Staff");
    expect(linkedReply).toContain("Direct Booking is active");

    // 2. Start /bulk 2 and complete Pilgrim 1
    await waTurn(staffWa, "/bulk 2");
    await waTurn(staffWa, "Sadiq Bello");
    await waTurn(staffWa, "08031112222");
    await waTurn(staffWa, "1");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Sadiq",
        lastName: "Bello",
        documentNumber: "P10000001",
        nationality: "NIGERIAN",
        dateOfBirth: "1985-07-10",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2030-01-01",
      },
    });
    await waTurn(staffWa, "", "image", jpg);

    // Confirmation offers instant_book, confirm (review queue), optional special_req, and /cancel
    const confirmReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(confirmReply?.buttons?.map((b: any) => b.id)).toEqual(["instant_book", "confirm", "special_req", "/cancel"]);

    // 3. Tap instant_book -> creates booking RDH-... + approved submission immediately AND chains to Pilgrim 2
    await waTurn(staffWa, "instant_book", "button");
    const instantReply = mocks.twilioSend.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(instantReply).toContain("Pilgrim 1 Booked");
    expect(instantReply).toMatch(/RDH-[A-Z0-9]+/);
    expect(instantReply).toContain("Pilgrim 2 of 2");

    const bookingsAfter1 = (await dbModule.pool.query("SELECT * FROM bookings")).rows;
    expect(bookingsAfter1).toHaveLength(1);
    const instantBooking = bookingsAfter1[0];
    expect(instantBooking.reference).toMatch(/^RDH-/);
    expect(instantBooking.source).toBe("whatsapp_ai");
    expect(instantBooking.review_status).toBe("approved");
    expect(instantBooking.registered_by_staff_id).toBe(staffProfileId);
    expect(instantBooking.reviewed_by_id).toBe(staffProfileId);

    const subsAfter1 = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows;
    expect(subsAfter1).toHaveLength(1);
    expect(subsAfter1[0].status).toBe("approved");
    expect(subsAfter1[0].booking_id).toBe(instantBooking.id);

    // Verify collecting session chained cleanly to Pilgrim 2 with phone & packageId preserved
    const p2Session = (
      await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE status='collecting'")
    ).rows[0];
    expect(p2Session.collected_data).toMatchObject({
      bulkIndex: 2,
      bulkSize: 2,
      phone: "08031112222",
      packageId: packageIds[0],
    });

    // 4. Pilgrim 2 sends duplicate passport (same doc number & image) -> instant_book safely falls back to pending_review
    await waTurn(staffWa, "Sadiq Duplicate");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Sadiq",
        lastName: "Duplicate",
        documentNumber: "P10000001",
        nationality: "NIGERIAN",
        dateOfBirth: "1985-07-10",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2030-01-01",
      },
    });
    await waTurn(staffWa, "", "image", jpg);
    await waTurn(staffWa, "instant_book", "button");

    const dupFallbackReply = mocks.twilioSend.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(dupFallbackReply).toContain("WhatsApp & Telegram Desk");
    expect((await dbModule.pool.query("SELECT * FROM bookings")).rows).toHaveLength(1);
    const p2Sub = (
      await dbModule.pool.query("SELECT * FROM ai_registration_submissions WHERE status='pending_review'")
    ).rows[0];
    expect(p2Sub).toBeDefined();
    expect(p2Sub.duplicate_status).toBe("duplicate_confirmed");

    // 5. Staff choosing review queue ("confirm") on a fresh registration works normally
    await waTurn(staffWa, "/new");
    await waTurn(staffWa, "Halima Lawal");
    await waTurn(staffWa, "08044445555");
    await waTurn(staffWa, "1");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Halima",
        lastName: "Lawal",
        documentNumber: "P20000002",
        nationality: "NIGERIAN",
        dateOfBirth: "1992-04-12",
        sex: "F",
        dateOfIssue: "2024-03-01",
        dateOfExpiry: "2030-03-01",
      },
    });
    await waTurn(staffWa, "", "image", jpgAlt);
    await waTurn(staffWa, "confirm", "button");
    expect((await dbModule.pool.query("SELECT * FROM bookings")).rows).toHaveLength(1);
    expect(
      (await dbModule.pool.query("SELECT * FROM ai_registration_submissions WHERE status='pending_review'")).rows,
    ).toHaveLength(2);

    // 6. GET /api/admin/passports/:bookingId/file streams approved AI booking's passport image (200 + nosniff + sandbox CSP)
    const passportRes = await api(`/admin/passports/${instantBooking.id}/file`, "GET", undefined, "clerk-admin");
    expect(passportRes.status).toBe(200);
    expect(passportRes.headers.get("content-type")).toContain("image/jpeg");
    expect(passportRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(passportRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(passportRes.headers.get("cache-control")).toBe("private, no-store");
    const streamed = new Uint8Array(await passportRes.arrayBuffer());
    expect(Array.from(streamed)).toEqual(Array.from(JPEG_BYTES));
  });

  it("renders channel-aware Paystack return pages for WhatsApp and Telegram even when payment is already verified", async () => {
    expect(
      (
        await api("/admin/registration-settings", "PUT", {
          enabled: true,
          whatsappProvider: "twilio",
          twilioAccountSid: TWILIO_SID,
          twilioAuthToken: TWILIO_TOKEN,
          twilioWhatsAppNumber: TWILIO_NUMBER,
          telegramBotUsername: "flyraudah_test_bot",
        })
      ).status,
    ).toBe(200);

    // Create a WhatsApp session + booking + ALREADY verified payment
    const waSessionId = randomUUID();
    const waBookingId = randomUUID();
    const waPaymentId = randomUUID();
    const waPayRef = `RDH-WA-${randomUUID().slice(0, 8)}`;
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'whatsapp', '2348031234567', 'approved', now() + interval '1 day')`,
      [waSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, source, ai_session_id)
       VALUES ($1, 'RDH-WABOOK01', $2, $3, 'confirmed', 150000, 150000, 'WA Pilgrim', 'whatsapp_ai', $4)`,
      [waBookingId, adminProfileId, packageIds[0], waSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference)
       VALUES ($1, $2, $3, 150000, 'paystack', 'verified', $4)`,
      [waPaymentId, waBookingId, adminProfileId, waPayRef],
    );

    const dashboardPath = "/payments/receipts/" + waPaymentId + "/slip.pdf";
    const ownSlip = await api(dashboardPath, "GET", undefined, "clerk-admin");
    expect(ownSlip.status).toBe(200);
    expect(ownSlip.headers.get("content-type")).toContain("application/pdf");
    expect(Buffer.from(await ownSlip.arrayBuffer()).toString("latin1").includes("RDH-WABOOK01")).toBe(true);
    expect((await api(dashboardPath, "GET", undefined, "clerk-agent")).status).toBe(404);

    const waHtmlRes = await fetch(`${baseUrl}/payments/paystack/channel-return?reference=${encodeURIComponent(waPayRef)}`);
    expect(waHtmlRes.status).toBe(200);
    expect(waHtmlRes.headers.get("content-type")).toContain("text/html");
    const waHtml = await waHtmlRes.text();
    expect(waHtml).toContain("Payment Confirmed");
    expect(waHtml).toContain("RDH-WABOOK01");
    expect(waHtml).toContain("Return to WhatsApp");
    expect(waHtml).toContain('href="https://wa.me/14155238886"');

    // Create a Telegram session + booking + ALREADY verified payment
    const tgSessionId = randomUUID();
    const tgBookingId = randomUUID();
    const tgPayRef = `RDH-TG-${randomUUID().slice(0, 8)}`;
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'telegram', '77712345', 'approved', now() + interval '1 day')`,
      [tgSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, source, ai_session_id)
       VALUES ($1, 'RDH-TGBOOK02', $2, $3, 'confirmed', 200000, 200000, 'TG Pilgrim', 'telegram_ai', $4)`,
      [tgBookingId, adminProfileId, packageIds[0], tgSessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference)
       VALUES ($1, $2, $3, 200000, 'paystack', 'verified', $4)`,
      [randomUUID(), tgBookingId, adminProfileId, tgPayRef],
    );

    const tgHtmlRes = await fetch(`${baseUrl}/payments/paystack/channel-return?reference=${encodeURIComponent(tgPayRef)}`);
    expect(tgHtmlRes.status).toBe(200);
    const tgHtml = await tgHtmlRes.text();
    expect(tgHtml).toContain("Payment Confirmed");
    expect(tgHtml).toContain("RDH-TGBOOK02");
    expect(tgHtml).toContain("Return to Telegram");
    expect(tgHtml).toContain('href="https://t.me/flyraudah_test_bot"');

    // Pending/unsettled WhatsApp checkout still renders "Return to WhatsApp" and sets strict CSP
    const pendingPayRef = `RDH-WA-PEND-${randomUUID().slice(0, 8)}`;
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference)
       VALUES ($1, $2, $3, 150000, 'paystack', 'pending', $4)`,
      [randomUUID(), waBookingId, adminProfileId, pendingPayRef],
    );
    const pendingRes = await fetch(
      `${baseUrl}/payments/paystack/channel-return?reference=${encodeURIComponent(pendingPayRef)}`,
    );
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.headers.get("content-security-policy")).toContain("default-src 'none'");
    const pendingHtml = await pendingRes.text();
    expect(pendingHtml).toContain("Return to WhatsApp");
    expect(pendingHtml).toContain('href="https://wa.me/14155238886"');
  });

  it("enforces audit-fix regressions: /agent privilege block, linked pilgrim userId sync, Twilio review ContentSid, post-terminal & expired LINK numbered menus, and dual-provider webhook isolation", async () => {
    // (a) /agent CODE rejects a staff/admin profile even if an active agents row + matching phone exists
    await dbModule.pool.query(
      `INSERT INTO agents(id, user_id, business_name, phone, agent_code, status)
       VALUES ($1, $2, 'Staff Shell Agency', '08022220000', 'AGT-STAFF', 'active')`,
      [randomUUID(), staffProfileId],
    );
    const elevationAttempt = await identityMod.linkByAgentCode(
      "whatsapp",
      "2348022220000",
      "AGT-STAFF",
      "2348022220000",
    );
    expect(elevationAttempt.ok).toBe(false);
    const staffLinks = (
      await dbModule.pool.query("SELECT * FROM ai_channel_links WHERE profile_id=$1", [staffProfileId])
    ).rows;
    expect(staffLinks).toHaveLength(0);

    // (b) & (c) Linked pilgrim approval attaches booking.userId === linkedProfile.id AND twilioReviewContentSid works without Meta whatsappReviewTemplate
    const reviewContentSid = "HX" + "b".repeat(32);
    expect(
      (
        await api("/admin/registration-settings", "PUT", {
          enabled: true,
          whatsappProvider: "twilio",
          twilioAccountSid: TWILIO_SID,
          twilioAuthToken: TWILIO_TOKEN,
          twilioWhatsAppNumber: TWILIO_NUMBER,
          twilioReviewContentSid: reviewContentSid,
          whatsappReviewTemplate: "",
        })
      ).status,
    ).toBe(200);

    const pilgrimProfileId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, phone, role, account_status)
       VALUES ($1, 'clerk-pilgrim', 'pilgrim@test.invalid', 'Khadija Pilgrim', '08066667777', 'user', 'active')`,
      [pilgrimProfileId],
    );
    const pilgrimCodeRes = await api("/channel-links/code", "POST", {}, "clerk-pilgrim");
    expect(pilgrimCodeRes.status).toBe(200);
    const { code: pilgrimCode } = await pilgrimCodeRes.json();

    const pilgrimWa = "2348066667777";
    await waTurn(pilgrimWa, pilgrimCode);
    await waTurn(pilgrimWa, "Khadija Pilgrim");
    await waTurn(pilgrimWa, "08066667777");
    await waTurn(pilgrimWa, "1");
    await waTurn(pilgrimWa, "", "image", jpg);
    await waTurn(pilgrimWa, "confirm");

    const sub = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows[0];
    const approveRes = await api(`/admin/ai-registrations/${sub.id}/approve`, "POST", {}, "clerk-admin");
    expect(approveRes.status, approveRes.ok ? undefined : await approveRes.text()).toBe(200);
    const { booking } = await approveRes.json();
    expect(booking.userId).toBe(pilgrimProfileId);

    const outcomeJob = (
      await dbModule.pool.query("SELECT payload FROM ai_registration_jobs WHERE dedupe_key=$1", [
        `review:${sub.id}:approved`,
      ])
    ).rows[0];
    expect(outcomeJob?.payload?.twilioContent).toEqual({
      contentSid: reviewContentSid,
      variables: { "1": "approved", "2": booking.reference },
    });

    // (d) Post-/cancel numbered reply "1" starts single registration cleanly, and expired + LINK-XXXXXX + "1" works cleanly
    const cancelWa = "2348033334444";
    await waTurn(cancelWa, "/start");
    await waTurn(cancelWa, "/cancel");
    await waTurn(cancelWa, "1");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Single Pilgrim Registration");

    const expiredWa = "2348077779999";
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, current_step, collected_data, missing_fields, expires_at)
       VALUES ($1, 'whatsapp', $2, 'expired', 'awaiting_name', '{}'::jsonb, '["fullName","phone","packageId"]'::jsonb, now() - interval '2 hours')`,
      [randomUUID(), expiredWa],
    );
    const freshLinkRes = await api("/channel-links/code", "POST", {}, "clerk-pilgrim");
    const { code: freshLinkCode } = await freshLinkRes.json();
    await waTurn(expiredWa, freshLinkCode);
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Connected as Khadija Pilgrim");
    await waTurn(expiredWa, "1");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Single Pilgrim Registration");

    // (e) Dual-provider webhook isolation: when Twilio is active, Meta JSON webhook returns 200 no-op without enqueueing
    const countBefore = Number(
      (await dbModule.pool.query("SELECT count(*) FROM ai_registration_jobs WHERE channel_user_id='2348098887777'"))
        .rows[0].count,
    );
    const metaPayload = JSON.stringify({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "2348098887777", profile: { name: "Meta Ghost" } }],
                messages: [{ id: "wamid.noop.1", from: "2348098887777", type: "text", text: { body: "/start" } }],
              },
            },
          ],
        },
      ],
    });
    const metaSig = createHmac("sha256", META_SECRET).update(metaPayload).digest("hex");
    const isolatedMetaRes = await fetch(`${baseUrl}/whatsapp/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": `sha256=${metaSig}` },
      body: metaPayload,
    });
    expect(isolatedMetaRes.status).toBe(200);
    const countAfter = Number(
      (await dbModule.pool.query("SELECT count(*) FROM ai_registration_jobs WHERE channel_user_id='2348098887777'"))
        .rows[0].count,
    );
    expect(countAfter).toBe(countBefore);
  });

  it("only shows linked registration history while staff have the passport grant", async () => {
    const sender = "2348055551212";
    for (const message of ["/start", "Sadiq Abubakar", "08055551212", "1"]) await waTurn(sender, message);
    await waTurn(sender, "", "image", jpg);
    await waTurn(sender, "1");
    const sub = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows[0];
    await dbModule.pool.query(
      "INSERT INTO bookings(id, package_id, full_name, passport_number, total_price) VALUES ($1,$2,$3,$4,150000)",
      [randomUUID(), packageIds[0], "Previous traveller", "A90011223"]);
    const history = async () => {
      const result = await api(`/admin/ai-registrations/${sub.id}`, "GET", undefined, "clerk-staff");
      expect(result.status).toBe(200);
      return (await result.json()).passportHistory;
    };
    expect(await history()).toBeNull();
    const grantId = randomUUID();
    await dbModule.pool.query("INSERT INTO staff_permissions(id,user_id,permission) VALUES ($1,$2,'passports')", [grantId,staffProfileId]);
    expect(await history()).toMatchObject({found:true, latestRecord:{fullName:"Previous traveller", passportCopyUrl:null, profilePhotoUrl:null}});
    await dbModule.pool.query("DELETE FROM staff_permissions WHERE id=$1", [grantId]);
    expect(await history()).toBeNull();
  });

  it("generates, reuses, regenerates and sends Paystack payment links from Admin AI Registrations to WhatsApp", async () => {
    const sender = "2348055551212";
    await waTurn(sender, "/start");
    await waTurn(sender, "Sadiq Abubakar");
    await waTurn(sender, "08055551212");
    await waTurn(sender, "1");
    await waTurn(sender, "", "image", jpg);
    await waTurn(sender, "1");

    const sub = (await dbModule.pool.query("SELECT * FROM ai_registration_submissions")).rows[0];
    expect(sub.status).toBe("pending_review");

    // 1. Unapproved submission rejects payment-link creation (409)
    const preApprovePay = await api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", { sendToChat: true });
    expect(preApprovePay.status).toBe(409);

    // 2. Configure Paystack test key in site_settings + stub Paystack HTTP endpoints
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_channel_paylink_secret"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_channel_paylink_public"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID()],
    );

    const realFetch = globalThis.fetch;
    let initSeq = 0;
    let duringInit: (() => Promise<unknown>) | undefined;
    const paystackCalls: Array<{ url: string; body?: any }> = [];
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url || "");
      if (url.startsWith("https://api.paystack.co/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
        initSeq++;
        const body = JSON.parse(String(init?.body || "{}"));
        paystackCalls.push({ url, body });
        await duringInit?.();
        return Response.json({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/link-${initSeq}`,
            access_code: `access-${initSeq}`,
            reference: body.reference,
          },
        });
      }
      if (url.startsWith("https://api.paystack.co/transaction/verify/")) {
        const ref = decodeURIComponent(url.split("/transaction/verify/")[1]);
        const original = paystackCalls.find(call => call.body.reference === ref)?.body;
        return Response.json({ status: true, data: { reference: ref, status: "timeout", domain: "test", currency: "NGN",
          amount: original?.amount, metadata: original?.metadata } });
      }
      return realFetch(input, init);
    });

    try {
      // 3. Approve creates booking + initializes first Paystack link automatically
      const approveRes = await api(`/admin/ai-registrations/${sub.id}/approve`, "POST", {});
      expect(approveRes.status).toBe(200);
      const approveBody = await approveRes.json();
      expect(approveBody.paymentCheckout?.checkoutUrl).toBe("https://checkout.paystack.com/link-1");
      expect(approveBody.paymentCheckoutError).toBeNull();

      // 4. GET /admin/ai-registrations returns enriched booking (with packageName) & activePaymentLink
      const listRes = await api("/admin/ai-registrations?status=approved");
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.submissions[0].booking).toMatchObject({
        reference: approveBody.booking.reference,
        packageName: "Umrah Tier 1",
        balanceNgn: 150_000,
      });
      expect(listBody.submissions[0].activePaymentLink?.checkoutUrl).toBe("https://checkout.paystack.com/link-1");

      // 5. Partial / custom amountNgn is strictly rejected (400 — full payment only)
      const partialRejectRes = await api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", {
        sendToChat: true,
        amountNgn: 50_000,
      });
      expect(partialRejectRes.status).toBe(400);

      // 6. Re-sending reuses the active full-amount link and sends a clear WhatsApp message with pilgrim/package/ref/note
      const resendRes = await api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", {
        sendToChat: true,
        customMessage: "Assalamu Alaikum Sadiq, please pay before Friday to lock your seat.",
      });
      expect(resendRes.status).toBe(200);
      const resendBody = await resendRes.json();
      expect(resendBody.paymentCheckout.checkoutUrl).toBe("https://checkout.paystack.com/link-1");
      expect(resendBody.paymentCheckout.amountNgn).toBe(150_000);
      expect(resendBody.paymentCheckout.reused).toBe(true);
      expect(resendBody.sentToChat).toBe(true);
      expect(resendBody.channel).toBe("whatsapp");
      expect(initSeq).toBe(1);

      const { processNextJob } = await import("../src/services/channels/ChannelQueue");
      while (await processNextJob()) {}
      const sentTexts = mocks.twilioSend.mock.calls.map((c: any[]) => String(c[1]?.text || ""));
      expect(
        sentTexts.some(
          (t) =>
            t.includes("Assalamu Alaikum Sadiq") &&
            t.includes("Umrah Tier 1") &&
            t.includes("Full Amount Due: ₦150,000") &&
            t.includes("https://checkout.paystack.com/link-1"),
        ),
      ).toBe(true);

      // Regeneration cannot supersede a still-payable link, even with concurrent requests.
      const attempts = await Promise.all([1, 2].map(() =>
        api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", { sendToChat: false, regenerate: true })));
      expect(attempts.map(r => r.status)).toEqual([409, 409]);
      expect(paystackCalls).toHaveLength(1);

      const bookingId = approveBody.booking.id;
      const expire = () => dbModule.pool.query(
        "UPDATE payments SET checkout_expires_at=now()-interval '1 hour', checkout_initialized_at=now()-interval '2 hours' WHERE booking_id=$1 AND checkout_retired_at IS NULL",
        [bookingId]);
      const replace = () => api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", {sendToChat:false, regenerate:true});
      await expire();
      const replacements = await Promise.all([replace(), replace()]);
      expect(replacements.map(r => r.status).sort()).toEqual([200,409]);
      expect(paystackCalls).toHaveLength(2);
      const active = async () => (await dbModule.pool.query(
        "SELECT checkout_url FROM payments WHERE booking_id=$1 AND checkout_retired_at IS NULL", [bookingId])).rows;
      expect(await active()).toEqual([{checkout_url:"https://checkout.paystack.com/link-2"}]);

      // Change the booking after initialization begins and before the gateway returns.
      for (const change of ["amount_paid=50000", "is_archived=true"]) {
        await expire();
        duringInit = () => dbModule.pool.query("UPDATE bookings SET " + change + " WHERE id=$1", [bookingId]);
        const blocked = await replace();
        expect(blocked.status).toBe(409);
        expect((await blocked.json()).error).toContain("booking changed");
        expect(await active()).toEqual([{checkout_url:null}]);
        await dbModule.pool.query("UPDATE bookings SET amount_paid=0, is_archived=false WHERE id=$1", [bookingId]);
      }
      duringInit = undefined;
      expect(paystackCalls).toHaveLength(4);

      // 8. Rejects payment link once booking is fully paid (409)
      await dbModule.pool.query("UPDATE bookings SET amount_paid = total_price, status = 'confirmed' WHERE id = $1", [
        approveBody.booking.id,
      ]);
      const paidRes = await api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", { sendToChat: true });
      expect(paidRes.status).toBe(409);
      expect((await paidRes.json()).error).toContain("paid in full");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles E2E Staff-for-Agent WhatsApp registration, Agent Wallet approval, wallet debit, and dual Official Payment Receipts", async () => {
    const makeJpg = (tag: number) =>
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, tag & 0xff, (tag >> 8) & 0xff]).toString("base64");

    // 1. Seed active 10% agent_package_discounts on Package 1 (₦150,000 -> ₦135,000 net) & ₦500,000 wallet balance
    await dbModule.pool.query(
      `INSERT INTO agent_package_discounts(id, agent_id, package_id, discount_type, discount_value)
       VALUES ($1, $2, $3, 'percentage', 10)`,
      [randomUUID(), agentId, packageIds[0]],
    );
    await dbModule.pool.query(
      `INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`,
      [randomUUID(), agentId],
    );
    // Grant test Staff the 'payments' permission so canChargeApprovedWallet = true
    await dbModule.pool.query(
      `INSERT INTO staff_permissions(id, user_id, permission) VALUES ($1, $2, 'payments')`,
      [randomUUID(), staffProfileId],
    );

    // 2. Link Staff & Travel Agent WhatsApp accounts via portal LINK-XXXXXX codes
    const staffLinkRes = await api("/channel-links/code", "POST", {}, "clerk-staff");
    expect(staffLinkRes.status).toBe(200);
    const { code: staffCode } = await staffLinkRes.json();

    const agentLinkRes = await api("/channel-links/code", "POST", {}, "clerk-agent");
    expect(agentLinkRes.status).toBe(200);
    const { code: agentCode } = await agentLinkRes.json();

    const staffWa = "2348022220000";
    const agentWa = "2348055551234";

    await waTurn(staffWa, staffCode);
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Connected as Staff");

    await waTurn(agentWa, agentCode);
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Connected as Travel Agent");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Kano Al-Huda Travels");

    // 3. Staff runs /for_agent -> selects Kano Al-Huda Travels -> registers pilgrim
    await waTurn(staffWa, "/for_agent");
    const pickerReply = mocks.twilioSend.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(pickerReply).toContain("Kano Al-Huda Travels");
    expect(pickerReply).toContain("AGT-777");

    await waTurn(staffWa, "1");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text).toContain("Agency Selected: Kano Al-Huda Travels");

    await waTurn(staffWa, "Ibrahim Danjuma");
    await waTurn(staffWa, "08031239999");

    // Verify package step shows Agency name AND discounted Agency Net Price (₦135,000 vs ₦150,000 std)
    const pkgStepText = mocks.twilioSend.mock.calls.at(-1)?.[1]?.text ?? "";
    expect(pkgStepText).toContain("Kano Al-Huda Travels");
    expect(pkgStepText).toContain("₦135,000");
    expect(pkgStepText).toContain("₦150,000");

    await waTurn(staffWa, "1"); // Package 1 (Umrah Tier 1)
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Ibrahim",
        lastName: "Danjuma",
        documentNumber: "A77112233",
        nationality: "NIGERIAN",
        dateOfBirth: "1989-08-14",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2030-01-01",
      },
    });
    await waTurn(staffWa, "", "image", makeJpg(11));

    // Verify confirmation shows Agency name AND discounted Agency Net Price (₦135,000)
    const confirmReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(confirmReply?.text).toContain("Kano Al-Huda Travels");
    expect(confirmReply?.text).toContain("₦135,000");
    expect(confirmReply?.text).toContain("Ibrahim Danjuma");

    // 4. Staff taps instant_book: booking has agentId & totalPrice = 135000, NO Paystack payment row, 2 payment options
    await waTurn(staffWa, "instant_book", "button");
    const instantReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    const [booking] = (await dbModule.pool.query("SELECT * FROM bookings")).rows;
    expect(booking).toBeDefined();
    expect(booking.agent_id).toBe(agentId);
    expect(Number(booking.total_price)).toBe(135000);
    expect(booking.registered_by_staff_id).toBe(staffProfileId);
    expect(booking.status).toBe("pending");

    const paymentsAfterBook = (
      await dbModule.pool.query("SELECT * FROM payments WHERE booking_id = $1", [booking.id])
    ).rows;
    expect(paymentsAfterBook).toHaveLength(0);

    const instantBtnIds = (instantReply?.buttons ?? []).map((b: any) => b.id);
    expect(instantBtnIds[0]).toBe(`pay_paystack:${booking.id}`);
    expect(instantBtnIds[1]).toBe(`req_wallet:${booking.id}`);
    expect(instantReply?.text).toContain("₦135,000");
    expect(instantReply?.text).toContain("Kano Al-Huda Travels");

    // 5. Staff selects req_wallet:<bookingId> via numbered reply "2"
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, "2");

    const [bookingAfterReq] = (
      await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [booking.id])
    ).rows;
    expect(bookingAfterReq.custom_data?.walletRequested).toBe(true);

    const agentRequestMsgs = mocks.twilioSend.mock.calls
      .filter(([to]) => to === agentWa)
      .map(([, reply]) => String(reply?.text || ""));
    expect(agentRequestMsgs.length).toBeGreaterThanOrEqual(1);
    const agentReqText = agentRequestMsgs.join("\n");
    expect(agentReqText).toContain("Wallet Approval Request");
    expect(agentReqText).toContain("Ibrahim Danjuma");
    expect(agentReqText).toContain(booking.reference);
    expect(agentReqText).toContain("Amina Staff");
    expect(agentReqText).toContain("₦135,000");
    expect(agentReqText).toContain("₦500,000");

    // 6. Unlinked WhatsApp user CANNOT run /approve_wallet <REF>
    mocks.twilioSend.mockClear();
    const unlinkedWa = "2348099998888";
    await waTurn(unlinkedWa, `/approve_wallet ${booking.reference}`);
    const unlinkedReply = mocks.twilioSend.mock.calls
      .filter(([to]) => to === unlinkedWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(unlinkedReply).toMatch(/Only a linked Travel Agent/i);
    expect(
      (await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE booking_id = $1", [booking.id])).rows,
    ).toHaveLength(0);

    // 7. Linked Agent replies /approve_wallet <REF> -> inserts wallet_approvals with exact 64-char approvalSnapshot & notifies Staff
    mocks.twilioSend.mockClear();
    await waTurn(agentWa, `/approve_wallet ${booking.reference}`);

    const [approvalRow] = (
      await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE booking_id = $1", [booking.id])
    ).rows;
    expect(approvalRow).toBeDefined();
    expect(approvalRow.snapshot).toMatch(/^[0-9a-f]{64}$/);
    const ormBooking = await dbModule.db.query.bookingsTable.findFirst({
      where: (b, { eq }) => eq(b.id, booking.id),
    });
    expect(approvalRow.snapshot).toBe(walletApprovalsMod.approvalSnapshot(ormBooking!));
    expect(approvalRow.spent_at).toBeNull();
    expect(approvalRow.revoked_at).toBeNull();

    const staffApprovedAlerts = mocks.twilioSend.mock.calls
      .filter(([to]) => to === staffWa)
      .map(([, reply]) => String(reply?.text || ""));
    expect(staffApprovedAlerts.length).toBeGreaterThanOrEqual(1);
    const staffAlertText = staffApprovedAlerts.join("\n");
    expect(staffAlertText).toContain("Wallet Approval Ready");
    expect(staffAlertText).toContain(booking.reference);
    expect(staffAlertText).toContain("₦135,000");
    expect(staffAlertText).toContain(`/pay_wallet ${booking.reference}`);

    // 8. Staff runs /approvals and then /pay_wallet <REF> -> debits wallet, confirms booking, delivers dual Official Payment Receipts
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, "/approvals");
    const approvalsListText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === staffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(approvalsListText).toContain("Ibrahim Danjuma");
    expect(approvalsListText).toContain(booking.reference);
    expect(approvalsListText).toContain("₦135,000");
    expect(approvalsListText).toContain(`/pay_wallet ${booking.reference}`);

    mocks.twilioSend.mockClear();
    await waTurn(staffWa, `/pay_wallet ${booking.reference}`);

    const [spentApproval] = (
      await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE id = $1", [approvalRow.id])
    ).rows;
    expect(spentApproval.spent_at).not.toBeNull();
    expect(spentApproval.revoked_at).toBeNull();

    const [walletAfter] = (
      await dbModule.pool.query("SELECT * FROM agent_wallets WHERE agent_id = $1", [agentId])
    ).rows;
    expect(Number(walletAfter.balance)).toBe(365000);

    const walletTxns = (
      await dbModule.pool.query("SELECT * FROM wallet_transactions WHERE agent_id = $1", [agentId])
    ).rows;
    expect(walletTxns).toHaveLength(1);
    expect(Number(walletTxns[0].amount)).toBe(-135000);
    expect(walletTxns[0].type).toBe("booking_payment");

    const verifiedPayments = (
      await dbModule.pool.query("SELECT * FROM payments WHERE booking_id = $1", [booking.id])
    ).rows;
    expect(verifiedPayments).toHaveLength(1);
    expect(verifiedPayments[0].method).toBe("wallet");
    expect(verifiedPayments[0].status).toBe("verified");
    expect(Number(verifiedPayments[0].amount)).toBe(135000);

    const [confirmedBooking] = (
      await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [booking.id])
    ).rows;
    expect(confirmedBooking.status).toBe("confirmed");
    expect(Number(confirmedBooking.amount_paid)).toBe(135000);

    // Dual Official Payment Receipts: BOTH Staff and Agent receive them; Agent sees Remaining Wallet Balance: ₦365,000
    const staffMsgsAfterCharge = mocks.twilioSend.mock.calls
      .filter(([to]) => to === staffWa)
      .map(([, reply]) => String(reply?.text || ""));
    const staffReceipt = staffMsgsAfterCharge.find((t) => t.includes("Official Payment Receipt"));
    expect(staffReceipt).toBeDefined();
    expect(staffReceipt).toContain("Ibrahim Danjuma");
    expect(staffReceipt).toContain("Umrah Tier 1");
    expect(staffReceipt).toContain(booking.reference);
    expect(staffReceipt).toContain("₦135,000");
    expect(staffReceipt).toContain("Agent Wallet");
    expect(staffReceipt).toContain("Confirmed & Paid in Full");
    expect(staffReceipt).not.toContain("Remaining Wallet Balance");

    const agentMsgsAfterCharge = mocks.twilioSend.mock.calls
      .filter(([to]) => to === agentWa)
      .map(([, reply]) => String(reply?.text || ""));
    const agentReceipt = agentMsgsAfterCharge.find((t) => t.includes("Official Payment Receipt"));
    expect(agentReceipt).toBeDefined();
    expect(agentReceipt).toContain("Ibrahim Danjuma");
    expect(agentReceipt).toContain("Umrah Tier 1");
    expect(agentReceipt).toContain(booking.reference);
    expect(agentReceipt).toContain("₦135,000");
    expect(agentReceipt).toContain("Agent Wallet");
    expect(agentReceipt).toContain("Confirmed & Paid in Full");
    expect(agentReceipt).toContain("Remaining Wallet Balance: ₦365,000");
  });

  it("enforces wallet security permissions, Agent Portal approval alerts, Paystack switchover revocation, and /decline_wallet fallback", async () => {
    const makeJpg = (tag: number) =>
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, tag & 0xff, (tag >> 8) & 0xff]).toString("base64");

    await dbModule.pool.query(
      `INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`,
      [randomUUID(), agentId],
    );

    // Link restricted Staff (has register_pilgrim + ai_registrations ONLY, NO payments!), Admin, and Agent
    const staffWa = "2348022220001";
    const adminWa = "2348011110000";
    const agentWa = "2348055551234";

    const { code: staffCode } = await api("/channel-links/code", "POST", {}, "clerk-staff").then((r) => r.json());
    const { code: adminCode } = await api("/channel-links/code", "POST", {}, "clerk-admin").then((r) => r.json());
    const { code: agentCode } = await api("/channel-links/code", "POST", {}, "clerk-agent").then((r) => r.json());
    await waTurn(staffWa, staffCode);
    await waTurn(adminWa, adminCode);
    await waTurn(agentWa, agentCode);

    // 1a. Restricted Staff WITHOUT payments permission cannot request or charge Agent Wallet in chat
    await waTurn(staffWa, "/for_agent");
    await waTurn(staffWa, "1");
    await waTurn(staffWa, "Suleiman Musa");
    await waTurn(staffWa, "08031001001");
    await waTurn(staffWa, "1");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Suleiman",
        lastName: "Musa",
        documentNumber: "A81000001",
        nationality: "NIGERIAN",
        dateOfBirth: "1991-02-02",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2030-01-01",
      },
    });
    await waTurn(staffWa, "", "image", makeJpg(21));
    await waTurn(staffWa, "instant_book", "button");

    const restrictedBookReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect((restrictedBookReply?.buttons ?? []).some((b: any) => String(b.id).startsWith("req_wallet:"))).toBe(false);

    const [restrictedBooking] = (
      await dbModule.pool.query("SELECT * FROM bookings WHERE full_name = 'Suleiman Musa'")
    ).rows;
    expect(restrictedBooking).toBeDefined();

    mocks.twilioSend.mockClear();
    await waTurn(staffWa, `/request_wallet ${restrictedBooking.reference}`);
    const deniedReqText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === staffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(deniedReqText).toContain("Register Pilgrim and Payments permissions");
    expect(mocks.twilioSend.mock.calls.filter(([to]) => to === agentWa)).toHaveLength(0);
    const [recheckedRestricted] = (
      await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [restrictedBooking.id])
    ).rows;
    expect(recheckedRestricted.custom_data?.walletRequested).not.toBe(true);

    mocks.twilioSend.mockClear();
    await waTurn(staffWa, `/pay_wallet ${restrictedBooking.reference}`);
    const deniedPayText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === staffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(deniedPayText).toContain("Register Pilgrim and Payments permissions");

    // 1b. Restricted Staff WITHOUT payments permission gets 403 on POST /admin/ai-registrations/:id/approve with requestWalletApproval: true
    const pilgrimWa = "2348071112222";
    await waTurn(pilgrimWa, "/start");
    await waTurn(pilgrimWa, "Nadia Bello");
    await waTurn(pilgrimWa, "08071112222");
    await waTurn(pilgrimWa, "1");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Nadia",
        lastName: "Bello",
        documentNumber: "A82000002",
        nationality: "NIGERIAN",
        dateOfBirth: "1993-04-18",
        sex: "F",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2030-01-01",
      },
    });
    await waTurn(pilgrimWa, "", "image", makeJpg(22));
    await waTurn(pilgrimWa, "confirm");

    const [pendingSub] = (
      await dbModule.pool.query("SELECT * FROM ai_registration_submissions WHERE status = 'pending_review'")
    ).rows;
    expect(pendingSub).toBeDefined();

    const forbiddenApprove = await api(
      `/admin/ai-registrations/${pendingSub.id}/approve`,
      "POST",
      { agentId, requestWalletApproval: true },
      "clerk-staff",
    );
    expect(forbiddenApprove.status).toBe(403);
    expect((await forbiddenApprove.json()).error).toContain("Payments");

    // 2. Agent Portal approval (POST /api/payments/wallet/approvals) proactively alerts registering Staff in WhatsApp
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_switchover_secret"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_switchover_public"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID()],
    );

    const realFetch = globalThis.fetch;
    let initCount = 0;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url || "");
      if (url.startsWith("https://api.paystack.co/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
        initCount++;
        const body = JSON.parse(String(init?.body || "{}"));
        return Response.json({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/switch-${initCount}`,
            access_code: `acc-switch-${initCount}`,
            reference: body.reference,
          },
        });
      }
      return realFetch(input, init);
    });

    try {
      const adminApprove = await api(
        `/admin/ai-registrations/${pendingSub.id}/approve`,
        "POST",
        { agentId, requestWalletApproval: true },
        "clerk-admin",
      );
      expect(adminApprove.status, adminApprove.ok ? undefined : await adminApprove.text()).toBe(200);
      const { booking: portalBooking } = await adminApprove.json();
      await drainQueue();
      mocks.twilioSend.mockClear();

      const agentListRes = await api("/payments/wallet/approvals", "GET", undefined, "clerk-agent");
      expect(agentListRes.status).toBe(200);
      const { items } = await agentListRes.json();
      const targetItem = items.find((i: any) => i.bookingId === portalBooking.id);
      expect(targetItem).toBeDefined();
      expect(targetItem.snapshot).toMatch(/^[0-9a-f]{64}$/);

      const portalApproveRes = await api(
        "/payments/wallet/approvals",
        "POST",
        { bookingId: portalBooking.id, snapshot: targetItem.snapshot, minutes: 60 },
        "clerk-agent",
      );
      expect(portalApproveRes.status, portalApproveRes.ok ? undefined : await portalApproveRes.text()).toBe(200);
      const { id: portalApprovalId } = await portalApproveRes.json();
      expect(portalApprovalId).toBeTruthy();

      await drainQueue();
      const staffPortalAlert = mocks.twilioSend.mock.calls
        .filter(([to]) => to === adminWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n");
      expect(staffPortalAlert).toContain("Wallet Approval Ready");
      expect(staffPortalAlert).toContain(portalBooking.reference);
      expect(staffPortalAlert).toContain("Kano Al-Huda Travels");
      expect(staffPortalAlert).toContain(`/pay_wallet ${portalBooking.reference}`);

      // 3. Switching from active Agent Wallet Approval to POST /admin/ai-registrations/:id/payment-link revokes open approval & clears walletRequested
      const switchRes = await api(
        `/admin/ai-registrations/${pendingSub.id}/payment-link`,
        "POST",
        { sendToChat: true },
        "clerk-admin",
      );
      expect(switchRes.status, switchRes.ok ? undefined : await switchRes.text()).toBe(200);
      const switchBody = await switchRes.json();
      expect(switchBody.paymentCheckout?.checkoutUrl).toBe("https://checkout.paystack.com/switch-1");
      expect(initCount).toBe(1);

      const [revokedRow] = (
        await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE id = $1", [portalApprovalId])
      ).rows;
      expect(revokedRow.revoked_at).not.toBeNull();
      expect(revokedRow.spent_at).toBeNull();

      const [switchedBooking] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [portalBooking.id])
      ).rows;
      expect(switchedBooking.custom_data?.walletRequested).toBe(false);

      // 4. Agent /decline_wallet <REF> clears walletRequested and notifies Staff with Paystack fallback
      await waTurn(adminWa, "/for_agent");
      await waTurn(adminWa, "1");
      await waTurn(adminWa, "Fatima Garba");
      await waTurn(adminWa, "08031002002");
      await waTurn(adminWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Fatima",
          lastName: "Garba",
          documentNumber: "A83000003",
          nationality: "NIGERIAN",
          dateOfBirth: "1994-06-21",
          sex: "F",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2030-01-01",
        },
      });
      await waTurn(adminWa, "", "image", makeJpg(23));
      await waTurn(adminWa, "instant_book", "button");
      await waTurn(adminWa, "2"); // req_wallet

      const [declineTarget] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE full_name = 'Fatima Garba'")
      ).rows;
      expect(declineTarget.custom_data?.walletRequested).toBe(true);

      mocks.twilioSend.mockClear();
      await waTurn(agentWa, `/decline_wallet ${declineTarget.reference}`);

      const [declinedBooking] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [declineTarget.id])
      ).rows;
      expect(declinedBooking.custom_data?.walletRequested).toBe(false);

      const agentDeclineReply = mocks.twilioSend.mock.calls
        .filter(([to]) => to === agentWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n");
      expect(agentDeclineReply).toContain("Declined wallet approval");

      const staffDeclineAlert = mocks.twilioSend.mock.calls
        .filter(([to]) => to === adminWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n");
      expect(staffDeclineAlert).toContain("Agent Wallet Request Declined");
      expect(staffDeclineAlert).toContain(declineTarget.reference);
      expect(staffDeclineAlert).toContain(`/pay_link ${declineTarget.reference}`);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles Admin Review Queue wallet approval and atomic Official Payment Receipts for Paystack channel-return and manual bank-transfer verification", async () => {
    const makeJpg = (tag: number) =>
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, tag & 0xff, (tag >> 8) & 0xff]).toString("base64");

    await dbModule.pool.query(
      `INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`,
      [randomUUID(), agentId],
    );
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_receipt_secret"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_receipt_public"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID()],
    );

    const agentWa = "2348055551234";
    const { code: agentCode } = await api("/channel-links/code", "POST", {}, "clerk-agent").then((r) => r.json());
    await waTurn(agentWa, agentCode);

    const realFetch = globalThis.fetch;
    const initializedByRef = new Map<string, { amount: number; metadata: Record<string, unknown> }>();
    let initSeq = 0;
    const providerIds = new Map<string,number>();

    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url || "");
      if (url.startsWith("https://api.paystack.co/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
        initSeq++;
        const body = JSON.parse(String(init?.body || "{}"));
        initializedByRef.set(body.reference, { amount: body.amount, metadata: body.metadata });
        return Response.json({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/rcpt-${initSeq}`,
            access_code: `acc-rcpt-${initSeq}`,
            reference: body.reference,
          },
        });
      }
      if (url.startsWith("https://api.paystack.co/transaction/verify/")) {
        const ref = decodeURIComponent(url.split("/transaction/verify/")[1]);
        const captured = initializedByRef.get(ref);
        if (!captured) {
          return Response.json({ status: false, message: "Transaction reference not found." }, { status: 404 });
        }
        if (!providerIds.has(ref)) providerIds.set(ref,900101+providerIds.size);
        return Response.json({
          status: true,
          data: {
            id: providerIds.get(ref),
            reference: ref,
            status: "success",
            amount: captured.amount,
            currency: "NGN",
            domain: "test",
            metadata: captured.metadata,
          },
        });
      }
      return realFetch(input, init);
    });

    try {
      // 1. Admin Review Queue Wallet Approval skips Paystack, sets walletRequested: true, notifies Agent, and GET lists status "requested"
      const wa1 = "2348060001111";
      await waTurn(wa1, "/start");
      await waTurn(wa1, "Bashir Ahmad");
      await waTurn(wa1, "08060001111");
      await waTurn(wa1, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Bashir",
          lastName: "Ahmad",
          documentNumber: "A91000001",
          nationality: "NIGERIAN",
          dateOfBirth: "1987-09-12",
          sex: "M",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2030-01-01",
        },
      });
      await waTurn(wa1, "", "image", makeJpg(31));
      await waTurn(wa1, "confirm");

      const [sub1] = (
        await dbModule.pool.query(
          "SELECT * FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Bashir Ahmad'",
        )
      ).rows;
      mocks.twilioSend.mockClear();

      const approveWalletRes = await api(
        `/admin/ai-registrations/${sub1.id}/approve`,
        "POST",
        { agentId, requestWalletApproval: true },
        "clerk-admin",
      );
      expect(approveWalletRes.status, approveWalletRes.ok ? undefined : await approveWalletRes.text()).toBe(200);
      const approveWalletBody = await approveWalletRes.json();
      expect(approveWalletBody.walletApprovalRequested).toBe(true);
      expect(approveWalletBody.paymentCheckout).toBeNull();
      expect(approveWalletBody.booking.walletRequested).toBe(true);
      expect(initSeq).toBe(0);
      expect(
        (await dbModule.pool.query("SELECT * FROM payments WHERE booking_id = $1", [approveWalletBody.booking.id]))
          .rows,
      ).toHaveLength(0);

      const [b1Row] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [approveWalletBody.booking.id])
      ).rows;
      expect(b1Row.custom_data?.walletRequested).toBe(true);

      await drainQueue();
      const agentQueueAlert = mocks.twilioSend.mock.calls
        .filter(([to]) => to === agentWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n");
      expect(agentQueueAlert).toContain("Wallet Approval Request");
      expect(agentQueueAlert).toContain("Bashir Ahmad");
      expect(agentQueueAlert).toContain(approveWalletBody.booking.reference);

      const listBody = await api("/admin/ai-registrations?status=approved", "GET", undefined, "clerk-admin").then(
        (r) => r.json(),
      );
      const listedSub1 = listBody.submissions.find((s: any) => s.id === sub1.id);
      expect(listedSub1?.walletApproval?.status).toBe("requested");

      // 2. Settling Paystack via /api/payments/paystack/channel-return atomically enqueues Official Payment Receipt to WhatsApp
      const wa2 = "2348060002222";
      await waTurn(wa2, "/start");
      await waTurn(wa2, "Amina Yusuf");
      await waTurn(wa2, "08060002222");
      await waTurn(wa2, "Umrah Tier 1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Amina",
          lastName: "Yusuf",
          documentNumber: "A92000002",
          nationality: "NIGERIAN",
          dateOfBirth: "1992-03-08",
          sex: "F",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2030-01-01",
        },
      });
      await waTurn(wa2, "", "image", makeJpg(32));
      await waTurn(wa2, "confirm");

      const [sub2] = (
        await dbModule.pool.query(
          "SELECT * FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Amina Yusuf'",
        )
      ).rows;
      const approvePaystackRes = await api(`/admin/ai-registrations/${sub2.id}/approve`, "POST", {}, "clerk-admin");
      expect(approvePaystackRes.status).toBe(200);
      const approvePaystackBody = await approvePaystackRes.json();
      const paystackRef = approvePaystackBody.paymentCheckout?.reference;
      // Tracking an unpaid booking must give the same next step as checkout and reminders.
      const { journeyProgress } = await import("../src/services/registration/journeyProgress");
      const progress = async () => (await journeyProgress(dbModule.db, approvePaystackBody.booking.id, wa2))?.text;
      const setRequired = (value: boolean) => dbModule.pool.query(
        "UPDATE packages SET flight_required=$1 WHERE id=(SELECT package_id FROM bookings WHERE id=$2)",
        [value, approvePaystackBody.booking.id],
      );
      expect(await progress()).toContain("Complete payment to continue.");
      await setRequired(true);
      const heldProgress = await progress();
      expect(heldProgress).toContain("confirm your airline");
      expect(heldProgress).not.toContain("Complete payment");
      await setRequired(false);
      expect(paystackRef).toBeTruthy();
      expect(initSeq).toBe(1);

      await drainQueue();
      mocks.twilioSend.mockClear();

      const {handleInboundMessage} = await import("../src/services/registration/RegistrationAgentService");
      const checkTurn = (sender:string, text:string) => handleInboundMessage({
        channel:"whatsapp", channelUserId:sender, channelMessageId:crypto.randomUUID(), type:"text", text,
      });
      const stranger = await checkTurn("2348060002999",paystackRef);
      expect(stranger.reply?.text).toContain("couldn’t match");
      const handoff = await checkTurn("2348060002999","/payment_help");
      expect(handoff.session.humanTakeover).toBe(true);
      expect(handoff.session.assistanceReason).toBe("payment_review");
      expect(providerIds.has(paystackRef)).toBe(false);
      const [direct, returnRes] = await Promise.all([
        checkTurn(wa2, paystackRef),
        fetch(`${baseUrl}/payments/paystack/channel-return?reference=${encodeURIComponent(paystackRef)}`),
      ]);
      expect(direct.reply?.text).toContain("*Payment verified*");
      const repeat = await checkTurn(wa2,approvePaystackBody.booking.reference);
      expect(repeat.reply?.text).toContain("*Payment verified*");
      expect(repeat.session.currentStep).toBe(direct.session.currentStep);

      expect(returnRes.status).toBe(200);
      const returnHtml = await returnRes.text();
      expect(returnHtml).toContain("Payment Confirmed");
      expect(returnHtml).toContain(approvePaystackBody.booking.reference);

      // Atomically enqueued in ai_registration_jobs BEFORE queue drains
      const paystackReceiptJobs = (
        await dbModule.pool.query(
          `SELECT * FROM ai_registration_jobs
           WHERE direction = 'outbound' AND channel = 'whatsapp' AND channel_user_id = $1
             AND dedupe_key LIKE 'payment_receipt:%'`,
          [wa2],
        )
      ).rows;
      expect(paystackReceiptJobs).toHaveLength(1);
      expect(paystackReceiptJobs[0].status).toBe("pending");
      const queuedPaystackReceiptText = String(paystackReceiptJobs[0].payload?.text || "");
      expect(queuedPaystackReceiptText).toContain("Official Payment Receipt");
      expect(queuedPaystackReceiptText).toContain("Amina Yusuf");
      expect(queuedPaystackReceiptText).toContain("Umrah Tier 1");
      expect(queuedPaystackReceiptText).toContain(approvePaystackBody.booking.reference);
      expect(queuedPaystackReceiptText).toContain("Paystack");
      const { receiptMediaUrl, receiptVerificationUrl } = await import("../src/services/payments/receiptPdf");
      const receiptId = paystackReceiptJobs[0].payload.paystackReceiptId;
      expect(receiptId).toBeTruthy();
      const media = new URL(receiptMediaUrl(receiptId));
      const pdf = await fetch(media.href);
      expect(pdf.status).toBe(200);
      expect(pdf.headers.get("content-type")).toContain("application/pdf");
      const content = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
      expect(content.startsWith("%PDF-")).toBe(true);
      expect(content.includes("Booking slip")).toBe(true);
      expect(content.split("contact@flyraudah.com.ng").length).toBeGreaterThanOrEqual(3);
      expect(content.includes("A92000002")).toBe(false);
      const printed = new URL(receiptVerificationUrl(receiptId)!);
      expect(content.includes(printed.href)).toBe(true);
      const upload = await handleInboundMessage({
        channel:"whatsapp", channelUserId:wa2, channelMessageId:crypto.randomUUID(),
        type:"document",mediaMimeType:"application/pdf",mediaBase64:Buffer.from(content,"latin1").toString("base64"),
      });
      expect(upload.reply?.text).toContain("*Payment verified*");
      const check = new URL(printed.pathname + printed.search, media.origin);
      const verified = await fetch(check);
      expect(verified.status).toBe(200);
      expect(verified.headers.get("cache-control")).toContain("no-store");
      const html = await verified.text();
      expect(html).toContain(approvePaystackBody.booking.reference);
      expect(html).not.toMatch(/Amina|Yusuf|A92000002|08060002222/i);
      const tampered = new URL(check);
      tampered.searchParams.set("id", "another-payment");
      expect((await fetch(tampered)).status).toBe(404);
      const dashboard = new URL("/api/payments/receipts/" + receiptId + "/slip.pdf", media.origin);
      expect((await fetch(dashboard)).status).toBe(401);
      expect((await fetch(dashboard, { headers: { "x-test-user": "clerk-admin" } })).status).toBe(404);
      expect(pdf.headers.get("cache-control")).toContain("no-store");
      const signature = media.searchParams.get("sig")!;
      media.searchParams.set("sig", (signature[0] === "a" ? "b" : "a") + signature.slice(1));
      expect((await fetch(media.href)).status).toBe(404);
      media.searchParams.set("sig", signature);
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() - 3600000);
      let expired: string;
      try { expired = receiptMediaUrl(receiptId); } finally { clock.mockRestore(); }
      expect((await fetch(expired)).status).toBe(404);
      await dbModule.pool.query("UPDATE payments SET is_archived=true WHERE id=$1", [receiptId]);
      expect((await fetch(media.href)).status).toBe(404);
      expect((await fetch(check)).status).toBe(404);
      await dbModule.pool.query("UPDATE payments SET is_archived=false, status='refunded' WHERE id=$1", [receiptId]);
      expect((await fetch(media.href)).status).toBe(404);
      expect((await fetch(check)).status).toBe(404);
      await dbModule.pool.query("UPDATE payments SET status='verified' WHERE id=$1", [receiptId]);
      await dbModule.pool.query("UPDATE bookings SET is_archived=true WHERE id=$1", [approvePaystackBody.booking.id]);
      expect((await fetch(media.href)).status).toBe(404);
      await dbModule.pool.query("UPDATE bookings SET is_archived=false WHERE id=$1", [approvePaystackBody.booking.id]);
      media.searchParams.set("id", "wrong");
      expect((await fetch(media.href)).status).toBe(404);
      expect(queuedPaystackReceiptText).toContain("Confirmed & Paid in Full");

      await drainQueue();
      const deliveredPaystackReceipt = mocks.twilioSend.mock.calls
        .filter(([to]) => to === wa2)
        .map(([, reply]) => String(reply?.text || ""))
        .find((t) => t.includes("Official Payment Receipt"));
      expect(deliveredPaystackReceipt).toBeDefined();
      expect(deliveredPaystackReceipt).toContain("Confirmed & Paid in Full");

      const [settledBooking] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE id = $1", [approvePaystackBody.booking.id])
      ).rows;
      expect(settledBooking.status).toBe("confirmed");
      expect(Number(settledBooking.amount_paid)).toBe(150000);

      mocks.twilioSend.mockClear();
      const list = await api("/admin/visa?bookingId=" + settledBooking.id, "GET", undefined, "clerk-admin");
      const [visa] = (await list.json()).visas;
      const changed = await api("/admin/visa/" + visa.id, "PUT", {
        status: "submitted", updatedAt: visa.updatedAt,
      }, "clerk-admin");
      expect(changed.status, await changed.text()).toBe(200);
      await drainQueue();
      const updates = () => mocks.twilioSend.mock.calls.filter(([to]) => to === wa2).map(([,m]) => m.text).join(" ");
      expect(updates()).toContain("Visa · Submitted");
      expect(updates()).not.toContain("passport");
      await dbModule.pool.query("UPDATE visa_applications SET status='approved', ticket_document_url='private-ticket' WHERE booking_id=$1", [settledBooking.id]);
      mocks.twilioSend.mockClear();
      await waTurn(wa2, "/track");
      expect(updates()).toContain("Ticket · file ready");
      expect(updates()).toContain("Approved · awaiting file");
      expect(updates()).not.toContain("private-ticket");

      const replaceTicket = async () => {
        const latest = await (await api("/admin/visa?bookingId=" + settledBooking.id)).json();
        const result = await api("/admin/visa/" + visa.id, "PUT", {
          updatedAt: latest.visas[0].updatedAt, ticketDocumentUrl: "/api/files/documents/ticket-corrected.pdf",
        });
        expect(result.status, await result.text()).toBe(200);
        await drainQueue();
      };
      mocks.twilioSend.mockClear();
      mocks.list.mockResolvedValueOnce({ Metadata: {owner: adminProfileId}, ContentType: "application/pdf", ContentLength: 42 });
      await replaceTicket();
      expect(updates()).toContain("Ticket · file ready");
      expect(updates()).not.toContain("ticket-corrected");
      mocks.twilioSend.mockClear();
      await replaceTicket();
      expect(updates()).not.toContain("Ticket · file ready");

      // 3. PUT /api/payments/:id/verify on a bank-transfer payment for an AI-registered booking ALSO enqueues Official Payment Receipt
      await dbModule.pool.query("UPDATE site_settings SET value = 'false'::jsonb WHERE key = 'paystack_enabled'");

      const wa3 = "2348060003333";
      await waTurn(wa3, "/start");
      await waTurn(wa3, "Umar Farooq");
      await waTurn(wa3, "08060003333");
      await waTurn(wa3, "Umrah Tier 2"); // Package 2 (Umrah Tier 2, ₦200,000)
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Umar",
          lastName: "Farooq",
          documentNumber: "A93000003",
          nationality: "NIGERIAN",
          dateOfBirth: "1986-11-25",
          sex: "M",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2030-01-01",
        },
      });
      await waTurn(wa3, "", "image", makeJpg(33));
      await waTurn(wa3, "confirm");

      const [sub3] = (
        await dbModule.pool.query(
          "SELECT * FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Umar Farooq'",
        )
      ).rows;
      const approveBankBookingRes = await api(`/admin/ai-registrations/${sub3.id}/approve`, "POST", {}, "clerk-admin");
      expect(approveBankBookingRes.status).toBe(200);
      const { booking: bankBooking } = await approveBankBookingRes.json();

      const createBankPayRes = await api(
        "/payments",
        "POST",
        {
          bookingId: bankBooking.id,
          amount: 200000,
          method: "bank_transfer",
          reference: "TRF-998877",
          notes: "GTBank transfer",
        },
        "clerk-admin",
      );
      expect(createBankPayRes.status).toBe(201);
      const bankPayment = await createBankPayRes.json();

      await drainQueue();
      mocks.twilioSend.mockClear();

      const verifyRes = await api(
        `/payments/${bankPayment.id}/verify`,
        "PUT",
        { status: "verified", notes: "Confirmed on bank statement" },
        "clerk-admin",
      );
      expect(verifyRes.status, verifyRes.ok ? undefined : await verifyRes.text()).toBe(200);

      const bankReceiptJobs = (
        await dbModule.pool.query(
          `SELECT * FROM ai_registration_jobs
           WHERE dedupe_key = $1`,
          [`payment_receipt:${bankPayment.id}:whatsapp:${wa3}`],
        )
      ).rows;
      expect(bankReceiptJobs).toHaveLength(1);
      expect(bankReceiptJobs[0].status).toBe("pending");

      await drainQueue();
      const deliveredBankReceipt = mocks.twilioSend.mock.calls
        .filter(([to]) => to === wa3)
        .map(([, reply]) => String(reply?.text || ""))
        .find((t) => t.includes("Official Payment Receipt"));
      expect(deliveredBankReceipt).toBeDefined();
      expect(deliveredBankReceipt).toContain("Umar Farooq");
      expect(deliveredBankReceipt).toContain("Umrah Tier 2");
      expect(deliveredBankReceipt).toContain(bankBooking.reference);
      expect(deliveredBankReceipt).toContain("Bank Transfer");
      expect(deliveredBankReceipt).toContain("TRF-998877");
      expect(deliveredBankReceipt).toContain("Confirmed & Paid in Full");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps message media and delivery failures scoped to the original conversation", async () => {
    const older = randomUUID(), newer = randomUUID(), message = randomUUID();
    const phone = "2348081234555";
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at, created_at)
       VALUES ($1, 'whatsapp', $3, 'approved', now() + interval '1 day', now() - interval '1 hour'),
              ($2, 'whatsapp', $3, 'approved', now() + interval '1 day', now())`,
      [older, newer, phone],
    );
    await dbModule.pool.query(
      `INSERT INTO ai_registration_messages(id, session_id, channel_message_id, direction, type, media_r2_key)
       VALUES ($1, $2, $3, 'inbound', 'image', 'passports/ai/whatsapp/test.image')`,
      [message, older, randomUUID()],
    );
    const media = (session: string) => api(
      `/admin/ai-registrations/conversations/${session}/messages/${message}/media`, "GET", undefined, "clerk-admin",
    );
    expect((await media(newer)).status).toBe(404);
    const stored = await media(older);
    expect(stored.status).toBe(200);
    expect(stored.headers.get("cache-control")).toBe("private, no-store");
    await queue.enqueueReply("whatsapp", phone, { text: "Old reply" }, "old-reply", older);
    await dbModule.pool.query("UPDATE ai_registration_jobs SET attempts = 5 WHERE dedupe_key = 'old-reply'");
    mocks.twilioSend.mockRejectedValueOnce(new Error("Send failed"));
    await queue.processNextJob();
    const reasons = (await dbModule.pool.query(
      "SELECT assistance_reason FROM ai_registration_sessions WHERE channel_user_id = $1 ORDER BY created_at", [phone],
    )).rows;
    expect(reasons.map(row => row.assistance_reason)).toEqual(["delivery_failed", null]);
  });

  it("does not allow a failed outbound job in ai_registration_jobs to block delivery of a newer outbound Official Payment Receipt", async () => {
    const waTarget = "2348081234567";
    const pilgrimId = randomUUID();
    await dbModule.pool.query(
      "INSERT INTO profiles(id, clerk_user_id, email, full_name, role) VALUES ($1,'queue-owner','queue@example.test','Zainab Queue','user')",
      [pilgrimId],
    );
    const sessionId = randomUUID();
    const bookingId = randomUUID();
    const paymentId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id, channel, channel_user_id, status, expires_at)
       VALUES ($1, 'whatsapp', $2, 'approved', now() + interval '1 day')`,
      [sessionId, waTarget],
    );
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, status, total_price, amount_paid, full_name, source, ai_session_id)
       VALUES ($1, 'RDH-NONBLOCK1', $2, $3, 'confirmed', 150000, 150000, 'Zainab Queue', 'whatsapp_ai', $4)`,
      [bookingId, pilgrimId, packageIds[0], sessionId],
    );
    await dbModule.pool.query(
      `INSERT INTO payments(id, booking_id, user_id, amount, method, status, reference)
       VALUES ($1, $2, $3, 150000, 'paystack', 'verified', 'RDH-PAY-NONBLOCK1')`,
      [paymentId, bookingId, pilgrimId],
    );

    // 1. Enqueue an earlier outbound job and drive it to terminal 'failed' (simulating 63016 outside 24h window)
    await queue.enqueueReply(
      "whatsapp",
      waTarget,
      { text: "Stale reminder outside 24h window" },
      "stale-outbound-63016",
      sessionId,
    );
    await dbModule.pool.query(
      "UPDATE ai_registration_jobs SET attempts = 5 WHERE dedupe_key = 'stale-outbound-63016'",
    );
    mocks.twilioSend.mockRejectedValueOnce(
      new Error(`Twilio send failed: HTTP 400 (code 63016) https://api.twilio.com/${TWILIO_SID} Basic dXNlcjpwYXNz`),
    );

    expect(await queue.processNextJob()).toBe(true);
    const [failedJob] = (
      await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE dedupe_key = 'stale-outbound-63016'")
    ).rows;
    expect(failedJob.status).toBe("failed");
    expect(failedJob.attempts).toBe(6);
    expect(failedJob.last_error).toContain("(code 63016)");
    expect(failedJob.last_error).not.toContain(TWILIO_SID);
    expect(failedJob.last_error).not.toContain("https://");

    // 2. Enqueue a newer outbound Official Payment Receipt for the exact same WhatsApp recipient
    mocks.twilioSend.mockClear();
    const bookingRow = await dbModule.db.query.bookingsTable.findFirst({
      where: (b, { eq }) => eq(b.id, bookingId),
    });
    const paymentRow = await dbModule.db.query.paymentsTable.findFirst({
      where: (p, { eq }) => eq(p.id, paymentId),
    });
    const { enqueued } = await channelNotificationsMod.enqueueChannelPaymentReceipt({
      booking: bookingRow!,
      payment: paymentRow!,
    });
    expect(enqueued).toBe(1);

    // 3. Newer payment receipt must deliver immediately without being blocked by the earlier failed outbound job
    await drainQueue();

    const [receiptJob] = (
      await dbModule.pool.query(
        "SELECT * FROM ai_registration_jobs WHERE dedupe_key = $1",
        [`payment_receipt:${paymentId}:whatsapp:${waTarget}`],
      )
    ).rows;
    expect(receiptJob.status).toBe("completed");

    const delivered = mocks.twilioSend.mock.calls
      .filter(([to]) => to === waTarget)
      .map(([, reply]) => String(reply?.text || ""));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Official Payment Receipt");
    expect(delivered[0]).toContain("Zainab Queue");
    expect(delivered[0]).toContain("RDH-NONBLOCK1");
    expect(delivered[0]).toContain("Confirmed & Paid in Full");

    // Failed job remains dead-lettered for operator audit
    const [stillFailed] = (
      await dbModule.pool.query("SELECT status FROM ai_registration_jobs WHERE dedupe_key = 'stale-outbound-63016'")
    ).rows;
    expect(stillFailed.status).toBe("failed");
  });

  /* ── Audit #51 regression helpers ─────────────────────────────────────── */

  const regressionJpg = (tag: number) =>
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x51, tag & 0xff, (tag >> 8) & 0xff]).toString("base64");

  async function registerPilgrimForReview(
    sender: string,
    firstName: string,
    lastName: string,
    phone: string,
    documentNumber: string,
    tag: number,
  ) {
    const fullName = `${firstName} ${lastName}`;
    await waTurn(sender, "/start");
    await waTurn(sender, fullName);
    await waTurn(sender, phone);
    await waTurn(sender, "Umrah Tier 1");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName,
        lastName,
        documentNumber,
        nationality: "NIGERIAN",
        dateOfBirth: "1990-07-07",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2030-01-01",
      },
    });
    await waTurn(sender, "", "image", regressionJpg(tag));
    await waTurn(sender, "confirm");
    const [sub] = (
      await dbModule.pool.query("SELECT * FROM ai_registration_submissions WHERE snapshot->>'fullName' = $1", [fullName])
    ).rows;
    expect(sub?.status).toBe("pending_review");
    return sub;
  }

  async function linkDirectly(channel: "whatsapp" | "telegram", channelUserId: string, profileId: string) {
    const { code } = await identityMod.createPortalLinkCode(profileId);
    const redeemed = await identityMod.redeemLinkCode(channel, channelUserId, code);
    expect(redeemed.ok).toBe(true);
  }

  async function loadOrmBooking(bookingId: string) {
    const row = await dbModule.db.query.bookingsTable.findFirst({ where: (b, { eq }) => eq(b.id, bookingId) });
    expect(row).toBeDefined();
    return row!;
  }

  it("audit #51 regression: snapshot-pinned Telegram wa_app:<id>:<snap16> buttons never approve stale or unpinned taps and re-prompt with fresh details", async () => {
    await dbModule.pool.query(`INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`, [
      randomUUID(),
      agentId,
    ]);

    // Agent links Telegram via 1-tap /start LINK-XXXXXX BEFORE the request so the pinned button is delivered
    const agentTg = "tg-agent-toctou";
    const { code: agentCode } = await api("/channel-links/code", "POST", {}, "clerk-agent").then((r) => r.json());
    await tgTurn(agentTg, `/start ${agentCode}`);
    expect(mocks.telegramSend.mock.calls.at(-1)?.[1]?.text).toContain("Connected as Travel Agent");

    const bookingId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO bookings(id, reference, user_id, package_id, agent_id, registered_by_staff_id, status, total_price, amount_paid, full_name, passport_number, source)
       VALUES ($1, 'RDH-TOCTOU001', $2, $3, $4, $2, 'pending', 135000, 0, 'Hauwa Stale', 'A55550001', 'direct')`,
      [bookingId, adminProfileId, packageIds[0], agentId],
    );

    const requested = await walletApprovalsMod.requestBookingWalletApproval({
      bookingId,
      staffProfileId: adminProfileId,
      staffRole: "admin",
    });
    expect(requested.notifiedChannels).toEqual(["telegram"]);
    const oldSnapshot = requested.snapshot;
    expect(oldSnapshot).toMatch(/^[0-9a-f]{64}$/);
    const oldSnap16 = oldSnapshot.slice(0, 16);

    // notifyAgentWalletRequest emits wa_app:<bookingId>:<snap16> (<= 64 bytes) and leaves wa_dec unpinned
    mocks.telegramSend.mockClear();
    await drainQueue();
    const requestMsg = mocks.telegramSend.mock.calls.find(([to, reply]) =>
      to === agentTg && String(reply?.text || "").includes("Wallet Approval Request"),
    )?.[1];
    expect(requestMsg).toBeDefined();
    const requestBtnIds = (requestMsg.buttons ?? []).map((b: any) => b.id);
    expect(requestBtnIds).toContain(`wa_app:${bookingId}:${oldSnap16}`);
    expect(requestBtnIds).toContain(`wa_dec:${bookingId}`);
    expect(Buffer.byteLength(`wa_app:${bookingId}:${oldSnap16}`, "utf8")).toBeLessThanOrEqual(64);

    const approvalCount = async () =>
      Number(
        (await dbModule.pool.query("SELECT count(*) FROM wallet_approvals WHERE booking_id = $1", [bookingId])).rows[0]
          .count,
      );
    const lastAgentReply = () =>
      mocks.telegramSend.mock.calls.filter(([to]) => to === agentTg).at(-1)?.[1] as
        | { text?: string; buttons?: Array<{ id: string }> }
        | undefined;

    // (a) Legacy UNPINNED wa_app:<bookingId> never approves — it re-prompts with a freshly pinned button
    mocks.telegramSend.mockClear();
    await tgTurn(agentTg, `wa_app:${bookingId}`, "button");
    expect(await approvalCount()).toBe(0);
    const unpinnedReply = lastAgentReply();
    expect(unpinnedReply?.text).toContain("Review Agent Wallet Debit Request");
    expect(unpinnedReply?.text).toContain("Hauwa Stale");
    expect((unpinnedReply?.buttons ?? []).map((b) => b.id)).toContain(`wa_app:${bookingId}:${oldSnap16}`);

    // (b) Booking changes AFTER the request -> tapping the OLD pinned button must NOT approve; re-prompts with fresh snapshot
    await dbModule.pool.query(
      "UPDATE bookings SET special_requests = 'Wheelchair assistance', updated_at = now() + interval '1 second' WHERE id = $1",
      [bookingId],
    );
    const editedSnapshot = walletApprovalsMod.approvalSnapshot(await loadOrmBooking(bookingId));
    expect(editedSnapshot).not.toBe(oldSnapshot);
    const editedSnap16 = editedSnapshot.slice(0, 16);

    mocks.telegramSend.mockClear();
    await tgTurn(agentTg, `wa_app:${bookingId}:${oldSnap16}`, "button");
    expect(await approvalCount()).toBe(0);
    const staleReply = lastAgentReply();
    expect(staleReply?.text).toMatch(/changed/i);
    expect(staleReply?.text).toContain("Review Agent Wallet Debit Request");
    expect(staleReply?.text).toContain("₦135,000");
    const freshBtnIds = (staleReply?.buttons ?? []).map((b) => b.id);
    expect(freshBtnIds).toContain(`wa_app:${bookingId}:${editedSnap16}`);
    expect(freshBtnIds).not.toContain(`wa_app:${bookingId}:${oldSnap16}`);

    // (c) A mismatched/forged 16-hex prefix never approves and shows the outdated-button warning
    mocks.telegramSend.mockClear();
    const forgedPrefix = editedSnap16.startsWith("0") ? "ffffffffffffffff" : "0000000000000000";
    await tgTurn(agentTg, `wa_app:${bookingId}:${forgedPrefix}`, "button");
    expect(await approvalCount()).toBe(0);
    const forgedReply = lastAgentReply();
    expect(forgedReply?.text).toContain("outdated");
    expect((forgedReply?.buttons ?? []).map((b) => b.id)).toContain(`wa_app:${bookingId}:${editedSnap16}`);

    // (d) Tapping the FRESH pinned button approves exactly the latest reviewed snapshot
    mocks.telegramSend.mockClear();
    await tgTurn(agentTg, `wa_app:${bookingId}:${editedSnap16}`, "button");
    const approvals = (await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE booking_id = $1", [bookingId]))
      .rows;
    expect(approvals).toHaveLength(1);
    expect(approvals[0].snapshot).toBe(editedSnapshot);
    expect(Number(approvals[0].amount)).toBe(135000);
    expect(lastAgentReply()?.text).toContain("Approved ₦135,000");

    // No inbound job dead-lettered or retried during the whole TOCTOU sequence
    const failedJobs = (
      await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE status = 'failed' OR attempts > 0")
    ).rows;
    expect(failedJobs).toHaveLength(0);
  });

  it("audit #51 regression: Admin-requested wallet approval cannot be blindly approved via /approve_wallet; brand-new agent chat gets review prompt with zero PG FK errors", async () => {
    await dbModule.pool.query(`INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`, [
      randomUUID(),
      agentId,
    ]);

    // 1. Admin approves from review queue with Agent Wallet request while the Agent has NO linked chat
    const pilgrimWa = "2348061110001";
    const sub = await registerPilgrimForReview(pilgrimWa, "Kabiru", "Lawan", "08061110001", "A61000001", 41);
    const approveRes = await api(
      `/admin/ai-registrations/${sub.id}/approve`,
      "POST",
      { agentId, requestWalletApproval: true },
      "clerk-admin",
    );
    expect(approveRes.status, approveRes.ok ? undefined : await approveRes.text()).toBe(200);
    const { booking, walletApprovalRequested, walletNotifiedChannels } = await approveRes.json();
    expect(walletApprovalRequested).toBe(true);
    expect(walletNotifiedChannels).toEqual([]);

    // Admin audit history is preserved under a distinct event that can NEVER satisfy chat review verification
    const adminAudit = (
      await dbModule.pool.query(
        "SELECT * FROM ai_registration_audit WHERE event = 'admin_wallet_approval_requested' AND metadata->>'bookingId' = $1",
        [booking.id],
      )
    ).rows;
    expect(adminAudit).toHaveLength(1);
    expect(adminAudit[0].metadata?.channel ?? null).toBeNull();
    const chatlessPrompts = (
      await dbModule.pool.query(
        `SELECT * FROM ai_registration_audit
         WHERE event = 'wallet_approval_requested' AND metadata->>'bookingId' = $1 AND metadata->>'channel' IS NULL`,
        [booking.id],
      )
    ).rows;
    expect(chatlessPrompts).toHaveLength(0);

    // 2. Agent links WhatsApp AFTER the request without creating any session (no chat prompt was ever delivered here)
    const agentWa = "2348055551234";
    await linkDirectly("whatsapp", agentWa, agentProfileId);
    expect(
      (await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id = $1", [agentWa])).rows,
    ).toHaveLength(0);

    // 3. First /approve_wallet <REF> on a BRAND-NEW (uncommitted) session -> review prompt only, no approval, no FK 23503
    mocks.twilioSend.mockClear();
    await waTurn(agentWa, `/approve_wallet ${booking.reference}`);
    expect(
      (await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE booking_id = $1", [booking.id])).rows,
    ).toHaveLength(0);
    const promptText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === agentWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(promptText).toContain("Review Agent Wallet Debit Request");
    expect(promptText).toContain("Kabiru Lawan");
    expect(promptText).toContain(booking.reference);
    expect(promptText).toContain("₦142,500");
    expect(promptText).toContain("Current Wallet Balance: ₦500,000");
    expect(promptText).toContain(`/approve_wallet ${booking.reference}`);

    const agentInboundJobs = (
      await dbModule.pool.query(
        "SELECT status, attempts, last_error FROM ai_registration_jobs WHERE channel_user_id = $1 AND direction = 'inbound'",
        [agentWa],
      )
    ).rows;
    expect(agentInboundJobs).toHaveLength(1);
    expect(agentInboundJobs[0]).toMatchObject({ status: "completed", attempts: 0, last_error: null });

    const [agentSession] = (
      await dbModule.pool.query("SELECT * FROM ai_registration_sessions WHERE channel_user_id = $1", [agentWa])
    ).rows;
    const chatPromptAudit = (
      await dbModule.pool.query(
        `SELECT * FROM ai_registration_audit
         WHERE event = 'wallet_approval_requested' AND metadata->>'bookingId' = $1
           AND metadata->>'channel' = 'whatsapp' AND metadata->>'channelUserId' = $2`,
        [booking.id, agentWa],
      )
    ).rows;
    expect(chatPromptAudit).toHaveLength(1);
    expect(chatPromptAudit[0].session_id).toBe(agentSession.id);
    const liveSnapshot = walletApprovalsMod.approvalSnapshot(await loadOrmBooking(booking.id));
    expect(chatPromptAudit[0].metadata.snapshot).toBe(liveSnapshot);

    // 4. Second /approve_wallet <REF> (after reviewing in THIS chat) approves the reviewed snapshot
    mocks.twilioSend.mockClear();
    await waTurn(agentWa, `/approve_wallet ${booking.reference}`);
    const approvals = (await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE booking_id = $1", [booking.id]))
      .rows;
    expect(approvals).toHaveLength(1);
    expect(approvals[0].snapshot).toBe(liveSnapshot);
    expect(approvals[0].staff_id).toBe(adminProfileId);
    expect(
      mocks.twilioSend.mock.calls
        .filter(([to]) => to === agentWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n"),
    ).toContain("Approved ₦142,500");

    expect(
      (await dbModule.pool.query("SELECT * FROM ai_registration_jobs WHERE status = 'failed' OR attempts > 0")).rows,
    ).toHaveLength(0);
  });

  it("audit #51 regression: /pay_link auth, Paystack 503/502 failures keep open wallet approvals intact, and canCurrentStaffRequestWallet binds to the registering staff", async () => {
    await dbModule.pool.query(`INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`, [
      randomUUID(),
      agentId,
    ]);
    // Default staff gets payments too, so they can charge in general but are NOT the registering staff
    await dbModule.pool.query(`INSERT INTO staff_permissions(id, user_id, permission) VALUES ($1, $2, 'payments')`, [
      randomUUID(),
      staffProfileId,
    ]);
    // A second staff member with ONLY register_pilgrim (canDirectBook, but no payments / ai_registrations)
    const staff2Id = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, phone, role, account_status)
       VALUES ($1, 'clerk-staff2', 'staff2@test.invalid', 'Rabiu Restricted', '08033330000', 'staff', 'active')`,
      [staff2Id],
    );
    await dbModule.pool.query(
      `INSERT INTO staff_permissions(id, user_id, permission) VALUES ($1, $2, 'register_pilgrim')`,
      [randomUUID(), staff2Id],
    );

    const adminWa = "2348011110000";
    const staff2Wa = "2348033330000";
    await linkDirectly("whatsapp", adminWa, adminProfileId);
    await linkDirectly("whatsapp", staff2Wa, staff2Id);

    // Admin review-queue approval with Agent Wallet request (registeredByStaffId = admin), then Agent approves in Portal
    const pilgrimWa = "2348062220002";
    const sub = await registerPilgrimForReview(pilgrimWa, "Sani", "Abdullahi", "08062220002", "A62000002", 42);
    const approveRes = await api(
      `/admin/ai-registrations/${sub.id}/approve`,
      "POST",
      { agentId, requestWalletApproval: true },
      "clerk-admin",
    );
    expect(approveRes.status, approveRes.ok ? undefined : await approveRes.text()).toBe(200);
    const { booking } = await approveRes.json();
    expect(booking.registeredByStaffId).toBe(adminProfileId);

    const { items } = await api("/payments/wallet/approvals", "GET", undefined, "clerk-agent").then((r) => r.json());
    const item = items.find((i: any) => i.bookingId === booking.id);
    expect(item?.snapshot).toMatch(/^[0-9a-f]{64}$/);
    const portalApprove = await api(
      "/payments/wallet/approvals",
      "POST",
      { bookingId: booking.id, snapshot: item.snapshot, minutes: 60 },
      "clerk-agent",
    );
    expect(portalApprove.status, portalApprove.ok ? undefined : await portalApprove.text()).toBe(200);
    const { id: approvalId } = await portalApprove.json();
    await drainQueue();

    const assertApprovalIntact = async () => {
      const [approval] = (await dbModule.pool.query("SELECT * FROM wallet_approvals WHERE id = $1", [approvalId]))
        .rows;
      expect(approval.revoked_at).toBeNull();
      expect(approval.spent_at).toBeNull();
      const [row] = (await dbModule.pool.query("SELECT custom_data FROM bookings WHERE id = $1", [booking.id])).rows;
      expect(row.custom_data?.walletRequested).toBe(true);
    };
    await assertApprovalIntact();

    // 1. register_pilgrim-only staff CANNOT /pay_link another staff member's booking (and revokes nothing)
    mocks.twilioSend.mockClear();
    await waTurn(staff2Wa, `/pay_link ${booking.reference}`);
    const staff2Reply = mocks.twilioSend.mock.calls
      .filter(([to]) => to === staff2Wa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(staff2Reply).toContain("do not have permission");
    await assertApprovalIntact();

    // 2. Registering admin /pay_link while Paystack is DISABLED -> clean error, approval + walletRequested intact
    mocks.twilioSend.mockClear();
    await waTurn(adminWa, `/pay_link ${booking.reference}`);
    const adminPayLinkReply = mocks.twilioSend.mock.calls
      .filter(([to]) => to === adminWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(adminPayLinkReply).toMatch(/Paystack is disabled/i);
    await assertApprovalIntact();

    // 3. POST /admin/ai-registrations/:id/payment-link with Paystack DISABLED -> 503, approval + walletRequested intact
    const disabledRes = await api(
      `/admin/ai-registrations/${sub.id}/payment-link`,
      "POST",
      { sendToChat: true },
      "clerk-admin",
    );
    expect(disabledRes.status).toBe(503);
    await assertApprovalIntact();
    expect(
      (await dbModule.pool.query("SELECT * FROM payments WHERE booking_id = $1", [booking.id])).rows,
    ).toHaveLength(0);

    // 4. Paystack enabled but initialization FAILS (502) -> approval + walletRequested still intact
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_regression_secret"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_regression_public"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID()],
    );
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url || "");
      if (url.startsWith("https://api.paystack.co/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
        return Response.json({ status: false, message: "Invalid key" }, { status: 401 });
      }
      return realFetch(input, init);
    });
    try {
      const failedInitRes = await api(
        `/admin/ai-registrations/${sub.id}/payment-link`,
        "POST",
        { sendToChat: true },
        "clerk-admin",
      );
      expect(failedInitRes.status).toBe(502);
      await assertApprovalIntact();
    } finally {
      vi.unstubAllGlobals();
    }

    // 5. canCurrentStaffRequestWallet / canCurrentStaffCharge bind strictly to the registering staff member
    const staffDetailRes = await api(`/admin/ai-registrations/${sub.id}`, "GET", undefined, "clerk-staff");
    expect(staffDetailRes.status).toBe(200);
    const staffDetail = await staffDetailRes.json();
    expect(staffDetail.booking.registeredByStaffId).toBe(adminProfileId);
    expect(staffDetail.canCurrentStaffRequestWallet).toBe(false);
    expect(staffDetail.walletApproval?.status).toBe("approved");
    expect(staffDetail.walletApproval?.canCurrentStaffCharge).toBe(false);

    const adminDetail = await api(`/admin/ai-registrations/${sub.id}`, "GET", undefined, "clerk-admin").then((r) =>
      r.json(),
    );
    expect(adminDetail.canCurrentStaffRequestWallet).toBe(true);
    expect(adminDetail.walletApproval?.status).toBe("approved");
    expect(adminDetail.walletApproval?.approvalId).toBe(approvalId);
    expect(adminDetail.walletApproval?.canCurrentStaffCharge).toBe(true);
  });

  it("Hybrid Smart Auto-Send toggle: auto-books clean Normal Users with instant Paystack link + Admin spot-check, while routing expiring or duplicate passports to manual review", async () => {
    // Enable Paystack + Hybrid Smart Auto-Approve toggle
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_hybrid_secret"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_hybrid_public"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID()],
    );
    const toggleRes = await api(
      "/admin/registration-settings",
      "PUT",
      { autoApproveCleanRegistrations: true },
      "clerk-admin",
    );
    expect(toggleRes.status, toggleRes.ok ? undefined : await toggleRes.text()).toBe(200);
    const savedCfg = await toggleRes.json();
    expect(savedCfg.autoApproveCleanRegistrations).toBe(true);
    expect(savedCfg.agentInstantPaymentChoice).toBe(true);

    const realFetch = globalThis.fetch;
    let initCount = 0;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url || "");
      if (url.startsWith("https://api.paystack.co/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
        initCount += 1;
        const body = JSON.parse(String(init?.body || "{}"));
        return Response.json({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/hybrid-${initCount}`,
            access_code: `hybrid_ac_${initCount}`,
            reference: body.reference,
          },
        });
      }
      return realFetch(input, init);
    });

    try {
      // 1. Clean pilgrim (>6 months validity, clear OCR, active package, no duplicate) -> auto-booked + instant Paystack link
      const cleanWa = "2348081110001";
      mocks.twilioSend.mockClear();
      await waTurn(cleanWa, "Halima Bello");
      await waTurn(cleanWa, "08081110001");
      await waTurn(cleanWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Halima",
          lastName: "Bello",
          documentNumber: "A81000001",
          nationality: "NIGERIAN",
          dateOfBirth: "1991-06-15",
          sex: "F",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2031-06-15",
        },
      });
      await waTurn(cleanWa, "", "image", jpg);
      await waTurn(cleanWa, "confirm");

      // Checkout runs after commit. Wait for actual delivery, including on slower CI workers.
      await vi.waitFor(async () => {
        await drainQueue();
        expect(mocks.twilioSend.mock.calls.some(([to, reply]) =>
          to === cleanWa && reply?.text?.includes("https://checkout.paystack.com/hybrid-1")
        )).toBe(true);
      }, { timeout: 10000, interval: 100 });

      expect(initCount).toBe(1);
      const cleanSubs = (
        await dbModule.pool.query(
          "SELECT * FROM ai_registration_submissions WHERE snapshot->>'passportNumber' = 'A81000001'",
        )
      ).rows;
      expect(cleanSubs).toHaveLength(1);
      expect(cleanSubs[0].status).toBe("approved");
      expect(cleanSubs[0].reviewed_by_id).toBeNull();
      expect(cleanSubs[0].booking_id).toBeTruthy();
      expect(cleanSubs[0].snapshot.autoApproved).toBe(true);
      expect(cleanSubs[0].snapshot.needsPassportSpotCheck).toBe(true);

      const cleanReplies = mocks.twilioSend.mock.calls
        .filter(([to]) => to === cleanWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n");
      expect(cleanReplies).toContain("Registration Confirmed & Booking Created");
      expect(cleanReplies).toContain("https://checkout.paystack.com/hybrid-1");

      // Admin stats & spot-check filter & 1-click mark verified
      const statsBefore = await api("/admin/ai-registrations/stats", "GET", undefined, "clerk-admin").then((r) =>
        r.json(),
      );
      expect(statsBefore.needsSpotCheck).toBe(1);
      const spotList = await api(
        "/admin/ai-registrations?status=approved&spotCheck=pending",
        "GET",
        undefined,
        "clerk-admin",
      ).then((r) => r.json());
      expect(spotList.submissions).toHaveLength(1);
      expect(spotList.submissions[0].autoApproved).toBe(true);
      expect(spotList.submissions[0].needsPassportSpotCheck).toBe(true);

      const verifyRes = await api(
        `/admin/ai-registrations/${cleanSubs[0].id}/spot-check`,
        "POST",
        {},
        "clerk-admin",
      );
      expect(verifyRes.status).toBe(200);
      const statsAfter = await api("/admin/ai-registrations/stats", "GET", undefined, "clerk-admin").then((r) =>
        r.json(),
      );
      expect(statsAfter.needsSpotCheck).toBe(0);

      // 2. Expiring passport (< 6 months from today) -> falls back to Admin Review Queue (no booking, no Paystack)
      const expiringDate = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const expWa = "2348081110002";
      await waTurn(expWa, "Sadiq Garba");
      await waTurn(expWa, "08081110002");
      await waTurn(expWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Sadiq",
          lastName: "Garba",
          documentNumber: "A81000002",
          nationality: "NIGERIAN",
          dateOfBirth: "1985-03-10",
          sex: "M",
          dateOfIssue: "2021-01-01",
          dateOfExpiry: expiringDate,
        },
      });
      await waTurn(expWa, "", "image", jpg);
      await waTurn(expWa, "confirm");

      const expSubs = (
        await dbModule.pool.query(
          "SELECT * FROM ai_registration_submissions WHERE snapshot->>'passportNumber' = 'A81000002'",
        )
      ).rows;
      expect(expSubs).toHaveLength(1);
      expect(expSubs[0].status).toBe("pending_review");
      expect(expSubs[0].booking_id).toBeNull();
      expect(expSubs[0].snapshot.autoApproveFallbackReason).toMatch(/6 months/i);
      expect(initCount).toBe(1);

      // 3. Duplicate passport -> falls back to Admin Review Queue (no booking, no Paystack)
      const dupWa = "2348081110003";
      await waTurn(dupWa, "Halima Bello");
      await waTurn(dupWa, "08081110003");
      await waTurn(dupWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Halima",
          lastName: "Bello",
          documentNumber: "A81000001",
          nationality: "NIGERIAN",
          dateOfBirth: "1991-06-15",
          sex: "F",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2031-06-15",
        },
      });
      await waTurn(dupWa, "", "image", jpg);
      await waTurn(dupWa, "confirm");

      const dupSubs = (
        await dbModule.pool.query(
          "SELECT * FROM ai_registration_submissions WHERE session_id IN (SELECT id FROM ai_registration_sessions WHERE channel_user_id = $1)",
          [dupWa],
        )
      ).rows;
      expect(dupSubs).toHaveLength(1);
      expect(dupSubs[0].status).toBe("pending_review");
      expect(dupSubs[0].booking_id).toBeNull();
      expect(dupSubs[0].snapshot.autoApproveFallbackReason).toMatch(/duplicate/i);
      expect(initCount).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("warns once when a chat exceeds its limit and preserves the booking draft", async () => {
    expect((await api("/admin/registration-settings", "PUT", {rateLimitPerMin: 2})).status).toBe(200);
    const sender = "2348050001111";
    await waTurn(sender, "/start");
    await waTurn(sender, "Musa Kano");
    mocks.twilioSend.mockClear();
    await waTurn(sender, "08055551212");
    await waTurn(sender, "1");
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    expect(mocks.twilioSend.mock.calls[0][1].text).toContain("not processed");
    const draft = (await dbModule.pool.query("SELECT collected_data FROM ai_registration_sessions WHERE channel_user_id=$1", [sender])).rows[0];
    expect(draft.collected_data.fullName).toBe("Musa Kano");
    expect(draft.collected_data.packageId).toBeFalsy();
  });

  it("refreshes a renumbered WhatsApp menu without buying the wrong upgrade", async () => {
    const sender = "2348055553322";
    await waTurn(sender, "", "image", jpg);
    await waTurn(sender, "08091112222");
    await waTurn(sender, "1");
    await waTurn(sender, "/special");
    await dbModule.pool.query(
      "INSERT INTO site_settings(id,key,value) VALUES ($1,'special_request_addons',$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
      [randomUUID(), JSON.stringify([{id:"two_person_room",name:"Room",category:"accommodation",price:500000,enabled:false}])]);
    await waTurn(sender, "1");
    const refreshed = mocks.twilioSend.mock.calls.at(-1)?.[1].text;
    expect(refreshed).toContain("Upgrade options changed");
    expect(refreshed).not.toContain("☑️ Speed Train");
    await waTurn(sender, "1");
    await waTurn(sender, "/status");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1].text).toContain("₦350,000");
    await waTurn(sender, "1");
    const { rows } = await dbModule.pool.query("SELECT snapshot FROM ai_registration_submissions");
    expect(rows).toHaveLength(1);
    expect(rows[0].snapshot.specialRequestAddonIds).toEqual(["speed_train"]);
  });

  it("reconfirms removed upgrades before an agent booking", async () => {
      const agentWa = "2348055553311";
      await linkDirectly("whatsapp", agentWa, agentProfileId);
      await waTurn(agentWa, "", "image", jpg);
      await waTurn(agentWa, "08091112222");
      await waTurn(agentWa, "1");
      // A disabled upgrade must be removed visibly, before creating the agency booking.
      await waTurn(agentWa, "3");
      await waTurn(agentWa, "2");
      await waTurn(agentWa, "0");
      await dbModule.pool.query(
        "INSERT INTO site_settings(id,key,value) VALUES ($1,'special_request_addons',$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
        [randomUUID(), JSON.stringify([{id:"speed_train",name:"Speed Train",category:"transport",price:200000,enabled:false}])]);
      await waTurn(agentWa, "1");
      expect(mocks.twilioSend.mock.calls.at(-1)?.[1].text).toContain("pricing changed");
      expect((await dbModule.pool.query("SELECT id FROM bookings")).rows).toHaveLength(0);
      await dbModule.pool.query("DELETE FROM site_settings WHERE key='special_request_addons'");
      await dbModule.pool.query("UPDATE agents SET commission_rate=10 WHERE id=$1", [agentId]);
      await waTurn(agentWa, "1");
      expect(mocks.twilioSend.mock.calls.at(-1)?.[1].text).toContain("₦135,000");
      expect((await dbModule.pool.query("SELECT id FROM bookings")).rows).toHaveLength(0);
      await waTurn(agentWa, "1");
      const { rows } = await dbModule.pool.query("SELECT total_price,special_request_total FROM bookings");
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].special_request_total)).toBe(0);
      expect(Number(rows[0].total_price)).toBe(135000);
  });

  it("keeps long Telegram upgrade IDs selectable and limits the callback size", async () => {
    const chat = "781111222";
    const id = "a".repeat(64);
    await dbModule.pool.query(
      "INSERT INTO site_settings(id,key,value) VALUES ($1,'special_request_addons',$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
      [randomUUID(), JSON.stringify([{id,name:"Airport assistance",category:"other",price:0,enabled:true}])]);
    await tgTurn(chat, "", "image");
    await tgTurn(chat, "08091112222");
    await tgTurn(chat, packageIds[0]);
    await tgTurn(chat, "special_req", "button");
    const button = mocks.telegramSend.mock.calls.at(-1)?.[1].buttons.find((b: {label:string}) => b.label.includes("Airport assistance"));
    expect(Buffer.byteLength(button.id)).toBeLessThanOrEqual(64);
    await tgTurn(chat, button.id, "button");
    await tgTurn(chat, "sr_done", "button");
    await tgTurn(chat, "confirm", "button");
    const {rows} = await dbModule.pool.query("SELECT snapshot FROM ai_registration_submissions");
    expect(rows[0].snapshot.specialRequestAddonIds).toEqual([id]);
  });

  it.each(["staff", "agent"])("books Telegram upgrades for linked %s with the correct room and total", async role => {
    const chat = "787654321";
    await linkDirectly("telegram", chat, role === "agent" ? agentProfileId : staffProfileId);
    await tgTurn(chat, "", "image");
    await tgTurn(chat, "08091112222");
    await tgTurn(chat, packageIds[0]);
    await tgTurn(chat, "special_req", "button");
    await tgTurn(chat, "sr_toggle:two_person_room", "button");
    await tgTurn(chat, "sr_toggle:speed_train", "button");
    await tgTurn(chat, "Wheelchair at arrival");
    await tgTurn(chat, "instant_book", "button");
    expect(mocks.telegramSend.mock.calls.at(-1)?.[1].text).toContain("Finish your special requests");
    await tgTurn(chat, "/status");
    expect(mocks.telegramSend.mock.calls.at(-1)?.[1].text).toContain("Final Check");
    await tgTurn(chat, role === "agent" ? "agent_instant_book" : "instant_book", "button");
    const { rows } = await dbModule.pool.query("SELECT agent_id,room_preference,special_requests,total_price,special_request_total FROM bookings");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({room_preference:"Double", special_requests:"Wheelchair at arrival",
      agent_id:role === "agent" ? agentId : null});
    expect(Number(rows[0].special_request_total)).toBe(700000);
    expect(Number(rows[0].total_price)).toBe(role === "agent" ? 842500 : 850000);
  });

  it("Linked Travel Agent instant payment choice: Pay from My Agent Wallet (atomic debit + receipt + idempotency) vs Full-Amount Paystack Link + admin toggle off", async () => {
    await dbModule.pool.query(`INSERT INTO agent_wallets(id, agent_id, balance) VALUES ($1, $2, 500000)`, [
      randomUUID(),
      agentId,
    ]);
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value) VALUES
        ($1, 'paystack_enabled', 'true'::jsonb),
        ($2, 'paystack_secret_key', '"sk_test_agent_choice_secret"'::jsonb),
        ($3, 'paystack_public_key', '"pk_test_agent_choice_public"'::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [randomUUID(), randomUUID(), randomUUID()],
    );

    const agentWa = "2348055551234";
    await linkDirectly("whatsapp", agentWa, agentProfileId);

    const realFetch = globalThis.fetch;
    let initCount = 0;
    vi.stubGlobal("fetch", async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input?.url || "");
      if (url.startsWith("https://api.paystack.co/integration/payment_session_timeout")) {
        return Response.json({ status: true, data: { payment_session_timeout: 3600 } });
      }
      if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
        initCount += 1;
        const body = JSON.parse(String(init?.body || "{}"));
        return Response.json({
          status: true,
          data: {
            authorization_url: `https://checkout.paystack.com/agent-choice-${initCount}`,
            access_code: `agent_ac_${initCount}`,
            reference: body.reference,
          },
        });
      }
      return realFetch(input, init);
    });

    try {
      // 1. Linked Agent registers Pilgrim 1 on Package 1 (5% commission -> ₦142,500 net)
      await waTurn(agentWa, "Abubakar Danjuma");
      await waTurn(agentWa, "08091112222");
      await waTurn(agentWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Abubakar",
          lastName: "Danjuma",
          documentNumber: "A91000001",
          nationality: "NIGERIAN",
          dateOfBirth: "1987-04-12",
          sex: "M",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2031-04-12",
        },
      });
      await waTurn(agentWa, "", "image", jpg);
      const confirmReplyObj = mocks.twilioSend.mock.calls.at(-1)?.[1];
      expect(confirmReplyObj?.buttons?.map((b: any) => b.id)).toContain("agent_instant_book");
      expect(confirmReplyObj?.buttons?.map((b: any) => b.label)).toContain("Confirm & Choose Payment");

      // Reply "1" -> agent_instant_book -> 0 Paystack rows, 2-option payment prompt with live wallet balance
      mocks.twilioSend.mockClear();
      await waTurn(agentWa, "1");
      const choiceReplyObj = mocks.twilioSend.mock.calls.at(-1)?.[1];
      const choiceReply = String(choiceReplyObj?.text || "");
      expect(choiceReply).toContain("Agency Booking Created!");
      expect(choiceReply).toContain("₦142,500");
      expect(choiceReply).toContain("₦500,000");
      expect(choiceReplyObj?.buttons?.some((b: any) => String(b.label).includes("Pay from My Agent Wallet"))).toBe(true);
      expect(initCount).toBe(0);

      const [booking1] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE passport_number = 'A91000001'")
      ).rows;
      expect(booking1.agent_id).toBe(agentId);
      expect(Number(booking1.total_price)).toBe(142500);
      expect(booking1.status).toBe("pending");

      // Reply "2" -> agent_pay_wallet:<id> -> debits Agent wallet & sends Official Payment Receipt
      mocks.twilioSend.mockClear();
      await waTurn(agentWa, "2");
      const payReplies = mocks.twilioSend.mock.calls
        .filter(([to]) => to === agentWa)
        .map(([, reply]) => String(reply?.text || ""))
        .join("\n");
      expect(payReplies).toContain("Agent Wallet Payment Successful");
      expect(payReplies).toContain("Official Payment Receipt");
      expect(payReplies).toContain("Remaining Wallet Balance: ₦357,500");

      const [walletAfter1] = (
        await dbModule.pool.query("SELECT balance FROM agent_wallets WHERE agent_id = $1", [agentId])
      ).rows;
      expect(Number(walletAfter1.balance)).toBe(357500);
      const [paidBooking1] = (
        await dbModule.pool.query("SELECT status, amount_paid FROM bookings WHERE id = $1", [booking1.id])
      ).rows;
      expect(paidBooking1.status).toBe("confirmed");
      expect(Number(paidBooking1.amount_paid)).toBe(142500);

      // Replaying /pay_my_wallet does NOT double-debit
      await waTurn(agentWa, `/pay_my_wallet ${booking1.reference}`);
      const [walletAfterReplay] = (
        await dbModule.pool.query("SELECT balance FROM agent_wallets WHERE agent_id = $1", [agentId])
      ).rows;
      expect(Number(walletAfterReplay.balance)).toBe(357500);

      // 2. Agent registers Pilgrim 2, chooses Paystack Link ("1"), and open Paystack blocks /pay_my_wallet
      await waTurn(agentWa, "/new");
      await waTurn(agentWa, "Fatima Idris");
      await waTurn(agentWa, "08091113333");
      await waTurn(agentWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Fatima",
          lastName: "Idris",
          documentNumber: "A91000002",
          nationality: "NIGERIAN",
          dateOfBirth: "1993-08-22",
          sex: "F",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2031-08-22",
        },
      });
      await waTurn(agentWa, "", "image", jpgAlt);
      await waTurn(agentWa, "1"); // agent_instant_book

      mocks.twilioSend.mockClear();
      await waTurn(agentWa, "1"); // agent_pay_paystack:<id>
      const linkReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
      expect(linkReply).toContain("Paystack Payment Link Ready");
      expect(linkReply).toContain("₦142,500");
      expect(linkReply).toContain("https://checkout.paystack.com/agent-choice-1");
      expect(initCount).toBe(1);

      const [booking2] = (
        await dbModule.pool.query("SELECT * FROM bookings WHERE passport_number = 'A91000002'")
      ).rows;
      mocks.twilioSend.mockClear();
      await waTurn(agentWa, `/pay_my_wallet ${booking2.reference}`);
      const conflictReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
      expect(conflictReply).toMatch(/active Paystack checkout/i);
      const [walletAfterConflict] = (
        await dbModule.pool.query("SELECT balance FROM agent_wallets WHERE agent_id = $1", [agentId])
      ).rows;
      expect(Number(walletAfterConflict.balance)).toBe(357500);

      // 3. Admin turns OFF agentInstantPaymentChoice -> linked Agent sees standard review-only confirmation
      expect(
        (
          await api(
            "/admin/registration-settings",
            "PUT",
            { agentInstantPaymentChoice: false },
            "clerk-admin",
          )
        ).status,
      ).toBe(200);
      await waTurn(agentWa, "/new");
      await waTurn(agentWa, "Yusuf Adamu");
      await waTurn(agentWa, "08091114444");
      await waTurn(agentWa, "1");
      mocks.extract.mockResolvedValueOnce({
        ok: true,
        provider: "gemini",
        fallbackTriggered: false,
        data: {
          isAcceptableQuality: true,
          rejectionReason: "",
          firstName: "Yusuf",
          lastName: "Adamu",
          documentNumber: "A91000003",
          nationality: "NIGERIAN",
          dateOfBirth: "1989-11-05",
          sex: "M",
          dateOfIssue: "2024-01-01",
          dateOfExpiry: "2031-11-05",
        },
      });
      await waTurn(agentWa, "", "image", Buffer.concat([Buffer.from(jpg, "base64"), Buffer.from([93])]).toString("base64"));
      const reviewOnlyObj = mocks.twilioSend.mock.calls.at(-1)?.[1];
      expect(reviewOnlyObj?.buttons?.map((b: any) => b.id)).not.toContain("agent_instant_book");
      expect(reviewOnlyObj?.buttons?.map((b: any) => b.id)).toContain("confirm");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("paginates 1000 conversations with 10000 messages and tied timestamps", async () => {
    await dbModule.pool.query(`
      INSERT INTO ai_registration_sessions(id,channel,channel_user_id,expires_at,needs_assistance,assistance_reason)
        SELECT 's'||n,'telegram',n::text,now()+interval '1 day',true,'payment_review' FROM generate_series(1,1000) n;
      INSERT INTO ai_registration_messages(session_id,direction,channel_message_id,body)
        SELECT 's'||(1+n%1000),'inbound','m'||n,'synthetic' FROM generate_series(1,10000) n;
      ANALYZE ai_registration_sessions;
      ANALYZE ai_registration_messages;
    `);
    const seen = new Set<string>();
    const started = performance.now();
    for (const page of [1,2,20]) {
      const response = await api("/admin/ai-registrations/conversations?filter=payment_review&limit=50&page="+page,"GET",undefined,"clerk-admin");
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.total).toBe(1000);
      expect(body.conversations).toHaveLength(50);
      for (const row of body.conversations) seen.add(row.sessionId);
    }
    expect(seen.size).toBe(150);
    if (process.env.CHANNEL_BENCHMARK === "1") process.stdout.write("Three inbox pages ms: "+Math.round(performance.now()-started)+"\n");
  });

  it("understands chat shortcuts and protects the draft during corrections", async () => {
    for (const [channel, sender, turn, send] of [
      ["whatsapp","2348050001122",waTurn,mocks.twilioSend],
      ["telegram","12341008",tgTurn,mocks.telegramSend],
    ] as const) {
      const reply = () => String(send.mock.calls.at(-1)?.[1]?.text);
      const snapshot = async () => (await dbModule.pool.query(
        "SELECT id,status,current_step,collected_data FROM ai_registration_sessions WHERE channel=$1 AND channel_user_id=$2 ORDER BY created_at DESC",
        [channel,sender])).rows;
      await turn(sender,"@NEW");
      expect(reply()).not.toContain("recognize");
      await turn(sender,"Musa Ibrahim");
      const before = await snapshot();
      expect(before[0].collected_data.fullName).toMatch(/musa ibrahim/i);
      for (const [input, expected] of [["/nwe","new"],["nwe","new"],["@cancl","cancel"],["@cancel","cancel"],["/verfiy RDH-1234567890","verify"]]) {
        await turn(sender,input);
        expect(reply()).toContain("Did you mean /"+expected+"?");
        expect(reply()).not.toContain("RDH-1234567890");
        expect(await snapshot()).toEqual(before);
      }
      await turn(sender,"new");
      expect(reply()).toContain("already have a registration");
      await turn(sender,"@help");
      expect(reply()).toContain("Quick commands");
      await turn(sender,"@stop_reminders");
      expect(reply()).toContain("reminders paused");
      const pref = await dbModule.pool.query("SELECT body FROM ai_registration_messages WHERE session_id=$1 AND direction='inbound' ORDER BY created_at DESC LIMIT 1",[before[0].id]);
      expect(pref.rows[0].body).toBe("/stop_reminders");
      await turn(sender,"@human");
      send.mockClear();
      await turn(sender,"@nwe");
      expect(send).not.toHaveBeenCalled();
      await turn(sender,"@bot");
      expect(send).toHaveBeenCalled();
    }
  });

  it("filters staff work and serializes competing Channel Desk claims", async () => {
    await waTurn("2348035551111", "/human");
    const base = "/admin/ai-registrations/conversations";
    const list = async (filter: string) => {
      const response = await api(base+"?limit=1&filter="+filter, "GET", undefined, "clerk-admin");
      expect(response.status).toBe(200);
      return response.json();
    };
    const initial = await list("user_requested_human");
    expect(initial.total).toBe(1);
    const id = initial.conversations[0].sessionId;
    for (const reason of ["payment_review", "booking_help", "ocr_failed", "unknown"]) {
      await dbModule.pool.query("UPDATE ai_registration_sessions SET assistance_reason=$2, assistance_requested_at=now()-interval '40 minutes' WHERE id=$1", [id,reason]);
      const page = await list(reason==="unknown" ? "unclassified" : reason);
      expect(page.health.reviewSeconds).toBeGreaterThanOrEqual(2400);
      expect(page.total).toBe(1);
    }
    expect((await list("overdue")).total).toBe(1);
    const route = base+"/"+id;
    const actors = ["clerk-staff", "clerk-admin"];
    const claims = await Promise.all(actors.map(actor=>api(route+"/assistance","PATCH",{humanTakeover:true}, actor)));
    expect(claims.map(res=>res.status).sort()).toEqual([200,409]);
    mocks.twilioSend.mockClear();
    const loser = actors[claims.findIndex(res=>res.status===409)];
    expect((await api(route+"/reply","POST",{text:"collision"},loser)).status).toBe(409);
    expect(mocks.twilioSend).not.toHaveBeenCalled();
    expect((await api(route+"/assistance","PATCH",{humanTakeover:false}, "clerk-admin")).status).toBe(200);
    const assign = await Promise.all([staffProfileId,adminProfileId].map(assignedStaffId =>
      api(route+"/assistance","PATCH",{assignedStaffId},"clerk-admin")));
    expect(assign.map(res=>res.status).sort()).toEqual([200,409]);
    await dbModule.pool.query("DELETE FROM staff_permissions WHERE user_id=$1 AND permission='ai_registrations'",[staffProfileId]);
    expect((await api(base+"?filter=payment_review","GET",undefined,"clerk-staff")).status).toBe(403);
    expect((await api(route+"/assistance","PATCH",{assignedStaffId:staffProfileId},"clerk-admin")).status).toBe(400);
  });

  it("handles Live Conversations Inbox & Human Takeover E2E (/human silence, inbox filtering, markRead, staff reply, and bot resume)", async () => {
    const pilgrimWa = "2348088881001";

    // 1. Pilgrim starts chat and requests a human via /human
    await waTurn(pilgrimWa, "/start");
    mocks.twilioSend.mockClear();

    await waTurn(pilgrimWa, "/human");
    const handoffReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(handoffReply).toContain("team member has been notified");
    expect(handoffReply).toContain("/bot");

    const [pausedSession] = (
      await dbModule.pool.query(
        "SELECT * FROM ai_registration_sessions WHERE channel = 'whatsapp' AND channel_user_id = $1 ORDER BY created_at DESC LIMIT 1",
        [pilgrimWa],
      )
    ).rows;
    expect(pausedSession).toBeDefined();
    expect(pausedSession.human_takeover).toBe(true);
    expect(pausedSession.needs_assistance).toBe(true);
    expect(pausedSession.assistance_reason).toBe("user_requested_human");
    expect(pausedSession.assistance_requested_at).not.toBeNull();

    // Admin notification created linking directly to ?tab=conversations&session=<id>
    const adminNotifs = (
      await dbModule.pool.query(
        "SELECT * FROM notifications WHERE user_id = $1 AND type = 'support' ORDER BY created_at DESC",
        [adminProfileId],
      )
    ).rows;
    expect(adminNotifs.length).toBeGreaterThanOrEqual(1);
    expect(adminNotifs[0].link).toContain(`?tab=conversations&session=${pausedSession.id}`);

    // 2. Pilgrim sends a follow-up message while paused -> bot stays 100% silent (0 outbound bot replies!)
    mocks.twilioSend.mockClear();
    await waTurn(pilgrimWa, "Assalamu Alaikum, I need help with my Mahram visa requirements.");
    expect(mocks.twilioSend).not.toHaveBeenCalled();

    // 3. Admin lists conversations filtered by needs_assistance -> returns conversation with unreadCount >= 1 & counts summary
    const listRes = await api(
      "/admin/ai-registrations/conversations?filter=needs_assistance",
      "GET",
      undefined,
      "clerk-admin",
    );
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.counts).toMatchObject({
      all: 1,
      needsAssistance: 1,
      humanTakeover: 1,
      unread: 1,
    });
    expect(listBody.conversations).toHaveLength(1);
    expect(listBody.conversations[0]).toMatchObject({
      sessionId: pausedSession.id,
      channel: "whatsapp",
      channelUserId: pilgrimWa,
      needsAssistance: true,
      humanTakeover: true,
      lastMessageBody: "Assalamu Alaikum, I need help with my Mahram visa requirements.",
      lastMessageDirection: "inbound",
      lastMessageSender: "user",
    });
    expect(listBody.conversations[0].unreadCount).toBeGreaterThanOrEqual(1);

    // 4. Admin opens conversation detail with includeHistory=true&markRead=true -> returns full transcript & clears unread count
    const detailRes = await api(
      `/admin/ai-registrations/conversations/${pausedSession.id}?includeHistory=true&markRead=true`,
      "GET",
      undefined,
      "clerk-admin",
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.conversation.sessionId).toBe(pausedSession.id);
    expect(detailBody.conversation.unreadCount).toBe(0);
    expect(detailBody.conversation.lastReadByStaffAt).toBeTruthy();

    const transcriptBodies = (detailBody.messages as Array<{ body: string | null }>).map((m) => m.body || "");
    expect(transcriptBodies).toContain("/start");
    expect(transcriptBodies).toContain("/human");
    expect(transcriptBodies).toContain("Assalamu Alaikum, I need help with my Mahram visa requirements.");

    // Verify unread count is now 0 on the list endpoint too
    const listAfterRead = await api(
      "/admin/ai-registrations/conversations?filter=needs_assistance",
      "GET",
      undefined,
      "clerk-admin",
    ).then((r) => r.json());
    expect(listAfterRead.conversations[0].unreadCount).toBe(0);
    expect(listAfterRead.counts.unread).toBe(0);

    // 5. Admin sends a live reply -> delivers via Twilio adapter, records outbound message with metadata.sender === "staff", sets lastStaffReplyAt
    mocks.twilioSend.mockClear();
    const staffReplyText = "Wa Alaikum Salam! Admin Desk here — please share your Mahram's name and passport number.";
    const replyRes = await api(
      `/admin/ai-registrations/conversations/${pausedSession.id}/reply`,
      "POST",
      { text: staffReplyText, pauseBot: true },
      "clerk-admin",
    );
    expect(replyRes.status).toBe(200);
    const replyBody = await replyRes.json();
    expect(replyBody.sent).toBe(true);
    expect(replyBody.message.sender).toBe("staff");
    expect(replyBody.message.metadata).toMatchObject({
      sender: "staff",
      staffId: adminProfileId,
      staffName: "Admin Desk",
    });
    expect(replyBody.session.lastStaffReplyAt).toBeTruthy();

    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    expect(mocks.twilioSend).toHaveBeenCalledWith(pilgrimWa, { text: staffReplyText });

    const [savedStaffMsg] = (
      await dbModule.pool.query(
        "SELECT * FROM ai_registration_messages WHERE id = $1",
        [replyBody.message.id],
      )
    ).rows;
    expect(savedStaffMsg.direction).toBe("outbound");
    expect(savedStaffMsg.metadata?.sender).toBe("staff");

    const [sessionAfterReply] = (
      await dbModule.pool.query(
        "SELECT last_staff_reply_at, human_takeover FROM ai_registration_sessions WHERE id = $1",
        [pausedSession.id],
      )
    ).rows;
    expect(sessionAfterReply.last_staff_reply_at).not.toBeNull();
    expect(sessionAfterReply.human_takeover).toBe(true);

    // 6. Admin hands conversation back to bot with notifyUserOnResume: true -> sends resume message, and pilgrim's next message is handled by bot again
    mocks.twilioSend.mockClear();
    const resumeRes = await api(
      `/admin/ai-registrations/conversations/${pausedSession.id}/assistance`,
      "PATCH",
      { humanTakeover: false, needsAssistance: false, notifyUserOnResume: true },
      "clerk-admin",
    );
    expect(resumeRes.status).toBe(200);
    const resumeBody = await resumeRes.json();
    expect(resumeBody.notifiedUser).toBe(true);
    expect(resumeBody.session.humanTakeover).toBe(false);
    expect(resumeBody.session.needsAssistance).toBe(false);

    await drainQueue();
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    expect(String(mocks.twilioSend.mock.calls[0]?.[1]?.text || "")).toContain("back online");

    // Pilgrim's next message is handled by the automated bot again
    mocks.twilioSend.mockClear();
    await waTurn(pilgrimWa, "Musa Kano");
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    const [resumedSession] = (
      await dbModule.pool.query(
        "SELECT human_takeover, needs_assistance, current_step, collected_data FROM ai_registration_sessions WHERE id = $1",
        [pausedSession.id],
      )
    ).rows;
    expect(resumedSession.human_takeover).toBe(false);
    expect(resumedSession.needs_assistance).toBe(false);
    expect(resumedSession.collected_data.fullName).toBe("Musa Kano");
    expect(resumedSession.current_step).toBe("awaiting_contact");
  });

  it("handles Cross-Department Staff Collaboration in WhatsApp -> Live Website Sync E2E (/handoff, /visa, /passport, /find, /note, /menu)", async () => {
    const regStaffId = randomUUID();
    const visaStaffId = randomUUID();
    const passportStaffId = randomUUID();

    await dbModule.pool.query(
      `INSERT INTO profiles(id, clerk_user_id, email, full_name, phone, role, account_status)
       VALUES
         ($1, 'clerk-reg-staff', 'reg-staff@test.invalid', 'Zainab Reg', '08031110001', 'staff', 'active'),
         ($2, 'clerk-visa-staff', 'visa-staff@test.invalid', 'Umar Visa', '08031110002', 'staff', 'active'),
         ($3, 'clerk-passport-staff', 'passport-staff@test.invalid', 'Bala Passport', '08031110003', 'staff', 'active')`,
      [regStaffId, visaStaffId, passportStaffId],
    );
    await dbModule.pool.query(
      `INSERT INTO staff_permissions(id, user_id, permission)
       VALUES
         ($1, $2, 'register_pilgrim'),
         ($3, $4, 'visa_management'),
         ($5, $6, 'passports')`,
      [
        randomUUID(), regStaffId,
        randomUUID(), visaStaffId,
        randomUUID(), passportStaffId,
      ],
    );

    const regStaffWa = "2348031110001";
    const visaStaffWa = "2348031110002";
    const passportStaffWa = "2348031110003";

    await linkDirectly("whatsapp", regStaffWa, regStaffId);
    await linkDirectly("whatsapp", visaStaffWa, visaStaffId);
    await linkDirectly("whatsapp", passportStaffWa, passportStaffId);

    // 1. Registration Staff (register_pilgrim only) books a pilgrim via instant_book
    await waTurn(regStaffWa, "Maryam Abubakar");
    await waTurn(regStaffWa, "08035556666");
    await waTurn(regStaffWa, "1");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Maryam",
        lastName: "Abubakar",
        documentNumber: "A99887766",
        nationality: "NIGERIAN",
        dateOfBirth: "1991-02-14",
        sex: "F",
        dateOfIssue: "2024-02-01",
        dateOfExpiry: "2031-02-14",
      },
    });
    await waTurn(regStaffWa, "", "image", jpg);
    await waTurn(regStaffWa, "instant_book", "button");

    const [booking] = (
      await dbModule.pool.query("SELECT * FROM bookings WHERE passport_number = 'A99887766'")
    ).rows;
    expect(booking).toBeDefined();
    expect(booking.reference).toMatch(/^RDH-/);
    expect(booking.registered_by_staff_id).toBe(regStaffId);

    const [submission] = (
      await dbModule.pool.query("SELECT * FROM ai_registration_submissions WHERE booking_id = $1", [booking.id])
    ).rows;
    expect(submission).toBeDefined();

    // 2. Registration Staff runs /handoff <REF> visa Urgent Umrah batch -> Visa Dept staff proactively receives WhatsApp handoff alert
    mocks.twilioSend.mockClear();
    await waTurn(regStaffWa, `/handoff ${booking.reference} visa Urgent Umrah batch`);

    const visaHandoffAlerts = mocks.twilioSend.mock.calls
      .filter(([to]) => to === visaStaffWa)
      .map(([, reply]) => String(reply?.text || ""));
    expect(visaHandoffAlerts.length).toBeGreaterThanOrEqual(1);
    const visaAlertText = visaHandoffAlerts.join("\n");
    expect(visaAlertText).toContain("Department Handoff");
    expect(visaAlertText).toContain("Visa Dept");
    expect(visaAlertText).toContain(booking.reference);
    expect(visaAlertText).toContain("Maryam Abubakar");
    expect(visaAlertText).toContain("Zainab Reg");
    expect(visaAlertText).toContain("Urgent Umrah batch");

    // 3. Registration Staff attempting /visa <REF> approved is cleanly rejected (permission check!)
    mocks.twilioSend.mockClear();
    await waTurn(regStaffWa, `/visa ${booking.reference} approved`);
    const regVisaRejectText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === regStaffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(regVisaRejectText).toMatch(/visa_management|Visa department permission/i);
    const visasAfterReject = (
      await dbModule.pool.query("SELECT status, visa_number FROM visa_applications WHERE booking_id = $1", [booking.id])
    ).rows;
    expect(visasAfterReject).toHaveLength(1);
    expect(visasAfterReject[0].status).toBe("awaiting_payment");
    expect(visasAfterReject[0].visa_number).toBeNull();

    // 4. Visa Dept staff sends bare <REF> -> sees Booking Hub Card
    mocks.twilioSend.mockClear();
    await waTurn(visaStaffWa, booking.reference);
    const hubReply = mocks.twilioSend.mock.calls
      .filter(([to]) => to === visaStaffWa)
      .at(-1)?.[1];
    expect(hubReply?.text).toContain(`Booking Hub · ${booking.reference}`);
    expect(hubReply?.text).toContain("Maryam Abubakar");
    expect(hubReply?.text).not.toContain("Urgent Umrah batch");
    expect(hubReply?.text).not.toMatch(/A99887766|08035556666|Payment:/);
    await waTurn(visaStaffWa, `/visa ${booking.reference} approved VSA-998877 Visa issued`);
    expect((await dbModule.pool.query("SELECT status FROM visa_applications WHERE booking_id=$1", [booking.id])).rows[0].status).toBe("awaiting_payment");
    await dbModule.pool.query("UPDATE bookings SET status='confirmed', amount_paid=total_price WHERE id=$1", [booking.id]);
    await dbModule.pool.query("UPDATE visa_applications SET status='pending' WHERE booking_id=$1", [booking.id]);
    expect(hubReply?.buttons?.map((b: any) => b.id)).toContain(`bk_visa:${booking.id}`);
    expect(hubReply?.buttons?.map((b: any) => b.id)).not.toContain(`bk_pass:${booking.id}`);

    // Visa Dept staff runs /visa <REF> approved VSA-998877 Visa issued
    mocks.twilioSend.mockClear();
    await waTurn(visaStaffWa, `/visa ${booking.reference} approved VSA-998877 Visa issued`);

    const [visaRow] = (
      await dbModule.pool.query("SELECT * FROM visa_applications WHERE booking_id = $1", [booking.id])
    ).rows;
    expect(visaRow).toBeDefined();
    expect(visaRow.status).toBe("approved");
    expect(visaRow.visa_number).toBe("VSA-998877");
    expect(visaRow.notes).toBe("Visa issued");
    expect(visaRow.processed_by).toBe(visaStaffId);

    const [bookingAfterVisa] = (
      await dbModule.pool.query("SELECT visa_number FROM bookings WHERE id = $1", [booking.id])
    ).rows;
    expect(bookingAfterVisa.visa_number).toBe("VSA-998877");

    // Proactive WhatsApp visa approval alert delivered to booking's WhatsApp session
    const visaApprovalAlerts = mocks.twilioSend.mock.calls
      .filter(([to, reply]) => to === regStaffWa && String(reply?.text || "").includes("Visa Approved"))
      .map(([, reply]) => String(reply?.text || ""));
    expect(visaApprovalAlerts.length).toBeGreaterThanOrEqual(1);
    expect(visaApprovalAlerts[0]).toContain(booking.reference);
    expect(visaApprovalAlerts[0]).toContain("Maryam Abubakar");
    expect(visaApprovalAlerts[0]).toContain("VSA-998877");
    expect(visaApprovalAlerts[0]).toContain("Visa issued");

    // Live website GET /admin/ai-registrations/:id reflects visaStatus & visaNumber
    const detailAfterVisaRes = await api(`/admin/ai-registrations/${submission.id}`, "GET", undefined, "clerk-admin");
    expect(detailAfterVisaRes.status).toBe(200);
    const detailAfterVisa = await detailAfterVisaRes.json();
    expect(detailAfterVisa.booking).toMatchObject({
      visaStatus: "approved",
      visaNumber: "VSA-998877",
      visaNotes: "Visa issued",
    });

    // 5. Passport Dept staff (passports only) runs /passport <REF> verified Booklet verified
    mocks.twilioSend.mockClear();
    await waTurn(passportStaffWa, `/passport ${booking.reference} verified Booklet verified`);
    const passportConfirmText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === passportStaffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(passportConfirmText).toContain("Passport updated to Verified");
    expect(passportConfirmText).toContain("synced live to website");

    const [bookingAfterPassport] = (
      await dbModule.pool.query(
        "SELECT passport_status, passport_status_notes, passport_status_updated_by FROM bookings WHERE id = $1",
        [booking.id],
      )
    ).rows;
    expect(bookingAfterPassport).toMatchObject({
      passport_status: "verified",
      passport_status_notes: "Booklet verified",
      passport_status_updated_by: passportStaffId,
    });

    // Live website GET /admin/passports returns passportStatus & passportStatusNotes
    const passportsRes = await api(
      `/admin/passports?search=${encodeURIComponent(booking.reference)}`,
      "GET",
      undefined,
      "clerk-passport-staff",
    );
    expect(passportsRes.status).toBe(200);
    const passportsBody = await passportsRes.json();
    const matchedPassport = passportsBody.passports.find((p: any) => p.id === booking.id);
    expect(matchedPassport).toBeDefined();
    expect(matchedPassport).toMatchObject({
      passportStatus: "verified",
      passportStatusNotes: "Booklet verified",
    });

    // 6. Staff runs /find <pilgrim name>, /note <REF> VIP wheelchair needed, and /menu
    mocks.twilioSend.mockClear();
    await waTurn(regStaffWa, "/find Maryam Abubakar");
    const findText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === regStaffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(findText).toContain(`Booking Hub · ${booking.reference}`);
    expect(findText).toContain("Maryam Abubakar");
    expect(findText).not.toContain("VSA-998877");
    expect(findText).not.toMatch(/A99887766|08035556666|Payment:|Visa Status:|Passport Status:/);

    mocks.twilioSend.mockClear();
    await waTurn(regStaffWa, `/note ${booking.reference} VIP wheelchair needed`);
    const noteText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === regStaffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(noteText).toContain("Department note saved");
    expect(noteText).not.toContain("VIP wheelchair needed");

    mocks.twilioSend.mockClear();
    await waTurn(regStaffWa, "/menu");
    const menuText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === regStaffWa)
      .map(([, reply]) => String(reply?.text || ""))
      .join("\n");
    expect(menuText).toContain("FlyRaudah Staff Desk");
    expect(menuText).toContain("Zainab Reg");

    // Verify GET /admin/ai-registrations/:id departmentLogs contains handoff + visa + passport + note entries
    const finalDetailRes = await api(`/admin/ai-registrations/${submission.id}`, "GET", undefined, "clerk-admin");
    expect(finalDetailRes.status).toBe(200);
    const finalDetail = await finalDetailRes.json();
    const logs = finalDetail.booking.departmentLogs as Array<Record<string, any>>;
    expect(logs.map((l) => l.type)).toEqual(["handoff", "visa", "passport", "note"]);
    expect(logs[0]).toMatchObject({
      type: "handoff",
      actorId: regStaffId,
      targetDepartment: "visa",
      note: "Urgent Umrah batch",
    });
    expect(logs[1]).toMatchObject({
      type: "visa",
      actorId: visaStaffId,
      status: "approved",
    });
    expect(String(logs[1].note)).toContain("VSA-998877");
    expect(String(logs[1].note)).toContain("Visa issued");
    expect(logs[2]).toMatchObject({
      type: "passport",
      actorId: passportStaffId,
      status: "verified",
      note: "Booklet verified",
    });
    expect(logs[3]).toMatchObject({
      type: "note",
      actorId: regStaffId,
      note: "VIP wheelchair needed",
    });
  });

  it("explains tracking and agent linking according to the actual channel", async () => {
    await waTurn("2348091123344", "/help");
    const wa = mocks.twilioSend.mock.calls.at(-1)?.[1].text;
    expect(wa).toContain("payment, visa and ticket progress");
    expect(wa).toContain("/agent YOUR_CODE");
    await tgTurn("98712345", "/help");
    const tg = mocks.telegramSend.mock.calls.at(-1)?.[1].text;
    expect(tg).toContain("recent registration statuses");
    expect(tg).not.toContain("/agent YOUR_CODE");
    expect(tg).toContain("/link LINK-");
  });

  it("keeps the 4-step WhatsApp flow intact while supporting optional Special Requests, Join total-lead greetings, Telegram toggles, and visa_only pruning", async () => {
    // 1. WhatsApp Sandbox "Join total-lead" greeting shows Welcome Menu instead of saving as pilgrim name
    const waUser = "2348091112233";
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "Join total-lead");
    const joinReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(joinReply?.text || "")).toContain("Welcome to FlyRaudah Pilgrim Registration");
    const [sessAfterJoin] = (
      await dbModule.pool.query(
        "SELECT current_step, collected_data FROM ai_registration_sessions WHERE channel = 'whatsapp' AND channel_user_id = $1",
        [waUser],
      )
    ).rows;
    expect(sessAfterJoin.current_step).toBe("awaiting_name");
    expect(sessAfterJoin.collected_data.fullName).toBeUndefined();

    // 2. Standard 4-step WhatsApp flow reaches Final Check with 3 Meta-safe buttons (confirm, special_req, /cancel)
    await waTurn(waUser, "Aisha Danladi");
    await waTurn(waUser, "08031112233");
    await waTurn(waUser, "1"); // Umrah Tier 1 (price 150,000; other tier room upgrade = 500,000; speed train = 200,000)
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "", "image");
    const finalCheckReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(finalCheckReply?.text || "")).toContain("Final Check");
    expect(String(finalCheckReply?.text || "")).toContain("Standard 4-Person Room (Included)");
    expect(finalCheckReply?.buttons?.map((b: any) => b.id)).toEqual(["confirm", "special_req", "/cancel"]);

    // 3. Pilgrim taps "2" (special_req) -> opens optional Special Request & Upgrades panel
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "2");
    const srPanel = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(srPanel?.text || "")).toContain("Optional Special Requests & Upgrades");
    expect(String(srPanel?.text || "")).toContain("2-Person Room Upgrade");
    expect(String(srPanel?.text || "")).toContain("Speed Train");

    // Toggle both 1,2 in a single WhatsApp message, then add free-text note, then reply 0 (Done)
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "1,2");
    const afterToggle = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(afterToggle?.text || "")).toContain("☑️ 2-Person Room Upgrade");
    expect(String(afterToggle?.text || "")).toContain("☑️ Speed Train");
    expect(String(afterToggle?.text || "")).toContain("₦700,000");

    mocks.twilioSend.mockClear();
    await waTurn(waUser, "Wheelchair needed at airport");
    const afterNote = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(afterNote?.text || "")).toContain("Special note saved");
    expect(String(afterNote?.text || "")).toContain("Wheelchair needed at airport");

    mocks.twilioSend.mockClear();
    await waTurn(waUser, "0");
    const updatedSummary = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(updatedSummary?.text || "")).toContain("2-Person Room Upgrade (+₦500,000)");
    expect(String(updatedSummary?.text || "")).toContain("Speed Train (+₦200,000)");
    expect(String(updatedSummary?.text || "")).toContain("Wheelchair needed at airport");
    expect(String(updatedSummary?.text || "")).toContain("Total Amount Due: ₦850,000");

    // Confirm submission (1 -> confirm)
    await waTurn(waUser, "1");
    const [sub] = (
      await dbModule.pool.query(
        "SELECT id, snapshot, status FROM ai_registration_submissions ORDER BY created_at DESC LIMIT 1",
      )
    ).rows;
    expect(sub.status).toBe("pending_review");
    expect(sub.snapshot.specialRequestAddonIds).toEqual(["two_person_room", "speed_train"]);
    expect(sub.snapshot.specialRequests).toBe("Wheelchair needed at airport");
    expect(sub.snapshot.awaitingSpecialRequest).toBeUndefined();

    // Admin approves submission -> booking gets roomPreference = Double, addons snapshot, totalPrice = 850000
    const approveRes = await api(`/admin/ai-registrations/${sub.id}/approve`, "POST", {}, "clerk-admin");
    expect(approveRes.status).toBe(200);
    const approveBody = await approveRes.json();
    const bookingId = approveBody.booking.id;
    const [bk] = (
      await dbModule.pool.query(
        "SELECT room_preference, special_requests, special_request_addons, special_request_total, total_price FROM bookings WHERE id = $1",
        [bookingId],
      )
    ).rows;
    expect(bk.room_preference).toBe("Double");
    expect(bk.special_requests).toBe("Wheelchair needed at airport");
    expect(Number(bk.special_request_total)).toBe(700000);
    expect(Number(bk.total_price)).toBe(850000);
    expect(bk.special_request_addons.map((a: any) => a.id)).toEqual(["two_person_room", "speed_train"]);

    // Admin detail endpoint exposes special requests & roomPreference on booking summary
    const detailRes = await api(`/admin/ai-registrations/${sub.id}`, "GET", undefined, "clerk-admin");
    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();
    expect(detailBody.booking).toMatchObject({
      roomPreference: "Double",
      specialRequests: "Wheelchair needed at airport",
      specialRequestTotal: 700000,
    });

    // 4. Inline shortcut ("request: Diabetic meal") + Staff instant_book + Booking Hub visibility
    const staffWa = "2348094445566";
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, profile_id, role, display_label)
       VALUES ($1, 'whatsapp', $2, $3, 'staff', 'Admin Staff')`,
      [randomUUID(), staffWa, adminProfileId],
    );
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Suleiman",
        lastName: "Garba",
        documentNumber: "B77766554",
        nationality: "NIGERIAN",
        dateOfBirth: "1986-04-12",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2031-01-01",
      },
    });
    await waTurn(staffWa, "", "image", jpgAlt);
    await waTurn(staffWa, "08034445566");
    await waTurn(staffWa, "1");
    await waTurn(staffWa, "request: Diabetic meal");
    await waTurn(staffWa, "/special");
    await waTurn(staffWa, "2"); // Speed Train (+200,000)
    await waTurn(staffWa, "0"); // Done
    for (const price of [220000, 200000]) {
      await dbModule.pool.query(
        "INSERT INTO site_settings(id,key,value) VALUES ($1,'special_request_addons',$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
        [randomUUID(), JSON.stringify([{id:"speed_train",name:"Speed Train",category:"transport",price,enabled:true}])]);
      await waTurn(staffWa, "instant_book", "button");
      const refreshed = mocks.twilioSend.mock.calls.at(-1)?.[1].text;
      expect(refreshed).toContain("pricing changed");
      expect(refreshed).toContain(price === 220000 ? "₦370,000" : "₦350,000");
      expect((await dbModule.pool.query("SELECT id FROM bookings WHERE passport_number='B77766554'")).rows).toHaveLength(0);
    }
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, "instant_book", "button");
    const staffBookText = mocks.twilioSend.mock.calls.map(([, r]) => String(r?.text || "")).join("\n");
    expect(staffBookText).toContain("Booking Created Immediately");
    expect(staffBookText).toContain("Speed Train (+₦200,000)");
    expect(staffBookText).toContain("Diabetic meal");
    expect(staffBookText).toContain("₦350,000");

    const [staffBk] = (
      await dbModule.pool.query(
        "SELECT id, reference, room_preference, special_requests, special_request_total, total_price FROM bookings WHERE passport_number = 'B77766554'",
      )
    ).rows;
    expect(staffBk.room_preference).toBe("Quad");
    expect(staffBk.special_requests).toBe("Diabetic meal");
    expect(Number(staffBk.special_request_total)).toBe(200000);
    expect(Number(staffBk.total_price)).toBe(350000);

    // Booking Hub displays Special Upgrades & Special Request
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, `/booking ${staffBk.reference}`);
    const hubText = mocks.twilioSend.mock.calls.map(([, r]) => String(r?.text || "")).join("\n");
    expect(hubText).toContain("Speed Train");
    expect(hubText).toContain("Diabetic meal");

    // 5. Telegram inline toggle (sr_toggle) + visa_only package automatically prunes two_person_room
    const visaPkgId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO packages(id, name, type, description, price, duration_days, departure_date, return_date, capacity, max_capacity, status, is_active)
       VALUES ($1, 'Visa Only Express', 'visa_only', 'Visa only', 120000, 1, '2027-03-01', '2027-03-02', 20, 20, 'active', true)`,
      [visaPkgId],
    );
    const tgChat = "998877661";
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Zainab",
        lastName: "Umar",
        documentNumber: "C55443322",
        nationality: "NIGERIAN",
        dateOfBirth: "1993-08-20",
        sex: "F",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2031-01-01",
      },
    });
    await tgTurn(tgChat, "", "image");
    await tgTurn(tgChat, "08037778899");
    await tgTurn(tgChat, packageIds[0]);
    await tgTurn(tgChat, "special_req", "button");
    await tgTurn(tgChat, "sr_toggle:two_person_room", "button");
    await tgTurn(tgChat, "sr_toggle:speed_train", "button");
    await tgTurn(tgChat, "sr_done", "button");
    await tgTurn(tgChat, "sr_clear", "button");
    expect(mocks.telegramSend.mock.calls.at(-1)?.[1].text).toContain("menu is closed");
    // Switch package to visa_only -> two_person_room must be pruned automatically while speed_train stays
    mocks.telegramSend.mockClear();
    await tgTurn(tgChat, `package: ${visaPkgId}`);
    const tgAfterSwitch = mocks.telegramSend.mock.calls.at(-1)?.[1];
    expect(String(tgAfterSwitch?.text || "")).toContain("Visa Only Express");
    expect(String(tgAfterSwitch?.text || "")).not.toContain("2-Person Room Upgrade");
    expect(String(tgAfterSwitch?.text || "")).toContain("Speed Train (+₦200,000)");
    expect(String(tgAfterSwitch?.text || "")).toContain("Total Amount Due: ₦320,000");
    await tgTurn(tgChat, "confirm", "button");
    const tgSubmission = (await dbModule.pool.query(
      "SELECT snapshot FROM ai_registration_submissions WHERE snapshot->>'passportNumber'='C55443322'")).rows[0];
    expect(tgSubmission.snapshot.specialRequestAddonIds).toEqual(["speed_train"]);
    expect(tgSubmission.snapshot).not.toHaveProperty("upgradeMenu");
  });

  it("verifies WhatsApp Staff-for-Agent Special Requests + Wallet Approval + Receipts, custom start message greeting, picker exit keywords, and /for_agent switch", async () => {
    // 1. Custom Admin Settings whatsappStartMessage triggers Welcome Menu instead of saving as pilgrim name
    const setStartRes = await api("/admin/registration-settings", "PUT", {
      whatsappStartMessage: "Hello FlyRaudah, register me",
    });
    expect(setStartRes.status).toBe(200);
    const customUserWa = "2348096667788";
    mocks.twilioSend.mockClear();
    await waTurn(customUserWa, "Hello FlyRaudah, register me");
    const customGreetReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(customGreetReply?.text || "")).toContain("Welcome to FlyRaudah Pilgrim Registration");
    const [sessGreet] = (
      await dbModule.pool.query(
        "SELECT current_step, collected_data FROM ai_registration_sessions WHERE channel = 'whatsapp' AND channel_user_id = $1",
        [customUserWa],
      )
    ).rows;
    expect(sessGreet.current_step).toBe("awaiting_name");
    expect(sessGreet.collected_data.fullName).toBeUndefined();
    await api("/admin/registration-settings", "PUT", { whatsappStartMessage: "" });

    // 2. Replying "ok" inside Special Request picker exits cleanly back to Final Check (never saved as a note)
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Kabir",
        lastName: "Lawal",
        documentNumber: "D11223344",
        nationality: "NIGERIAN",
        dateOfBirth: "1988-09-10",
        sex: "M",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2031-01-01",
      },
    });
    await waTurn(customUserWa, "", "image");
    await waTurn(customUserWa, "08036667788");
    await waTurn(customUserWa, "1");
    await waTurn(customUserWa, "2"); // open Special Request picker
    await waTurn(customUserWa, "2"); // toggle Speed Train
    mocks.twilioSend.mockClear();
    await waTurn(customUserWa, "ok"); // natural exit keyword
    const afterOkReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(afterOkReply?.text || "")).toContain("Final Check");
    expect(String(afterOkReply?.text || "")).toContain("Speed Train (+₦200,000)");
    expect(String(afterOkReply?.text || "")).not.toContain("Special Request: ok");

    // 3. Staff-for-Agent E2E: switch /for_agent from inside /special, add upgrades + note,
    //    verify agency net pricing + upgrades (135,000 + 700,000 = 835,000), Wallet Approval prompt,
    //    Agent approval, Staff wallet charge, and Official Payment Receipts with Special Upgrades!
    const staffWa = "2348095551122";
    const agentWa = "2348095553344";
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links(id, channel, channel_user_id, profile_id, role, display_label)
       VALUES ($1, 'whatsapp', $2, $3, 'staff', 'Admin Staff'),
              ($4, 'whatsapp', $5, $6, 'agent', 'Agent User')`,
      [randomUUID(), staffWa, adminProfileId, randomUUID(), agentWa, agentProfileId],
    );
    await dbModule.pool.query(
      `INSERT INTO agent_wallets(id, agent_id, balance, updated_at)
       VALUES ($1, $2, '1500000.00', now())
       ON CONFLICT (agent_id) DO UPDATE SET balance = '1500000.00', updated_at = now()`,
      [randomUUID(), agentId],
    );

    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Hauwa",
        lastName: "Sani",
        documentNumber: "E88776655",
        nationality: "NIGERIAN",
        dateOfBirth: "1985-03-14",
        sex: "F",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2031-01-01",
      },
    });
    await waTurn(staffWa, "", "image", jpgAlt);
    await waTurn(staffWa, "08035551122");
    await waTurn(staffWa, "1"); // Umrah Tier 1 (150,000 base; agent 10% commission -> 135,000 net)
    await waTurn(staffWa, "/special");
    await waTurn(staffWa, "1,2"); // 2-Person Room (+500,000) + Speed Train (+200,000)
    await waTurn(staffWa, "Elderly pilgrim wheelchair");

    // Staff runs /for_agent while STILL inside /special -> must cleanly clear awaitingSpecialRequest and attach agent!
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, "/for_agent AGT-777");
    const agentAttachedReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(agentAttachedReply?.text || "")).toContain("Agency Selected");
    expect(String(agentAttachedReply?.text || "")).toContain("Final Check");
    expect(String(agentAttachedReply?.text || "")).toContain("2-Person Room Upgrade (+₦500,000)");
    expect(String(agentAttachedReply?.text || "")).toContain("Speed Train (+₦200,000)");
    expect(String(agentAttachedReply?.text || "")).toContain("Elderly pilgrim wheelchair");
    // 142,500 (agency net after 5% commission on 150,000) + 500,000 (room) + 200,000 (train) = 842,500
    expect(String(agentAttachedReply?.text || "")).toContain("Total Amount Due: ₦842,500");

    // Staff taps 1 (instant_book) -> creates Agency Booking with totalPrice = 842,500
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, "1");
    const staffBookedReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(String(staffBookedReply?.text || "")).toContain("Agency Booking Created");
    expect(String(staffBookedReply?.text || "")).toContain("₦842,500");
    expect(String(staffBookedReply?.text || "")).toContain("2-Person Room Upgrade (+₦500,000)");
    expect(String(staffBookedReply?.text || "")).toContain("Elderly pilgrim wheelchair");

    const [agBk] = (
      await dbModule.pool.query(
        "SELECT id, reference, room_preference, special_requests, special_request_total, total_price, agent_id FROM bookings WHERE passport_number = 'E88776655'",
      )
    ).rows;
    expect(agBk.agent_id).toBe(agentId);
    expect(agBk.room_preference).toBe("Double");
    expect(agBk.special_requests).toBe("Elderly pilgrim wheelchair");
    expect(Number(agBk.special_request_total)).toBe(700000);
    expect(Number(agBk.total_price)).toBe(842500);

    // Staff taps 2 (req_wallet) -> Agent receives Wallet Approval Request displaying Special Upgrades & ₦842,500
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, "2");
    const agentWalletReqText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === agentWa)
      .map(([, r]) => String(r?.text || ""))
      .join("\n");
    expect(agentWalletReqText).toContain("Wallet Approval Request");
    expect(agentWalletReqText).not.toContain("E88776655");
    expect(agentWalletReqText).toContain("••••655");
    expect(agentWalletReqText).toContain(`/approve_wallet ${agBk.reference} 15m`);
    expect(agentWalletReqText).toContain("2-Person Room Upgrade (+₦500,000)");
    expect(agentWalletReqText).toContain("Speed Train (+₦200,000)");
    expect(agentWalletReqText).toContain("Elderly pilgrim wheelchair");
    expect(agentWalletReqText).toContain("₦842,500");

    // Agent approves via /approve_wallet <REF> -> Staff charges via /pay_wallet <REF>
    await waTurn(agentWa, `/approve_wallet ${agBk.reference}`);
    mocks.twilioSend.mockClear();
    await waTurn(staffWa, `/pay_wallet ${agBk.reference}`);

    // Both Agent & Staff receive Official Payment Receipt showing Special Upgrades & ₦842,500
    const agentReceiptText = mocks.twilioSend.mock.calls
      .filter(([to]) => to === agentWa)
      .map(([, r]) => String(r?.text || ""))
      .join("\n");
    expect(agentReceiptText).toContain("Official Payment Receipt");
    expect(agentReceiptText).toContain("2-Person Room Upgrade (+₦500,000)");
    expect(agentReceiptText).toContain("Speed Train (+₦200,000)");
    expect(agentReceiptText).toContain("₦842,500");

    const [paidBk] = (
      await dbModule.pool.query("SELECT status, amount_paid FROM bookings WHERE id = $1", [agBk.id])
    ).rows;
    expect(paidBk.status).toBe("confirmed");
    expect(Number(paidBk.amount_paid)).toBe(842500);

    // 4. Real-world WhatsApp edge cases: "Assalamu alaykum!" greeting, dotted menu picks ("1.", "2.", "0."),
    //    multi-line "request: ..." notes, and ₦0 custom Admin add-on displaying "(Included)" (never "+Price on request")
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value, updated_at)
       VALUES ($1, 'special_request_addons', $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [
        randomUUID(),
        JSON.stringify([
          { id: "two_person_room", name: "2-Person Room Upgrade", description: "2-bed room", price: 500000, enabled: true, category: "accommodation" },
          { id: "speed_train", name: "Speed Train", description: "High-speed rail", price: 200000, enabled: true, category: "transport" },
          { id: "wheelchair_assist", name: "Wheelchair Assistance", description: "Airport mobility", price: 0, enabled: true, category: "other" },
        ]),
      ],
    );
    const edgeWa = "2348097778899";
    mocks.twilioSend.mockClear();
    await waTurn(edgeWa, "Assalamu alaykum!");
    expect(String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "")).toContain("Welcome to FlyRaudah Pilgrim Registration");

    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Nafisa",
        lastName: "Bello",
        documentNumber: "F12349876",
        nationality: "NIGERIAN",
        dateOfBirth: "1994-11-05",
        sex: "F",
        dateOfIssue: "2024-01-01",
        dateOfExpiry: "2031-01-01",
      },
    });
    await waTurn(edgeWa, "", "image");
    await waTurn(edgeWa, "08037778899");
    await dbModule.pool.query("UPDATE packages SET inclusions = ARRAY['Return Flights']");
    await waTurn(edgeWa, "1."); // dotted package pick
    await waTurn(edgeWa, "2."); // dotted Final Check button -> Special Request picker
    mocks.twilioSend.mockClear();
    await waTurn(edgeWa, "3."); // dotted toggle of ₦0 custom add-on (Wheelchair Assistance)
    const afterFreeToggle = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(afterFreeToggle).toContain("☑️ Wheelchair Assistance (Included)");
    expect(afterFreeToggle).not.toContain("Price on request");

    mocks.twilioSend.mockClear();
    await waTurn(edgeWa, "0."); // dotted Done -> back to Final Check
    const edgeFinal = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(edgeFinal).toContain("Final Check");
    expect(edgeFinal).toMatch(/Package dates: \d+ \w+ \d{4} – \d+ \w+ \d{4}/);
    expect(edgeFinal).not.toContain("Flight Schedule:");
    expect(edgeFinal).toContain("Flight details pending");
    expect(edgeFinal).toContain("Wheelchair Assistance (Included)");
    expect(edgeFinal).not.toContain("Price on request");

    mocks.twilioSend.mockClear();
    await waTurn(edgeWa, "request: Wheelchair at gate\nAlso diabetic meal");
    const afterMultiline = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(afterMultiline).toContain("Wheelchair at gate\nAlso diabetic meal");
  });

  it("includes travel dates, duration days, room type, and package inclusions in WhatsApp booking confirmation and sets 24h hold", async () => {
    // Set an earlier departure_date than the other seeded packages ('2027-02-01') so packageIds[0] is option #1
    await dbModule.pool.query(
      `UPDATE packages
       SET departure_date = '2027-01-10',
           return_date = '2027-01-24',
           duration_days = 14,
           inclusions = ARRAY['Return Flight', 'Umrah Visa', 'Makkah Hotel', 'Transfers', 'Breakfast']
       WHERE id = $1`,
      [packageIds[0]],
    );
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value, updated_at)
       VALUES ($1, 'ai_registration_config', $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE
       SET value = jsonb_set(COALESCE(site_settings.value::jsonb, '{}'::jsonb), '{autoApproveCleanRegistrations}', 'true'::jsonb),
           updated_at = now()`,
      [randomUUID(), JSON.stringify({ autoApproveCleanRegistrations: true })],
    );

    const waUser = "2348066112233";
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Zainab",
        lastName: "Garba",
        documentNumber: "G55667788",
        nationality: "NIGERIAN",
        dateOfBirth: "1991-06-15",
        sex: "F",
        dateOfIssue: "2024-02-01",
        dateOfExpiry: "2032-02-01",
      },
    });

    await waTurn(waUser, "Hi");
    await waTurn(waUser, "", "image");
    await waTurn(waUser, "08066112233");
    await waTurn(waUser, "1");
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "1"); // Confirm & submit -> auto-approve booking

    const replyTexts = mocks.twilioSend.mock.calls.map(([, r]) => String(r?.text || "")).join("\n");
    expect(replyTexts).toContain("Registration Confirmed & Booking Created!");
    expect(replyTexts).toContain("Travel Dates: 10 Jan 2027 – 24 Jan 2027 (14 days)");
    expect(replyTexts).toContain("Room Type: 4-Person Room (Standard)");
    expect(replyTexts).toContain("Package Includes: Return Flight • Umrah Visa • Makkah Hotel • Transfers (+1 more)");
    expect(replyTexts).toContain("24 hours");

    const [createdBk] = (
      await dbModule.pool.query(
        "SELECT id, reference, status, capacity_hold_expires_at, source FROM bookings WHERE passport_number = 'G55667788' ORDER BY created_at DESC LIMIT 1",
      )
    ).rows;
    expect(createdBk).toBeTruthy();
    expect(createdBk.source).toBe("whatsapp_ai");
    expect(createdBk.capacity_hold_expires_at).not.toBeNull();
    const holdHours = (new Date(createdBk.capacity_hold_expires_at).getTime() - Date.now()) / (60 * 60 * 1000);
    expect(holdHours).toBeGreaterThan(23);
    expect(holdHours).toBeLessThanOrEqual(24.1);
  });

  it("supports bulk direct messaging by package tier and specific package on the WhatsApp & Telegram desk", async () => {
    const econPkgId = randomUUID();
    const luxPkgId = randomUUID();
    const archivedEconPkgId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO packages (id, name, type, category, description, price, duration_days, departure_date, return_date, capacity, max_capacity, current_bookings, status, is_active)
       VALUES
         ($1, 'Ramadan Economy Umrah', 'umrah', 'budget', 'Economy package', '1200000', 10, '2027-05-01', '2027-05-11', 50, 50, 3, 'active', true),
         ($2, 'Ramadan Luxury Umrah', 'umrah', 'premium', 'Luxury package', '3500000', 14, '2027-05-05', '2027-05-19', 50, 50, 1, 'active', true),
         ($3, 'Archived 2025 Economy Umrah', 'umrah', 'budget', 'Archived historical package', '900000', 10, '2025-05-01', '2025-05-11', 50, 50, 1, 'archived', false)`,
      [econPkgId, luxPkgId, archivedEconPkgId],
    );

    const p1 = randomUUID();
    const p2 = randomUUID();
    const p3 = randomUUID();
    const p4 = randomUUID();
    const p5 = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO profiles (id, clerk_user_id, email, full_name, phone, role, account_status)
       VALUES
         ($1, $2, 'econ1@example.test', 'Ibrahim Musa', '08031110001', 'user', 'active'),
         ($3, $4, 'econ2@example.test', 'Halima Sani', '08031110002', 'user', 'active'),
         ($5, $6, 'lux1@example.test', 'Alhaji Bello', '08031110003', 'user', 'active'),
         ($7, $8, 'walkin-econ4@raudah.internal', 'Suleiman Garba', '08031110004', 'user', 'active'),
         ($9, $10, 'archived-econ@example.test', 'Old Pilgrim', '08031110005', 'user', 'active')`,
      [p1, `clerk-${p1}`, p2, `clerk-${p2}`, p3, `clerk-${p3}`, p4, `walkin-${p4}`, p5, `clerk-${p5}`],
    );

    const tgSessionId = randomUUID();
    const staffWaSessionId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions (id, channel, channel_user_id, display_name, status, current_step, collected_data, expires_at)
       VALUES
         ($1, 'telegram', '99001122', 'Halima Sani', 'approved', 'done', '{"actorRole":"user"}'::jsonb, now() + interval '7 days'),
         ($2, 'whatsapp', '2348099998888', 'Staff Operator', 'approved', 'done', '{"actorRole":"staff"}'::jsonb, now() + interval '7 days')`,
      [tgSessionId, staffWaSessionId],
    );

    await dbModule.pool.query(
      `INSERT INTO bookings (id, reference, user_id, registered_by_staff_id, package_id, status, total_price, amount_paid, full_name, phone, room_preference, source, ai_session_id)
       VALUES
         ($1, 'RDH-ECON001', $2, NULL, $3, 'confirmed', '1200000', '1200000', 'Ibrahim Musa', '08031110001', 'Quad', 'direct', NULL),
         ($4, 'RDH-ECON002', $5, NULL, $3, 'pending', '1200000', '0', 'Halima Sani', '08031110002', 'Quad', 'telegram_ai', $6),
         ($7, 'RDH-LUX001', $8, NULL, $9, 'confirmed', '3500000', '3500000', 'Alhaji Bello', '08031110003', 'Double', 'direct', NULL),
         ($10, 'RDH-ECON003', $11, $12, $3, 'confirmed', '1200000', '1200000', 'Suleiman Garba', '08031110004', 'Triple', 'whatsapp_ai', $13),
         ($14, 'RDH-ARC001', $15, NULL, $16, 'confirmed', '900000', '900000', 'Old Pilgrim', '08031110005', 'Quad', 'direct', NULL)`,
      [
        randomUUID(), p1, econPkgId,
        randomUUID(), p2, tgSessionId,
        randomUUID(), p3, luxPkgId,
        randomUUID(), p4, staffProfileId, staffWaSessionId,
        randomUUID(), p5, archivedEconPkgId,
      ],
    );

    // 1. Unauthorized normal user is rejected
    const forbidden = await fetch(`${baseUrl}/admin/ai-registrations/broadcast/packages`, {
      headers: { "x-test-user": `clerk-${p1}` },
    });
    expect(forbidden.status).toBe(403);

    // 2. Staff with ai_registrations permission loads broadcast packages list (excludes archived packages)
    const pkgRes = await fetch(`${baseUrl}/admin/ai-registrations/broadcast/packages`, {
      headers: { "x-test-user": "clerk-staff" },
    });
    expect(pkgRes.status).toBe(200);
    const pkgJson = (await pkgRes.json()) as any;
    const econOption = pkgJson.packages.find((p: any) => p.id === econPkgId);
    expect(econOption).toMatchObject({ name: "Ramadan Economy Umrah", category: "budget", activeCount: 3 });
    expect(pkgJson.packages.some((p: any) => p.id === archivedEconPkgId)).toBe(false);

    // 3. Preview Economy (budget) tier -> matches Ibrahim + Suleiman (WhatsApp) + Halima (Telegram),
    //    excludes Luxury Alhaji Bello AND archived Economy Old Pilgrim, and includes live preview metadata
    const prevRes = await fetch(`${baseUrl}/admin/ai-registrations/broadcast/preview`, {
      method: "POST",
      headers: { "x-test-user": "clerk-staff", "Content-Type": "application/json" },
      body: JSON.stringify({
        packageCategory: "budget",
        packageId: "all",
        bookingStatus: "active",
        channel: "all",
        sampleMessage: "Salam {name}, orientation for {package} ({days}) is tomorrow!",
      }),
    });
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as any;
    expect(prevJson.totalBookingsMatched).toBe(3);
    expect(prevJson.whatsappCount).toBe(2);
    expect(prevJson.telegramCount).toBe(1);
    expect(prevJson.sampleRecipients.some((r: any) => r.bookingReference === "RDH-LUX001")).toBe(false);
    expect(prevJson.sampleRecipients.some((r: any) => r.bookingReference === "RDH-ARC001")).toBe(false);
    const suleimanSample = prevJson.sampleRecipients.find((r: any) => r.bookingReference === "RDH-ECON003");
    expect(suleimanSample).toMatchObject({
      channel: "whatsapp",
      pilgrimName: "Suleiman Garba",
      departureDate: "2027-05-01",
      returnDate: "2027-05-11",
      durationDays: 10,
      roomType: "3-Person Room",
    });

    // 4. Send bulk message to Economy (budget) package holders (with idempotencyKey)
    mocks.twilioSend.mockClear();
    mocks.telegramSend.mockClear();
    const idemKey = `test-idem-${randomUUID()}`;
    const sendRes = await fetch(`${baseUrl}/admin/ai-registrations/broadcast/send`, {
      method: "POST",
      headers: { "x-test-user": "clerk-staff", "Content-Type": "application/json" },
      body: JSON.stringify({
        packageCategory: "budget",
        packageId: "all",
        bookingStatus: "active",
        channel: "all",
        message: "Assalamu Alaikum {name}, departure briefing for {package} ({departure}, {days}) holds Friday 10am.",
        confirm: true,
        idempotencyKey: idemKey,
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as any;
    expect(sendJson.queuedCount).toBe(3);
    expect(sendJson.whatsappCount).toBe(2);
    expect(sendJson.telegramCount).toBe(1);

    // Retrying with the exact same idempotencyKey MUST return the same broadcastId and NOT duplicate jobs!
    const retryRes = await fetch(`${baseUrl}/admin/ai-registrations/broadcast/send`, {
      method: "POST",
      headers: { "x-test-user": "clerk-staff", "Content-Type": "application/json" },
      body: JSON.stringify({
        packageCategory: "budget",
        packageId: "all",
        bookingStatus: "active",
        channel: "all",
        message: "Assalamu Alaikum {name}, departure briefing for {package} ({departure}, {days}) holds Friday 10am.",
        confirm: true,
        idempotencyKey: idemKey,
      }),
    });
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as any;
    expect(retryJson.broadcastId).toBe(sendJson.broadcastId);
    expect(retryJson.queuedCount).toBe(3);

    // Drain outbound queue and confirm both WhatsApp & Telegram personalized deliveries (no duplicates!)
    while (await queue.processNextJob()) { /* drain */ }

    const waBroadcasts = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348031110001");
    expect(waBroadcasts).toHaveLength(1);
    expect(String(waBroadcasts[0][1]?.text || "")).toContain("Ibrahim Musa");
    expect(String(waBroadcasts[0][1]?.text || "")).toContain("Ramadan Economy Umrah");
    expect(String(waBroadcasts[0][1]?.text || "")).toContain("10 days");

    // Staff-registered booking MUST deliver to the pilgrim's phone, NEVER the staff operator's WhatsApp!
    const staffRegisteredPilgrimWa = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348031110004");
    expect(staffRegisteredPilgrimWa).toHaveLength(1);
    expect(String(staffRegisteredPilgrimWa[0][1]?.text || "")).toContain("Suleiman Garba");
    expect(mocks.twilioSend.mock.calls.some(([to]) => to === "2348099998888")).toBe(false);

    const tgBroadcasts = mocks.telegramSend.mock.calls.filter(([to]) => to === "99001122");
    expect(tgBroadcasts).toHaveLength(1);
    expect(String(tgBroadcasts[0][1]?.text || "")).toContain("Halima Sani");

    // Luxury and archived Economy pilgrims must NOT have received the broadcast
    expect(mocks.twilioSend.mock.calls.some(([to]) => to === "2348031110003")).toBe(false);
    expect(mocks.twilioSend.mock.calls.some(([to]) => to === "2348031110005")).toBe(false);

    // 5. Broadcast history shows completed delivery stats
    const histRes = await fetch(`${baseUrl}/admin/ai-registrations/broadcast/history`, {
      headers: { "x-test-user": "clerk-staff" },
    });
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as any;
    const entry = histJson.broadcasts.find((b: any) => b.broadcastId === sendJson.broadcastId);
    expect(entry).toBeTruthy();
    expect(entry.queuedCount).toBe(3);
    expect(entry.delivery.completed).toBe(3);

    // 6. Permanent 63016 (outside 24h window) failure on a broadcast job MUST fail immediately on attempt 1
    //    and MUST NOT flip needs_assistance=true on the pilgrim's session!
    const failSessionId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions (id, channel, channel_user_id, display_name, status, current_step, expires_at)
       VALUES ($1, 'whatsapp', '2348031110001', 'Ibrahim Musa', 'approved', 'done', now() + interval '7 days')`,
      [failSessionId],
    );
    await queue.enqueueReply(
      "whatsapp",
      "2348031110001",
      { text: "Broadcast test 63016", suppressButtonMenu: true },
      `broadcast:failtest:whatsapp:2348031110001`,
      failSessionId,
    );
    mocks.twilioSend.mockRejectedValueOnce(new Error("Twilio send failed: HTTP 400 (code 63016)"));
    await queue.processNextJob();
    const [failedBcJob] = (
      await dbModule.pool.query(
        "SELECT status, attempts FROM ai_registration_jobs WHERE dedupe_key = 'broadcast:failtest:whatsapp:2348031110001'",
      )
    ).rows;
    expect(failedBcJob).toMatchObject({ status: "failed", attempts: 1 });
    const [failSessAfter] = (
      await dbModule.pool.query(
        "SELECT needs_assistance FROM ai_registration_sessions WHERE id = $1",
        [failSessionId],
      )
    ).rows;
    expect(failSessAfter?.needs_assistance).toBe(false);
  });

  it("sends unpaid booking payment reminders before 24h and cancels + releases slots with notice after 24h (protecting uploaded proofs)", async () => {
    const holdPkgId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO packages (id, name, type, category, description, price, duration_days, departure_date, return_date, capacity, max_capacity, current_bookings, status, is_active)
       VALUES ($1, 'Hold Test Umrah', 'umrah', 'standard', 'Test hold', '1500000', 12, '2027-06-01', '2027-06-13', 20, 20, 4, 'active', true)`,
      [holdPkgId],
    );

    const onlineUserId = randomUUID();
    const waUserId = randomUUID();
    const proofUserId = randomUUID();
    const staffClientUserId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO profiles (id, clerk_user_id, email, full_name, phone, role, account_status)
       VALUES
         ($1, $2, 'online-hold@example.test', 'Sadiq Umar', '08035550001', 'user', 'active'),
         ($3, $4, 'walkin-wa-hold@raudah.internal', 'Aisha Lawal', '08035550002', 'user', 'active'),
         ($5, $6, 'proof-hold@example.test', 'Kabir Danjuma', '08035550003', 'user', 'active'),
         ($7, $8, 'walkin-staff-hold@raudah.internal', 'Maryam Idris', '08035550004', 'user', 'active')`,
      [
        onlineUserId, `clerk-${onlineUserId}`,
        waUserId, `walkin-${waUserId}`,
        proofUserId, `clerk-${proofUserId}`,
        staffClientUserId, `walkin-${staffClientUserId}`,
      ],
    );

    const waSessionId = randomUUID();
    const staffHoldSessionId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions (id, channel, channel_user_id, display_name, status, current_step, collected_data, expires_at)
       VALUES
         ($1, 'whatsapp', '2348035550002', 'Aisha Lawal', 'approved', 'done', '{"actorRole":"user"}'::jsonb, now() + interval '7 days'),
         ($2, 'whatsapp', '2348099997777', 'Desk Officer', 'approved', 'done', '{"actorRole":"staff"}'::jsonb, now() + interval '7 days')`,
      [waSessionId, staffHoldSessionId],
    );
    // Staff operator MUST hold an active link in ai_channel_links to receive staff notices
    await dbModule.pool.query(
      `INSERT INTO ai_channel_links (id, channel, channel_user_id, profile_id, role, linked_via)
       VALUES ($1, 'whatsapp', '2348099997777', $2, 'staff', 'portal_code')
       ON CONFLICT (channel, channel_user_id) DO UPDATE SET profile_id = EXCLUDED.profile_id, role = EXCLUDED.role`,
      [randomUUID(), staffProfileId],
    );

    const onlineBkId = randomUUID();
    const waBkId = randomUUID();
    const proofBkId = randomUUID();
    const staffClientBkId = randomUUID();

    // Online booking (6h left) + Staff-registered booking (5h left) are in the <=12h reminder window;
    // WA booking (20h left) is not yet in reminder window; Proof booking (4h left) has uploaded bank transfer proof (must be skipped!)
    await dbModule.pool.query(
      `INSERT INTO bookings (id, reference, user_id, agent_id, registered_by_staff_id, package_id, status, total_price, amount_paid, full_name, phone, room_preference, source, ai_session_id, capacity_hold_expires_at)
       VALUES
         ($1, 'RDH-HOLD-ONL', $2, NULL, NULL, $3, 'pending', '1500000', '0', 'Sadiq Umar', '08035550001', 'Quad', 'direct', NULL, now() + interval '6 hours'),
         ($4, 'RDH-HOLD-WA', $5, NULL, NULL, $3, 'pending', '1500000', '0', 'Aisha Lawal', '08035550002', 'Quad', 'whatsapp_ai', $6, now() + interval '20 hours'),
         ($7, 'RDH-HOLD-PRF', $8, NULL, NULL, $3, 'pending', '1500000', '0', 'Kabir Danjuma', '08035550003', 'Quad', 'direct', NULL, now() + interval '4 hours'),
         ($9, 'RDH-HOLD-STF', $10, $11, $12, $3, 'pending', '1500000', '0', 'Maryam Idris', '08035550004', 'Quad', 'whatsapp_ai', $13, now() + interval '5 hours')`,
      [
        onlineBkId, onlineUserId, holdPkgId,
        waBkId, waUserId, waSessionId,
        proofBkId, proofUserId,
        staffClientBkId, staffClientUserId, agentId, staffProfileId, staffHoldSessionId,
      ],
    );

    const proofPaymentId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO payments (id, booking_id, user_id, amount, method, status, reference, proof_url)
       VALUES ($1, $2, $3, '1500000', 'bank_transfer', 'pending', 'TRF-PROOF-001', 'https://r2.example.test/proof.jpg')`,
      [proofPaymentId, proofBkId, proofUserId],
    );
    await dbModule.pool.query(
      `INSERT INTO visa_applications (id, booking_id, pilgrim_name, status)
       VALUES ($1, $2, 'Sadiq Umar', 'awaiting_payment')`,
      [randomUUID(), onlineBkId],
    );

    // Seed an active wallet_approval + pending commission on the staff-registered booking
    const staffBkBefore = await loadOrmBooking(staffClientBkId);
    const snapshotBefore = walletApprovalsMod.approvalSnapshot(staffBkBefore);
    const updatedAtBefore = staffBkBefore.updatedAt.getTime();
    const walletApprovalId = randomUUID();
    const commissionId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO wallet_approvals (id, booking_id, agent_id, staff_id, owner_id, amount, snapshot, expires_at)
       VALUES ($1, $2, $3, $4, $5, '1500000', $6, now() + interval '12 hours')`,
      [walletApprovalId, staffClientBkId, agentId, staffProfileId, agentProfileId, snapshotBefore],
    );
    await dbModule.pool.query(
      `INSERT INTO commissions (id, agent_id, booking_id, amount, status)
       VALUES ($1, $2, $3, '50000', 'pending')`,
      [commissionId, agentId, staffClientBkId],
    );

    const { sendUnpaidBookingReminders, expirePackageHolds } = await import("../src/services/payments/packageHolds");

    // 1. Run reminders: onlineBkId & staffClientBkId should be reminded (waBkId has 20h left; proofBkId has uploaded bank proof)
    mocks.twilioSend.mockClear();
    await dbModule.pool.query("UPDATE bookings SET created_at = capacity_hold_expires_at - interval '24 hours' WHERE id IN ($1,$2,$3,$4)", [onlineBkId, waBkId, proofBkId, staffClientBkId]);
    const mail = vi.spyOn(await import("../src/utils/email"), "sendEmail").mockResolvedValueOnce(false).mockResolvedValue(true);
    vi.stubEnv("PACKAGE_REMINDERS", "staged");
    vi.stubEnv("TWILIO_HOLD_REMINDER_SID", "HXreminder");
    const clientSession = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO ai_registration_sessions(id,channel,channel_user_id,status,expires_at)
       VALUES ($1,'whatsapp','2348035550004','approved',now()+interval '1 hour')`, [clientSession]);
    for (const session of [staffHoldSessionId, clientSession]) {
      await dbModule.pool.query(
        `INSERT INTO ai_registration_messages(id, session_id, direction, type, body, channel_message_id) VALUES ($1,$2,'inbound','text','hello',$1)`,
        [randomUUID(), session]);
    }
    const requireAirline = (required:boolean) => dbModule.pool.query(
      "UPDATE packages SET flight_required=$1 WHERE id=$2",[required,holdPkgId]);
    await requireAirline(true);
    expect((await sendUnpaidBookingReminders()).reminded).toBe(0);
    expect(mail).not.toHaveBeenCalled();
    await requireAirline(false);
    const rem1 = await sendUnpaidBookingReminders();
    expect(rem1.reminded).toBe(2);
    const {prepareReminder} = await import("../src/services/payments/packageHolds");
    const pending = (await dbModule.pool.query("SELECT payload FROM ai_registration_jobs WHERE channel_user_id='2348099997777' AND dedupe_key LIKE 'unpaid_reminder:%' AND status='pending'")).rows[0].payload;
    expect(pending.holdReminder.binding).toBe(staffProfileId);
    await requireAirline(true);
    expect(await prepareReminder(dbModule.db, "whatsapp","2348099997777", pending)).toBe(false);
    await requireAirline(false);
    await dbModule.pool.query("UPDATE ai_channel_links SET profile_id=$1 WHERE channel_user_id='2348099997777'",[adminProfileId]);
    expect(await prepareReminder(dbModule.db, "whatsapp","2348099997777", pending)).toBe(false);
    await dbModule.pool.query("UPDATE ai_channel_links SET profile_id=$1 WHERE channel_user_id='2348099997777'",[staffProfileId]);
    await dbModule.pool.query("UPDATE profiles SET account_status='suspended' WHERE id=$1",[staffProfileId]);
    expect(await prepareReminder(dbModule.db, "whatsapp","2348099997777", pending)).toBe(false);
    await dbModule.pool.query("UPDATE profiles SET account_status='active' WHERE id=$1",[staffProfileId]);
    while (await queue.processNextJob()) { /* drain */ }

    // CRITICAL: Sending unpaid reminder MUST NOT mutate bookings.updated_at or invalidate active wallet approval snapshots!
    const staffBkAfterReminder = await loadOrmBooking(staffClientBkId);
    expect(staffBkAfterReminder.updatedAt.getTime()).toBe(updatedAtBefore);
    expect(walletApprovalsMod.approvalSnapshot(staffBkAfterReminder)).toBe(snapshotBefore);

    const onlineReminders = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348035550001");
    expect(onlineReminders).toHaveLength(1);
    expect(onlineReminders[0][1]?.twilioContent).toMatchObject({
      contentSid: "HXreminder", variables: { "1": "RDH-HOLD-ONL", "2": expect.stringContaining("WAT") },
    });

    // Staff-registered booking reminder notifies BOTH linked initiating staff (with Staff/Agent Notice) AND the pilgrim!
    const staffReminderNotice = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348099997777");
    expect(staffReminderNotice).toHaveLength(1);
    expect(String(staffReminderNotice[0][1]?.text || "")).toContain("Staff/Agent Notice");
    expect(String(staffReminderNotice[0][1]?.text || "")).toContain("Maryam Idris");
    const staffClientReminder = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348035550004");
    expect(staffClientReminder).toHaveLength(1);
    expect(String(staffClientReminder[0][1]?.text || "")).toContain("Assalamu Alaikum Maryam Idris");
    expect(staffClientReminder[0][1].text).toContain("5 hours left");
    expect(staffClientReminder[0][1].text).toContain("package: 16");

    expect(mocks.twilioSend.mock.calls.some(([to]) => to === "2348035550002")).toBe(false);
    expect(mocks.twilioSend.mock.calls.some(([to]) => to === "2348035550003")).toBe(false);

    // In-app notification created for online user
    const notif1 = (
      await dbModule.pool.query("SELECT title, message FROM notifications WHERE user_id = $1", [onlineUserId])
    ).rows;
    expect(notif1.some((n: any) => String(n.title).includes("Payment Reminder"))).toBe(true);

    // Re-running reminders does NOT send duplicates
    const rem2 = await sendUnpaidBookingReminders();
    expect(rem2.reminded).toBe(0);

    expect(mail).toHaveBeenCalledTimes(1);
    await dbModule.pool.query("UPDATE bookings SET custom_data = jsonb_set(custom_data::jsonb, '{holdEmailAfter}', '0')::json WHERE id=$1", [onlineBkId]);
    expect((await sendUnpaidBookingReminders()).reminded).toBe(0);
    expect(mail).toHaveBeenCalledTimes(2);
    expect(mail.mock.calls[0][0]).toEqual(mail.mock.calls[1][0]);

    mocks.twilioSend.mockClear();
    await dbModule.pool.query("UPDATE bookings SET capacity_hold_expires_at=now()+interval '2 hours' WHERE id=$1", [onlineBkId]);
    const concurrent = await Promise.all([sendUnpaidBookingReminders(), sendUnpaidBookingReminders()]);
    expect(concurrent[0].reminded + concurrent[1].reminded).toBe(1);
    while (await queue.processNextJob()) { /* drain */ }
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    expect(mocks.twilioSend.mock.calls[0][1].twilioContent.contentSid).toBe("HXreminder");
    expect(mail.mock.calls.at(-1)?.[0].idempotencyKey).toMatch(/:soon\//);

    // Preserve a 24-hour original duration for the last stage.
    await dbModule.pool.query("UPDATE bookings SET created_at=now()-interval '23 hours 40 minutes',capacity_hold_expires_at=now()+interval '20 minutes' WHERE id=$1", [onlineBkId]);
    expect((await sendUnpaidBookingReminders()).reminded).toBe(1);
    expect(mail.mock.calls.at(-1)?.[0].idempotencyKey).toMatch(/:final\//);
    await dbModule.pool.query("UPDATE bookings SET amount_paid=1500000 WHERE id=$1", [onlineBkId]);
    while (await queue.processNextJob()) { /* drain */ }
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    await dbModule.pool.query("UPDATE bookings SET amount_paid=0 WHERE id=$1", [onlineBkId]);
    await dbModule.pool.query("UPDATE bookings SET created_at=now()-interval '1 hour', capacity_hold_expires_at=now()+interval '2 hours' WHERE id=$1", [waBkId]);
    expect((await sendUnpaidBookingReminders()).reminded).toBe(0);
    await dbModule.pool.query("UPDATE bookings SET capacity_hold_expires_at=now()+interval '50 minutes' WHERE id=$1", [waBkId]);
    await dbModule.pool.query("UPDATE ai_registration_sessions SET needs_assistance=true, assistance_reason='payment_review' WHERE id=$1", [waSessionId]);
    expect((await sendUnpaidBookingReminders()).reminded).toBe(0);
    await dbModule.pool.query("UPDATE ai_registration_sessions SET needs_assistance=false, assistance_reason=null WHERE id=$1", [waSessionId]);
    expect((await sendUnpaidBookingReminders()).reminded).toBe(1);
    await dbModule.pool.query(
      `INSERT INTO ai_registration_messages(id,session_id,direction,type,body,channel_message_id) VALUES ($1,$2,'inbound','text','/stop_reminders',$1)`,
      [randomUUID(), waSessionId]);
    while (await queue.processNextJob()) { /* drain */ }
    expect(mocks.twilioSend).toHaveBeenCalledTimes(1);
    mail.mockRestore();
    vi.unstubAllEnvs();

    // 2. Move all 4 bookings past 24-hour expiry and run expirePackageHolds()
    await dbModule.pool.query(
      `UPDATE bookings SET capacity_hold_expires_at = now() - interval '5 minutes' WHERE id IN ($1, $2, $3, $4)`,
      [onlineBkId, waBkId, proofBkId, staffClientBkId],
    );

    mocks.twilioSend.mockClear();
    await expirePackageHolds();
    while (await queue.processNextJob()) { /* drain */ }

    const rowsAfter1 = (
      await dbModule.pool.query(
        "SELECT id, status, custom_data FROM bookings WHERE id IN ($1, $2, $3, $4)",
        [onlineBkId, waBkId, proofBkId, staffClientBkId],
      )
    ).rows;
    const byId1 = new Map(rowsAfter1.map((r: any) => [r.id, r]));
    expect(byId1.get(onlineBkId)?.status).toBe("cancelled");
    expect(byId1.get(onlineBkId)?.custom_data?.cancelReason).toBe("unpaid_24h_expired");
    expect(byId1.get(waBkId)?.status).toBe("cancelled");
    expect(byId1.get(waBkId)?.custom_data?.cancelReason).toBe("unpaid_24h_expired");
    // Uploaded bank-transfer proof AND active unexpired wallet approval MUST BOTH protect bookings from auto-cancellation!
    expect(byId1.get(proofBkId)?.status).toBe("pending");
    expect(byId1.get(staffClientBkId)?.status).toBe("pending");

    // Orphaned awaiting_payment visa application on auto-cancelled booking MUST be cleaned up!
    const remainingOnlineVisas = (
      await dbModule.pool.query("SELECT id FROM visa_applications WHERE booking_id = $1", [onlineBkId])
    ).rows;
    expect(remainingOnlineVisas).toHaveLength(0);

    // CRITICAL DEADLOCK FIX: Admin MUST still be able to verify the bank-transfer proof on proofBkId even past hour 24!
    const verifyProofRes = await api(
      `/payments/${proofPaymentId}/verify`,
      "PUT",
      { status: "verified", notes: "Verified after 24h hold window" },
      "clerk-admin",
    );
    expect(verifyProofRes.status, verifyProofRes.ok ? undefined : await verifyProofRes.text()).toBe(200);
    const [proofBkConfirmed] = (
      await dbModule.pool.query("SELECT status, amount_paid FROM bookings WHERE id = $1", [proofBkId])
    ).rows;
    expect(proofBkConfirmed?.status).toBe("confirmed");
    expect(Number(proofBkConfirmed?.amount_paid)).toBe(1500000);

    // 3. Now expire the wallet approval on staffClientBkId and run expirePackageHolds() again -> must cancel + revoke + cancel commission!
    await dbModule.pool.query(
      `UPDATE wallet_approvals SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' WHERE id = $1`,
      [walletApprovalId],
    );
    await expirePackageHolds();
    while (await queue.processNextJob()) { /* drain */ }

    const [staffBkFinal] = (
      await dbModule.pool.query("SELECT status, custom_data FROM bookings WHERE id = $1", [staffClientBkId])
    ).rows;
    expect(staffBkFinal?.status).toBe("cancelled");
    expect(staffBkFinal?.custom_data?.cancelReason).toBe("unpaid_24h_expired");

    const [waApprovalAfter] = (
      await dbModule.pool.query("SELECT revoked_at FROM wallet_approvals WHERE id = $1", [walletApprovalId])
    ).rows;
    expect(waApprovalAfter?.revoked_at).not.toBeNull();
    const [commAfter] = (
      await dbModule.pool.query("SELECT status FROM commissions WHERE id = $1", [commissionId])
    ).rows;
    expect(commAfter?.status).toBe("cancelled");

    // Package capacity released by 3 seats (4 -> 1 remaining for the verified proof booking)
    const [pkgAfter] = (
      await dbModule.pool.query("SELECT current_bookings FROM packages WHERE id = $1", [holdPkgId])
    ).rows;
    expect(Number(pkgAfter.current_bookings)).toBe(1);

    // Online, WA self-booked, AND staff-registered (both linked staff + pilgrim) received clear cancellation notices
    const onlineCancel = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348035550001");
    expect(onlineCancel).toHaveLength(1);
    expect(String(onlineCancel[0][1]?.text || "")).toContain("Booking Cancelled");
    expect(String(onlineCancel[0][1]?.text || "")).toContain("24 hours");

    const waCancel = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348035550002");
    expect(waCancel).toHaveLength(1);
    expect(String(waCancel[0][1]?.text || "")).toContain("Booking Cancelled");
    expect(String(waCancel[0][1]?.text || "")).toContain("RDH-HOLD-WA");

    const staffCancelNotice = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348099997777");
    expect(staffCancelNotice).toHaveLength(1);
    expect(String(staffCancelNotice[0][1]?.text || "")).toContain("Staff/Agent Notice");
    expect(String(staffCancelNotice[0][1]?.text || "")).toContain("RDH-HOLD-STF");

    const staffClientCancel = mocks.twilioSend.mock.calls.filter(([to]) => to === "2348035550004");
    expect(staffClientCancel).toHaveLength(1);
    expect(String(staffClientCancel[0][1]?.text || "")).toContain("Booking Cancelled");
    expect(String(staffClientCancel[0][1]?.text || "")).toContain("RDH-HOLD-STF");

    // Proof-protected pilgrim received NO cancellation message
    expect(mocks.twilioSend.mock.calls.some(([to]) => to === "2348035550003")).toBe(false);

    // In-app cancellation notification created for online pilgrim
    const notifAfter = (
      await dbModule.pool.query("SELECT title FROM notifications WHERE user_id = $1", [onlineUserId])
    ).rows;
    expect(notifAfter.some((n: any) => String(n.title).includes("Booking Cancelled"))).toBe(true);
  });

  it("reopens airline selection when a deferred WhatsApp booking now requires a flight",async()=>{
    const id=randomUUID(), pkg=packageIds[0], sender="2348077112287";
    await dbModule.pool.query(`INSERT INTO package_dates(id,package_id,outbound,return_date,airline)
      VALUES ($1,$2,'2090-01-19','2090-02-02','Example Air')`,[id,pkg]);
    const reply=()=>String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    for(const text of ["Hi","Example Traveller","08077112287","Umrah Tier 1","0"]) await waTurn(sender,text);
    expect(reply()).toContain("Step 4 of 4");
    mocks.extract.mockResolvedValueOnce({ok:true,provider:"gemini",fallbackTriggered:false,data:{
      isAcceptableQuality:true,rejectionReason:"",firstName:"Example",lastName:"Traveller",
      documentNumber:"H77889901",nationality:"NIGERIAN",dateOfBirth:"1994-05-15",sex:"F",
      dateOfIssue:"2024-03-01",dateOfExpiry:"2032-03-01",
    }});
    await waTurn(sender,"","image",regressionJpg(103));
    await dbModule.pool.query(`UPDATE packages SET departure_date='2090-01-19',return_date='2090-02-02',
      flight_required=true,flight_schedule_ids=ARRAY[$1]::text[] WHERE id=$2`,[id,pkg]);
    await waTurn(sender,"confirm");
    expect(reply()).toContain("Example Air");
    expect(reply()).not.toContain("Let staff assign");
    expect((await dbModule.pool.query("SELECT id FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Example Traveller'")).rowCount).toBe(0);
  });

  it("offers package airlines in WhatsApp without ticket counts or routes",async()=>{
    const id=randomUUID(), pkg=packageIds[0];
    await dbModule.pool.query(`INSERT INTO package_dates(id,package_id,outbound,return_date,airline)
      VALUES ($1,$2,'2090-01-19','2090-02-02','EgyptAir')`,[id,pkg]);
    await dbModule.pool.query(`UPDATE packages SET departure_date='2090-01-19',return_date='2090-02-02',
      flight_required=true,flight_schedule_ids=ARRAY[$1]::text[] WHERE id=$2`,[id,pkg]);
    const sender="2348077112288";
    for(const text of ["Hi","Example Traveller","08077112288","Umrah Tier 1"]) await waTurn(sender,text);
    const reply=String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(reply).toContain("EgyptAir");
    expect(reply).not.toMatch(/null|undefined|Let staff assign|Flight details pending/i);
  });

  it("requires explicit airline choice for same-day WhatsApp departures", async () => {
    const a=randomUUID(), b=randomUUID(), c=randomUUID();
    for(const [id, airline, number] of [[a,"EgyptAir","MS880"],[b,"Ethiopian Airlines","ET101"],[c,"Other airline","XX999"]]) {
      await dbModule.pool.query(
        `INSERT INTO package_dates(id,outbound,return_date,airline,flight_number,capacity,outbound_route,return_route)
         VALUES ($1,'2090-01-19','2090-02-02',$2,$3,20,'KANO-JEDDAH','JEDDAH-KANO')`,[id,airline,number]);
    }
    await dbModule.pool.query(
      `UPDATE packages SET departure_date='2090-01-19', return_date='2090-02-02', flight_required=true,
       flight_schedule_ids=ARRAY[$1,$2]::text[] WHERE id=$3`,[a,b,packageIds[0]]);
    const sender="2348077112277";
    const last=()=>String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    for(const text of ["Hi","Example Traveller","08077112277","Umrah Tier 1"]) await waTurn(sender,text);
    expect(last()).toContain("EgyptAir");
    expect(last()).toContain("ET101");
    expect(last()).not.toContain("Other airline");
    expect(last()).not.toContain("Let staff assign");
    await waTurn(sender,"0");
    expect(last()).toContain("Choose your airline");
    await waTurn(sender,"19 January");
    expect(last()).toContain("Several flights");
    await waTurn(sender,"1");
    expect(last()).toContain("Flight schedule selected");
  });

  it("keeps unrelated flights off WhatsApp and distinguishes sold out from pending", async () => {
    await dbModule.pool.query(
      "UPDATE packages SET name='Umrah Tier 1 - 19th January', departure_date='2090-01-19', return_date='2090-02-02' WHERE id=$1",
      [packageIds[0]],
    );
    await dbModule.pool.query(
      `INSERT INTO package_dates (id, outbound, return_date, airline, status, capacity)
       VALUES ($1, '2090-01-05', '2090-01-19', 'Wrong airline', 'open', 5),
              ($2, '2090-01-19', '2090-02-02', 'Booked airline', 'open', 0)`,
      [randomUUID(), randomUUID()],
    );
    const sender = "2348077112299";
    await waTurn(sender, "Hi");
    await waTurn(sender, "Example Traveller");
    await waTurn(sender, "08077112299");
    await waTurn(sender, "Umrah Tier 1 - 19th January");
    const soldOut = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(soldOut).not.toContain("Wrong airline");
    expect(soldOut).toContain("No listed departure has enough places");
  });

  it("supports Flight Schedule selection on WhatsApp & Telegram (pagination, sole confirmation, edit flight, stale guard, deep-link, and review approval)", async () => {
    // 1. Seed 6 open flight schedules on packageIds[0] (Umrah Tier 1) so pagination + numbered pick + edit flight are exercised
    await dbModule.pool.query(
      `UPDATE packages SET departure_date = '2027-01-05', return_date = '2027-01-19', duration_days = 14 WHERE id = $1`,
      [packageIds[0]],
    );
    const d1 = randomUUID();
    const d2 = randomUUID();
    const d3 = randomUUID();
    const d4 = randomUUID();
    const d5 = randomUUID();
    const d6 = randomUUID();
    const closedDateId = randomUUID();
    const solePkgId = packageIds[1]; // Umrah Tier 2 (will get 1 sole open flight date)
    const soleDateId = randomUUID();
    await dbModule.pool.query(
      `INSERT INTO package_dates (id, package_id, outbound, outbound_route, return_date, return_route, airline, status)
       VALUES
         ($1, $10, '2027-02-10', 'KANO-JEDDAH', '2027-02-24', 'MADINAH-KANO', 'Air Peace', 'open'),
         ($2, $10, '2027-02-18', 'ABUJA-MADINAH', '2027-03-04', 'JEDDAH-ABUJA', 'Saudi Airlines', 'open'),
         ($3, $10, '2027-03-01', 'LAGOS-JEDDAH', '2027-03-15', 'MADINAH-LAGOS', 'Ethiopian Airlines', 'open'),
         ($4, $10, '2027-03-10', 'KANO-MADINAH', '2027-03-24', 'JEDDAH-KANO', 'EgyptAir', 'open'),
         ($5, $10, '2027-03-20', 'ABUJA-JEDDAH', '2027-04-03', 'MADINAH-ABUJA', 'Qatar Airways', 'open'),
         ($6, $10, '2027-04-05', 'LAGOS-MADINAH', '2027-04-19', 'JEDDAH-LAGOS', 'Turkish Airlines', 'open'),
         ($7, $10, '2027-02-12', 'KANO-JEDDAH', '2027-02-26', 'MADINAH-KANO', 'Closed Airline', 'closed'),
         ($8, $9,  '2027-06-10', 'ABUJA-JEDDAH', '2027-06-22', 'MADINAH-ABUJA', 'Max Air', 'open')`,
      [d1, d2, d3, d4, d5, d6, closedDateId, soleDateId, solePkgId, packageIds[0]],
    );

    // Enable smart auto-approve so WhatsApp booking creates a real bookings row with package_date_id
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value, updated_at)
       VALUES ($1, 'ai_registration_config', $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE
       SET value = jsonb_set(COALESCE(site_settings.value::jsonb, '{}'::jsonb), '{autoApproveCleanRegistrations}', 'true'::jsonb),
           updated_at = now()`,
      [randomUUID(), JSON.stringify({ autoApproveCleanRegistrations: true })],
    );

    // A. WhatsApp user selects Package 1 -> sees Flight Schedule Picker (Page 1 of 2, excluding closed schedule),
    //    pages to Page 2 with 'N', picks '1' (d6: Turkish Airlines), uploads passport, edits flight to d2,
    //    hits stale-flight guard when d2 closes, re-picks d1 (Air Peace), and confirms!
    const waUser = "2348077112233";
    await waTurn(waUser, "Hi");
    await waTurn(waUser, "Fatima Abdullahi");
    await waTurn(waUser, "08077112233");
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "compare 1 2");
    const comparison=String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(comparison).toContain("Package comparison");
    expect(comparison).toContain("1. Umrah Tier 1");
    expect(comparison).toContain("2. Umrah Tier 2");
    await waTurn(waUser, "1"); // Package 1 (Umrah Tier 1, 6 open schedules)

    const flightPage1 = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(flightPage1).toContain("Choose a Flight Schedule");
    expect(flightPage1).toContain("Page 1 of 2");
    expect(flightPage1).toContain("10 Feb 2027 – 24 Feb 2027 (14 days) · Kano → Jeddah · Air Peace");
    expect(flightPage1).toContain("Reply N for more dates");
    expect(flightPage1).not.toContain("Closed Airline");

    mocks.twilioSend.mockClear();
    await waTurn(waUser, "N");
    const flightPage2 = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(flightPage2).toContain("Page 2 of 2");
    expect(flightPage2).toContain("5 Apr 2027 – 19 Apr 2027 (14 days) · Lagos → Madinah · Turkish Airlines");

    mocks.twilioSend.mockClear();
    await waTurn(waUser, "1."); // Pick Turkish Airlines (d6) on Page 2
    const afterPick = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(afterPick).toContain("Flight schedule selected: 5 Apr 2027 – 19 Apr 2027");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.schedulePreview).toBe(true);
    expect(afterPick).toContain("Step 4 of 4");

    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Fatima",
        lastName: "Abdullahi",
        documentNumber: "H11223344",
        nationality: "NIGERIAN",
        dateOfBirth: "1993-04-12",
        sex: "F",
        dateOfIssue: "2024-03-01",
        dateOfExpiry: "2032-03-01",
      },
    });
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "", "image");
    const finalCheck1 = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(finalCheck1).toContain("Final Check");
    expect(finalCheck1).toContain("Flight Schedule: 5 Apr 2027 – 19 Apr 2027 (14 days) · Lagos → Madinah · Turkish Airlines");
    expect(finalCheck1).toContain("'edit flight'");

    // Edit flight from Final Check -> choose option 2 (d2: Saudi Airlines)
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "edit flight");
    expect(String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "")).toContain("Choose a Flight Schedule");
    await waTurn(waUser, "2");
    const finalCheck2 = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(finalCheck2).toContain("18 Feb 2027 – 4 Mar 2027 (14 days) · Abuja → Madinah · Saudi Airlines");

    // Admin closes d2 BEFORE user confirms -> stale guard MUST block confirmation and re-open picker!
    await dbModule.pool.query("UPDATE package_dates SET status = 'closed' WHERE id = $1", [d2]);
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "1"); // Confirm -> blocked because d2 closed!
    const staleReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(staleReply).toContain("no longer available");
    expect(staleReply).toContain("Choose a Flight Schedule");

    // Pick d1 (Air Peace) and confirm -> booking is created with package_date_id = d1 & departure_city = 'Kano'
    await waTurn(waUser, "1");
    mocks.twilioSend.mockClear();
    await waTurn(waUser, "1"); // Confirm & submit
    const bookedReply = mocks.twilioSend.mock.calls.map(([, r]) => String(r?.text || "")).join("\n");
    expect(bookedReply).toContain("Registration Confirmed & Booking Created!");
    expect(bookedReply).toContain("Travel Dates: 10 Feb 2027 – 24 Feb 2027 (14 days)");

    const [createdWaBk] = (
      await dbModule.pool.query(
        "SELECT id, package_date_id, departure_city FROM bookings WHERE passport_number = 'H11223344'",
      )
    ).rows;
    expect(createdWaBk).toMatchObject({ package_date_id: d1, departure_city: "Kano" });

    // B. Sole open flight schedule on Umrah Tier 2 must be confirmed before the passport step.
    const waSole = "2348077112244";
    await waTurn(waSole, "Hi");
    await waTurn(waSole, "Yusuf Garba");
    await waTurn(waSole, "08077112244");
    mocks.twilioSend.mockClear();
    await waTurn(waSole, "Umrah Tier 2");
    const picker = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(picker).toContain("Choose a Flight Schedule");
    expect(picker).toContain("Max Air");
    await waTurn(waSole, "1");
    const soleReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(soleReply).toContain("Flight schedule selected: 10 Jun 2027 – 22 Jun 2027 (12 days) · Abuja → Jeddah · Max Air");
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.schedulePreview).toBe(true);
    expect(soleReply).toContain("Step 4 of 4");

    // C. Telegram inline button selection (fd_pick:<id>) + manual review approval preserves packageDateId!
    await dbModule.pool.query(
      `UPDATE site_settings
       SET value = jsonb_set(COALESCE(value::jsonb, '{}'::jsonb), '{autoApproveCleanRegistrations}', 'false'::jsonb)
       WHERE key = 'ai_registration_config'`,
    );
    const tgUser = "tg-flight-user-01";
    await tgTurn(tgUser, `/start pkg_${packageIds[0]}`);
    await tgTurn(tgUser, "Aisha Danladi");
    mocks.telegramSend.mockClear();
    await tgTurn(tgUser, "08077112255"); // Deep-link pre-selected package -> immediately opens Flight Schedule Picker!
    const tgPickerMsg = mocks.telegramSend.mock.calls.at(-1)?.[1];
    expect(String(tgPickerMsg?.text || "")).toContain("Choose a Flight Schedule");
    expect((tgPickerMsg?.buttons ?? []).some((b: any) => b.id === `fd_pick:${d3}`)).toBe(true);

    await tgTurn(tgUser, `fd_pick:${d3}`, "button");
    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Aisha",
        lastName: "Danladi",
        documentNumber: "H55667788",
        nationality: "NIGERIAN",
        dateOfBirth: "1990-08-20",
        sex: "F",
        dateOfIssue: "2024-03-01",
        dateOfExpiry: "2032-03-01",
      },
    });
    await tgTurn(tgUser, "", "image", regressionJpg(99));
    await tgTurn(tgUser, "confirm");

    const [tgSub] = (
      await dbModule.pool.query(
        "SELECT id, snapshot FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Aisha Danladi'",
      )
    ).rows;
    expect(tgSub?.snapshot?.packageDateId).toBe(d3);
    expect(tgSub?.snapshot?.departureCity).toBe("Lagos");

    // Admin approves submission without overriding packageDateId -> booking inherits d3 automatically!
    const approveRes = await api(`/admin/ai-registrations/${tgSub.id}/approve`, "POST", {}, "clerk-admin");
    expect(approveRes.status, approveRes.ok ? undefined : await approveRes.text()).toBe(200);
    const approveJson = await approveRes.json();
    const [tgBk] = (
      await dbModule.pool.query("SELECT package_date_id, departure_city FROM bookings WHERE id = $1", [
        approveJson.booking.id,
      ])
    ).rows;
    expect(tgBk).toMatchObject({ package_date_id: d3, departure_city: "Lagos" });
  });

  it("guards Flight Schedule edge cases: pinned menu picks, edit package / menu exit, deferred staff assignment, admin package swap, and long Telegram callback IDs", async () => {
    const pkgA = packageIds[0];
    const pkgB = packageIds[1];
    // Reset clean schedules on pkgA (3 open schedules including a >64-byte Telegram callback ID)
    await dbModule.pool.query("DELETE FROM package_dates WHERE package_id = $1", [pkgA]);
    const pinD1 = randomUUID();
    const pinD2 = randomUUID();
    const longDateId = `pkg-flight-schedule-${"x".repeat(44)}`; // 64 chars -> fd_pick:<id> would exceed Telegram 64-byte limit!
    await dbModule.pool.query(
      `INSERT INTO package_dates (id, package_id, outbound, outbound_route, return_date, return_route, airline, status)
       VALUES
         ($1, $4, '2027-07-01', 'KANO-JEDDAH', '2027-07-15', 'MADINAH-KANO', 'Pinned Air One', 'open'),
         ($2, $4, '2027-07-10', 'ABUJA-MADINAH', '2027-07-24', 'JEDDAH-ABUJA', 'Pinned Air Two', 'open'),
         ($3, $4, '2027-07-20', 'LAGOS-JEDDAH', '2027-08-03', 'MADINAH-LAGOS', 'LongId Express', 'open')`,
      [pinD1, pinD2, longDateId, pkgA],
    );

    // 1. Pinned numbered picks: user views Page 1 (1=pinD1, 2=pinD2, 3=longDateId); admin closes pinD1 BEFORE user replies "1"
    //    -> MUST NOT silently pick pinD2; MUST warn & refresh picker!
    const waPinUser = "2348088112233";
    await waTurn(waPinUser, "Hi");
    await waTurn(waPinUser, "Ibrahim Musa");
    await waTurn(waPinUser, "08088112233");
    mocks.twilioSend.mockClear();
    await waTurn(waPinUser, "1");
    const pageShown = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(pageShown).toContain("1. 1 Jul 2027");
    expect(pageShown).toContain("Pinned Air One");
    expect(pageShown).not.toMatch(/let (?:our )?staff|^0\./im);
    await waTurn(waPinUser, "999");
    expect(String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text)).not.toMatch(/let (?:our )?staff|^0\./im);

    await dbModule.pool.query("UPDATE package_dates SET status = 'closed' WHERE id = $1", [pinD1]);
    mocks.twilioSend.mockClear();
    await waTurn(waPinUser, "1");
    const closedPickReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(closedPickReply).toContain("no longer available");
    expect(closedPickReply).toContain("Choose a Flight Schedule");
    expect(closedPickReply).toContain("Pinned Air Two");
    expect(closedPickReply).not.toContain("Flight schedule selected:");

    // 2. 'edit package' while inside awaitingFlightDate returns to Step 3 package list; '/menu' clears awaitingFlightDate
    mocks.twilioSend.mockClear();
    await waTurn(waPinUser, "edit package");
    const backToPkg = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(backToPkg).toContain("Step 3 of 4");
    expect(backToPkg).toContain("Umrah Tier 1");
    expect(backToPkg).not.toMatch(/let (?:our )?staff|^0\./im);
    expect(mocks.twilioSend.mock.calls.at(-1)?.[1]?.buttons ?? []).not.toContainEqual(expect.objectContaining({id:"staff"}));

    await waTurn(waPinUser, "1"); // Re-enter awaitingFlightDate
    mocks.twilioSend.mockClear();
    await waTurn(waPinUser, "/menu");
    const menuReply = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(menuReply).not.toContain("Please pick a flight schedule");
    const [pinSess] = (
      await dbModule.pool.query(
        "SELECT collected_data FROM ai_registration_sessions WHERE channel = 'whatsapp' AND channel_user_id = $1 ORDER BY updated_at DESC LIMIT 1",
        [waPinUser],
      )
    ).rows;
    expect(pinSess?.collected_data?.awaitingFlightDate).toBeFalsy();

    // 3. Choosing '0' ("Let staff assign flight date") MUST route to manual pending_review even when autoApproveCleanRegistrations = true!
    await dbModule.pool.query(
      `INSERT INTO site_settings(id, key, value, updated_at)
       VALUES ($1, 'ai_registration_config', $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE
       SET value = jsonb_set(COALESCE(site_settings.value::jsonb, '{}'::jsonb), '{autoApproveCleanRegistrations}', 'true'::jsonb),
           updated_at = now()`,
      [randomUUID(), JSON.stringify({ autoApproveCleanRegistrations: true })],
    );
    const waDeferUser = "2348088112244";
    await waTurn(waDeferUser, "Hi");
    await waTurn(waDeferUser, "Zainab Bello");
    await waTurn(waDeferUser, "08088112244");
    await waTurn(waDeferUser, "1");
    mocks.twilioSend.mockClear();
    await waTurn(waDeferUser, "0"); // Defer flight schedule to staff
    const deferAck = String(mocks.twilioSend.mock.calls.at(-1)?.[1]?.text || "");
    expect(deferAck).toContain("Step 4 of 4");

    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Zainab",
        lastName: "Bello",
        documentNumber: "H77889900",
        nationality: "NIGERIAN",
        dateOfBirth: "1994-05-15",
        sex: "F",
        dateOfIssue: "2024-03-01",
        dateOfExpiry: "2032-03-01",
      },
    });
    await waTurn(waDeferUser, "", "image", regressionJpg(101));
    await waTurn(waDeferUser, "1"); // Confirm

    const [deferSub] = (
      await dbModule.pool.query(
        "SELECT id, status, booking_id, snapshot FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Zainab Bello'",
      )
    ).rows;
    expect(deferSub?.status).toBe("pending_review");
    expect(deferSub?.booking_id).toBeNull();
    expect(deferSub?.snapshot?.packageDateId).toBeUndefined();
    expect(String(deferSub?.snapshot?.autoApproveFallbackReason || "")).toContain("staff assignment");

    // 4. Long package_dates.id (>56 chars) on Telegram + /start pkg_<id> when phone is already collected
    //    AND GET /admin/ai-registrations/:id enriched packageDate + Admin switching packageId on approve!
    await dbModule.pool.query(
      `UPDATE site_settings
       SET value = jsonb_set(COALESCE(site_settings.value::jsonb, '{}'::jsonb), '{autoApproveCleanRegistrations}', 'false'::jsonb)
       WHERE key = 'ai_registration_config'`,
    );
    const tgLongUser = "tg-flight-long-01";
    await tgTurn(tgLongUser, "/start");
    await tgTurn(tgLongUser, "Sadiq Umar");
    await tgTurn(tgLongUser, "08088112255"); // Phone is already collected
    mocks.telegramSend.mockClear();
    await tgTurn(tgLongUser, `/start pkg_${pkgA}`); // Deep-link with phone already collected -> opens flight picker!
    const tgLongPicker = mocks.telegramSend.mock.calls.at(-1)?.[1];
    expect(String(tgLongPicker?.text || "")).toContain("Choose a Flight Schedule");
    expect(String(tgLongPicker?.text || "")).toContain("LongId Express");
    expect(tgLongPicker.text).not.toMatch(/let (?:our )?staff|^0\./im);
    expect(tgLongPicker.buttons).not.toContainEqual(expect.objectContaining({id:"fd_staff"}));
    const longBtn = (tgLongPicker?.buttons ?? []).find((b: any) => String(b.label || "").includes("20 Jul"));
    expect(longBtn).toBeDefined();
    expect(String(longBtn.id)).toMatch(/^fd_long:[0-9a-f]{32}$/);
    expect(Buffer.byteLength(String(longBtn.id), "utf8")).toBeLessThanOrEqual(64);

    mocks.telegramSend.mockClear();
    await tgTurn(tgLongUser, String(longBtn.id), "button");
    expect(String(mocks.telegramSend.mock.calls.at(-1)?.[1]?.text || "")).toContain("LongId Express");

    mocks.extract.mockResolvedValueOnce({
      ok: true,
      provider: "gemini",
      fallbackTriggered: false,
      data: {
        isAcceptableQuality: true,
        rejectionReason: "",
        firstName: "Sadiq",
        lastName: "Umar",
        documentNumber: "H88990011",
        nationality: "NIGERIAN",
        dateOfBirth: "1989-11-02",
        sex: "M",
        dateOfIssue: "2024-03-01",
        dateOfExpiry: "2032-03-01",
      },
    });
    await tgTurn(tgLongUser, "", "image", regressionJpg(102));
    await tgTurn(tgLongUser, "confirm");

    const [longSub] = (
      await dbModule.pool.query(
        "SELECT id, snapshot FROM ai_registration_submissions WHERE snapshot->>'fullName' = 'Sadiq Umar'",
      )
    ).rows;
    expect(longSub?.snapshot?.packageDateId).toBe(longDateId);

    // GET /admin/ai-registrations/:id returns enriched packageDate metadata
    const detailBefore = await api(`/admin/ai-registrations/${longSub.id}`, "GET", undefined, "clerk-admin");
    expect(detailBefore.status).toBe(200);
    const detailBeforeJson = await detailBefore.json();
    expect(detailBeforeJson.packageDate).toMatchObject({
      id: longDateId,
      airline: "LongId Express",
      outboundRoute: "LAGOS-JEDDAH",
    });

    // Admin switches packageId from pkgA -> pkgB WITHOUT explicitly passing packageDateId -> must succeed (200) and drop stale longDateId!
    const swapApprove = await api(
      `/admin/ai-registrations/${longSub.id}/approve`,
      "POST",
      { packageId: pkgB },
      "clerk-admin",
    );
    expect(swapApprove.status, swapApprove.ok ? undefined : await swapApprove.text()).toBe(200);
    const swapJson = await swapApprove.json();
    const [swappedBk] = (
      await dbModule.pool.query("SELECT package_id, package_date_id FROM bookings WHERE id = $1", [
        swapJson.booking.id,
      ])
    ).rows;
    expect(swappedBk).toMatchObject({ package_id: pkgB, package_date_id: null });

    // GET detail AFTER approval reflects booking's packageDate (null), not stale snapshot longDateId!
    const detailAfter = await api(`/admin/ai-registrations/${longSub.id}`, "GET", undefined, "clerk-admin");
    expect(detailAfter.status).toBe(200);
    const detailAfterJson = await detailAfter.json();
    expect(detailAfterJson.packageDate).toBeNull();
  });
});
