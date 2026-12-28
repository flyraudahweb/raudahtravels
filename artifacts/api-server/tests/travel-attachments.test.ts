import { expect, it, vi, afterEach } from "vitest";
import { TwilioWhatsAppAdapter } from "../src/services/channels/TwilioWhatsAppAdapter";
import { WhatsAppAdapter } from "../src/services/channels/WhatsAppAdapter";
import { TelegramAdapter } from "../src/services/channels/TelegramAdapter";
vi.mock("../src/services/payments/receiptPdf", () => ({
  receiptMediaUrl: vi.fn(),
}));
vi.mock("../src/services/registration/config", () => ({
  getRegistrationConfig: async () => ({
    twilioWhatsAppNumber: "12025550127",
    twilioAccountSid: "test",
    twilioAuthToken: "test",
    telegramBotToken: "test",
    whatsappAccessToken: "test",
    whatsappPhoneNumberId: "test",
    whatsappApiVersion: "test",
  }),
  isTwilioWhatsAppConfigured: () => true,
  normalizeWhatsAppDigits: (v: string) => v,
}));
afterEach(() => vi.unstubAllGlobals());
const travelMedia = {
  link: "https://storage.invalid/visa.pdf?signature=mock",
  filename: "FlyRaudah-visa.pdf",
};
const reply = { text: "Visa attachment", travelMedia };
it("sends a single media attachment rather than chat text through both WhatsApp providers", async () => {
  const mock = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ ok: true }),
  );
  vi.stubGlobal("fetch", mock);
  await TwilioWhatsAppAdapter.sendReply("12025550128", reply);
  const form = new URLSearchParams(String(mock.mock.calls[0][1].body));
  expect(form.get("MediaUrl")).toEqual(travelMedia.link);
  expect(form.has("Body")).toBe(false);
  await WhatsAppAdapter.sendReply("12025550128", reply);
  expect(JSON.parse(String(mock.mock.calls[1][1].body))).toMatchObject({
    type: "document",
    document: travelMedia,
  });
  expect(mock).toHaveBeenCalledTimes(2);
});
it("uploads the actual document to the private Telegram chat", async () => {
  const mock = vi.fn(async (url: string, _init: RequestInit) =>
    url === travelMedia.link
      ? new Response("%PDF-")
      : Response.json({ ok: true }),
  );
  vi.stubGlobal("fetch", mock);
  await TelegramAdapter.sendReply("123", reply);
  expect(mock.mock.calls[1][0]).toMatch(/sendDocument$/);
  const form = mock.mock.calls[1][1].body as FormData;
  expect(form.get("chat_id")).toBe("123");
  expect((form.get("document") as File).name).toBe(travelMedia.filename);
  expect(await (form.get("document") as File).text()).toBe("%PDF-");
});
