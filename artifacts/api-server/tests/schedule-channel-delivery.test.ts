import { expect, it, vi } from "vitest";
import { WhatsAppAdapter } from "../src/services/channels/WhatsAppAdapter";
import { TelegramAdapter } from "../src/services/channels/TelegramAdapter";
import { TwilioWhatsAppAdapter } from "../src/services/channels/TwilioWhatsAppAdapter";

vi.mock("../src/services/payments/receiptPdf", () => ({
  receiptMediaUrl: vi.fn(),
}));
vi.mock("@workspace/db", () => import("@workspace/db/schema"));
vi.mock("../src/services/registration/config", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../src/services/registration/config")
  >()),
  getRegistrationConfig: async () => ({
    telegramBotToken: "test",
    whatsappPhoneNumberId: "test",
    whatsappAccessToken: "test",
    whatsappApiVersion: "v22.0",
    twilioAccountSid: "test",
    twilioAuthToken: "test",
    twilioWhatsAppNumber: "2348031234567",
  }),
}));

it("keeps controls on the selected schedule and recovers from rejected media on all transports", async () => {
  const reply = {
    schedulePreview: true,
    text: "Flight selected",
    buttons: [{ id: "next", label: "Continue" }],
  };
  const calls: string[] = [];
  vi.stubEnv("CHANNEL_SCHEDULE_PHOTOS", "true");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      calls.push(decodeURIComponent(String(init.body)));
      return new Response("{}", { status: calls.length % 2 ? 400 : 200 });
    }),
  );
  try {
    for (const adapter of [
      TelegramAdapter,
      WhatsAppAdapter,
      TwilioWhatsAppAdapter,
    ]) {
      await adapter.sendReply("2348031234567", reply);
      expect(calls.at(-2)).toContain("/schedules/aircraft.jpg");
      expect(calls.at(-1)).not.toContain("/schedules/aircraft.jpg");
    }
    expect(calls).toHaveLength(6);
    for (const body of calls) {
      expect(body).toContain("Continue");
      expect(body).toMatch(/Flight[ +]selected/);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
