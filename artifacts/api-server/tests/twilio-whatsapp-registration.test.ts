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

  queue = await import("../src/services/channels/ChannelQueue");
  twilioMod = await import("../src/services/channels/TwilioWhatsAppAdapter");
  metaMod = await import("../src/services/channels/WhatsAppAdapter");
  telegramMod = await import("../src/services/channels/TelegramAdapter");
  identityMod = await import("../src/services/registration/ChannelIdentityService");
  mediaMod = await import("../src/services/channels/media");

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
  if (dbModule) {
    try {
      await dbModule.pool.end();
    } catch {
      // ignore pool shutdown race
    }
  }
  if (pg) {
    try {
      await pg.stop();
    } catch {
      // ignore Windows embedded-postgres stop race
    }
  }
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
    expect(secondOpts.redirect).toBe("error");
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

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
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
      telegramEnabled: false,
      telegramUrl: null,
    });
    expect(twilioOnly.whatsappUrl).toBe("https://wa.me/14155238886?text=Hi");

    // 3) Both Twilio and Telegram enabled
    expect(
      (
        await api("/admin/registration-settings", "PUT", {
          enabled: true,
          telegramBotUsername: "@flyraudah_reg_bot",
        })
      ).status,
    ).toBe(200);

    const both = await fetch(`${baseUrl}/public/channel-registration`).then((r) => r.json());
    expect(both).toMatchObject({
      enabled: true,
      whatsappEnabled: true,
      telegramEnabled: true,
      telegramBotUsername: "flyraudah_reg_bot",
      telegramUrl: "https://t.me/flyraudah_reg_bot",
    });

    const serialized = JSON.stringify(both);
    for (const secret of [TWILIO_TOKEN, META_TOKEN, META_SECRET, META_VERIFY, TG_TOKEN, TG_SECRET]) {
      expect(serialized).not.toContain(secret);
    }
    expect(both).not.toHaveProperty("twilioAuthToken");
    expect(both).not.toHaveProperty("telegramBotToken");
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
    expect(confirmPrompt?.text).toContain("A90011223");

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

    // Confirmation offers both instant_book and confirm (review queue)
    const confirmReply = mocks.twilioSend.mock.calls.at(-1)?.[1];
    expect(confirmReply?.buttons?.map((b: any) => b.id)).toEqual(["instant_book", "confirm", "/cancel"]);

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
    expect(dupFallbackReply).toContain("Admin AI Registrations");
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
      [randomUUID(), waBookingId, adminProfileId, waPayRef],
    );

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
        return Response.json({ status: true, data: { reference: ref, status: "abandoned", domain: "test", currency: "NGN" } });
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

      // 7. Regenerate retires old checkout and creates a fresh full-balance Paystack link (₦150,000 = 15,000,000 kobo)
      const regenRes = await api(`/admin/ai-registrations/${sub.id}/payment-link`, "POST", {
        sendToChat: false,
        regenerate: true,
      });
      expect(regenRes.status).toBe(200);
      const regenBody = await regenRes.json();
      expect(regenBody.paymentCheckout.checkoutUrl).toBe("https://checkout.paystack.com/link-2");
      expect(regenBody.paymentCheckout.amountNgn).toBe(150_000);
      expect(regenBody.paymentCheckout.reused).toBe(false);
      expect(regenBody.sentToChat).toBe(false);
      expect(paystackCalls[1].body.amount).toBe(15_000_000);
      expect(paystackCalls[1].body.metadata.paymentMode).toBe("full");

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
});
