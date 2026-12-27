import { otaAppOrigin } from "../ota/appOrigin";
import { createHmac, timingSafeEqual } from "node:crypto";

function sign(id: string, expires: string) {
  const key = process.env.SETTINGS_ENCRYPTION_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error("Receipt signing unavailable");
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(`whatsapp-receipt-v1:${id}:${expires}`).digest("hex");
}

export function receiptMediaUrl(id: string) {
  const url = new URL("/api/payments/receipts/FlyRaudah.pdf", process.env.APP_URL || "https://flyraudah.com.ng");
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") throw new Error("HTTPS required for receipts");
  const expires = String(Date.now() + 30 * 60_000);
  url.search = new URLSearchParams({ id, expires, sig: sign(id, expires) }).toString();
  return url.href;
}

export function authorizedReceipt(query: Record<string, unknown>) {
  const { id, expires, sig } = query;
  if (typeof id !== "string" || !id || typeof expires !== "string" || !/^\d{13}$/.test(expires)
    || Number(expires) <= Date.now() || typeof sig !== "string" || !/^[a-f0-9]{64}$/.test(sig)) return null;
  return timingSafeEqual(Buffer.from(sig), Buffer.from(sign(id, expires))) ? id : null;
}

// Separate signature domain. A printed code can only check payment status.
// It never grants access to the short-lived private WhatsApp document.
function verificationProof(id: string) {
  const key = process.env.SETTINGS_ENCRYPTION_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(key)) return null;
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update("booking-slip-check-v1:" + id).digest("base64url");
}

export function receiptVerificationUrl(id: string) {
  const proof = verificationProof(id);
  if (!proof) return null;
  const url = new URL("/api/payments/receipts/check", otaAppOrigin() || "https://flyraudah.com.ng");
  url.search = new URLSearchParams({ id, proof }).toString();
  return url.href;
}

export function authorizedSlipCheck({ id, proof }: Record<string, unknown>) {
  if (typeof id !== "string" || !id || id.length > 128 ||
    typeof proof !== "string" || !/^[\w-]{43}$/.test(proof)) return null;
  const expected = verificationProof(id);
  return expected && timingSafeEqual(Buffer.from(expected), Buffer.from(proof)) ? id : null;
}

export { renderReceipt, sanitizePdfText } from "./bookingSlip";
