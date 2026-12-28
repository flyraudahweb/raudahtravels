import { expect, it, vi, afterEach } from "vitest";
import {
  approvedTemplates,
  packageTemplates,
  preparePackageTemplate,
} from "../src/services/channels/packageTemplates";
import type { RegistrationConfig } from "../src/services/registration/config";
import type { OutboundReply } from "../src/services/channels/ChannelAdapter";

const item = {
  friendly_name: "flyraudah_receipt_v1",
  language: "en",
  sid: "HX" + "a".repeat(32),
  types: { "twilio/text": { body: packageTemplates.receipt } },
  approval_requests: { status: "approved", category: "UTILITY" },
};
afterEach(() => vi.unstubAllGlobals());
it("accepts only exact, approved utility content", () => {
  expect(approvedTemplates([item]).get("receipt")).toBe(item.sid);
  for (const changed of [
    { ...item, approval_requests: { status: "received", category: "UTILITY" } },
    {
      ...item,
      approval_requests: { status: "approved", category: "MARKETING" },
    },
    { ...item, types: { "twilio/text": { body: "different" } } },
    { ...item, language: "fr" },
  ])
    expect(approvedTemplates([changed]).size).toBe(0);
});
it("sends only a receipt notice outside the chat window, never the PDF or its URL", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ contents: [item] })),
  );
  const reply: OutboundReply = {
    text: "sensitive body",
    paystackReceiptId: "internal",
    packageNotice: { kind: "receipt", reference: "RDH-123", value: "NGN 100" },
  };
  await preparePackageTemplate(
    {
      twilioAccountSid: "test",
      twilioWhatsAppNumber: "+2340000000000",
    } as RegistrationConfig,
    reply,
  );
  expect(reply.twilioContent).toEqual({
    contentSid: item.sid,
    variables: { "1": "RDH-123", "2": "NGN 100" },
  });
  expect(reply.paystackReceiptId).toBeUndefined();
  expect(reply.text).not.toContain("sensitive body");
});
it("does not attempt custom templates from Twilio Sandbox", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(
    preparePackageTemplate(
      {
        twilioAccountSid: "test",
        twilioWhatsAppNumber: "whatsapp:+14155238886",
      } as RegistrationConfig,
      { text: "test", packageNotice: { kind: "ticket", reference: "RDH-1" } },
    ),
  ).rejects.toThrow("unavailable");
  expect(fetch).not.toHaveBeenCalled();
});
