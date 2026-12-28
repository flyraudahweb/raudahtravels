import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import qr from "qrcode-generator";
import {
  inspectMedia,
  readCode,
  readReferences,
  textCheck,
} from "../src/services/payments/slipReader";
import { receiptVerificationUrl } from "../src/services/payments/receiptPdf";

describe("chat payment evidence", () => {
  it("keeps passport numbers, phone numbers and registration replies out of payment checks", () => {
    for (const v of [
      "08060112233",
      "A12345678",
      "1",
      "/pay_link RDH-1234",
      "/track",
      "/passport",
      "confirm",
    ])
      expect(textCheck(v)).toBeNull();
    expect(textCheck("rdh-1234567890")).toEqual({
      reference: "RDH-1234567890",
    });
    expect(textCheck("/verify")).toEqual({ help: true });
    expect(textCheck("/verify PAY_1234")).toEqual({ reference: "PAY_1234" });
    expect(readReferences("PAYMENT RECEIPT")).toEqual({ help: true });
    expect(readReferences("RDH-1234 RDH-5678")).toEqual({ help: true });
    expect(readReferences("Passport Nigeria")).toBeNull();
  });
  it("reads a signed QR offline and refuses modified proof", async () => {
    vi.stubEnv("SETTINGS_ENCRYPTION_KEY", "23".repeat(32));
    try {
      const url = receiptVerificationUrl("sample-payment")!;
      expect(readCode(url.replace("sample", "another"))).toEqual({
        help: true,
      });
      const code = qr(0, "M");
      code.addData(url);
      code.make();
      const image = await sharp(Buffer.from(code.createSvgTag(6, 32)))
        .jpeg()
        .toBuffer();
      expect(await inspectMedia(image)).toEqual({ id: "sample-payment" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("asks for clarification when a photo cannot be classified", async () => {
    const image = await sharp({
      create: { width: 240, height: 240, channels: 3, background: "white" },
    })
      .png()
      .toBuffer();
    expect(await inspectMedia(image)).toBe("unclear");
  });
  it("reads a receipt photograph using bundled offline OCR", async () => {
    const image = await sharp(
      Buffer.from(
        '<svg width="900" height="240"><rect width="100%" height="100%" fill="white"/><text x="40" y="90" font-size="54">Payment receipt</text><text x="40" y="180" font-size="54">RDH-1234567890</text></svg>',
      ),
    )
      .png()
      .toBuffer();
    expect(await inspectMedia(image)).toEqual({ reference: "RDH-1234567890" });
  });
});
