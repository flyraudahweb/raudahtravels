import { readFileSync } from "node:fs";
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

/**
 * jsPDF's built-in Helvetica font uses WinAnsiEncoding; any character outside WinAnsi
 * (such as `₦`, Hausa/Yoruba hooked letters `ƙ/ɗ/ɓ/ọ/ẹ/ṣ`, `★`, `✓`, or emojis)
 * forces UTF-16BE mojibake across the entire line. Normalize safely to WinAnsi/ASCII.
 */
export function sanitizePdfText(raw: string): string {
  const WINANSI_EXTRA = new Set([
    0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026,
    0x20ac, 0x2122,
  ]);
  const replaced = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/₦/g, "NGN ")
    .replace(/[ƙ]/g, "k")
    .replace(/[Ƙ]/g, "K")
    .replace(/[ɗ]/g, "d")
    .replace(/[Ɗ]/g, "D")
    .replace(/[ɓ]/g, "b")
    .replace(/[Ɓ]/g, "B")
    .replace(/[ƴ]/g, "y")
    .replace(/[Ƴ]/g, "Y")
    .replace(/[★☆⭐]/g, "-Star")
    .replace(/[✓✔✅]/g, "[OK]")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");

  let out = "";
  for (const ch of replaced) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WINANSI_EXTRA.has(code)) {
      out += ch;
    }
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

export async function renderReceipt(row: {
  name: string | null;
  booking: string | null;
  packageName: string;
  amount: string;
  reference: string;
  date: Date | null;
  travelWindow?: string | null;
  roomType?: string | null;
  packageIncludes?: string | null;
  paymentMethod?: string | null;
}) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "a5" });
  doc.setProperties({ title: "FlyRaudah payment receipt" });
  const width = doc.internal.pageSize.getWidth();
  const navy = "#24276D", ink = "#141A39", muted = "#53627A";
  doc.setFillColor(navy).rect(0, 0, width, 102, "F");
  doc.setFillColor("#FF541C").rect(26, 96, 65, 6, "F");
  let logo: Buffer | undefined;
  for (const dir of ["artifacts/raudah-travels/dist/public", "../raudah-travels/public", "artifacts/raudah-travels/public"]) {
    try { logo = readFileSync(dir + "/logo.png"); break; } catch { /* API-only build */ }
  }
  if (logo) {
    const image = doc.getImageProperties(logo);
    const scale = Math.min(74 / image.width, 28 / image.height);
    const w = image.width * scale, h = image.height * scale;
    doc.setFillColor("#FFFFFF").roundedRect(26, 13, 88, 38, 7, 7, "F");
    doc.addImage(logo, "PNG", 70 - w / 2, 32 - h / 2, w, h);
  } else {
    doc.setTextColor("#FFFFFF").setFont("helvetica", "bold").setFontSize(14).text("RAUDAH", 26, 38);
  }
  doc.setTextColor("#FFFFFF").setFont("helvetica", "bold").setFontSize(11)
    .text("Raudah Travel & Tours", width - 26, 30, { align: "right" });
  doc.setFont("helvetica", "normal").setFontSize(9).text("www.flyraudah.com.ng", width - 26, 44, { align: "right" });
  doc.setFont("helvetica", "bold").setFontSize(22).text("Payment receipt", 26, 80);
  doc.setFillColor("#F1F4FF").roundedRect(25, 114, width - 50, 68, 10, 10, "F");
  doc.setFontSize(8.5).setTextColor(muted).text("AMOUNT RECEIVED", 40, 135);
  doc.setFillColor("#D3F6E8").roundedRect(width - 123, 123, 82, 19, 10, 10, "F");
  doc.setTextColor("#066448").text("VERIFIED", width - 82, 136, { align: "center" });
  doc.setFontSize(21).setTextColor(navy).text("NGN " + Number(row.amount).toLocaleString("en-NG", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }), 40, 167);

  const detailRows: Array<[string, string]> = [
    ["Pilgrim", row.name || "Pilgrim"],
    ["Package", row.packageName],
    ...(row.travelWindow ? [["Travel dates", row.travelWindow] as [string, string]] : []),
    ...(row.roomType ? [["Room type", row.roomType] as [string, string]] : []),
    ...(row.packageIncludes ? [["Package includes", row.packageIncludes] as [string, string]] : []),
    ["Booking reference", row.booking || "See booking details"],
    ["Payment method", row.paymentMethod || "Paystack"],
    ["Transaction reference", row.reference],
    ["Verification date", row.date ? row.date.toLocaleString("en-GB", { timeZone: "Africa/Lagos" }) + " WAT" : "Date unavailable"],
  ];

  let y = 204;
  const compact = detailRows.length >= 8;
  const rowGap = compact ? 17 : 23;
  const lineHeight = compact ? 10.5 : 11.5;
  const fontSize = compact ? 9 : 9.5;
  for (const [label, value] of detailRows) {
    doc.setFont("helvetica", "bold").setFontSize(fontSize);
    const cleanValue = sanitizePdfText(value) || "-";
    const lines: string[] = doc.splitTextToSize(cleanValue, 246);
    if (y + lines.length * lineHeight > 516) { doc.addPage(); y = 44; }
    doc.setTextColor(muted).setFont("helvetica", "normal").text(label, 27, y);
    doc.setTextColor(ink).setFont("helvetica", "bold").text(lines, width - 27, y, { align: "right" });
    y += lineHeight * lines.length;
    doc.setDrawColor("#DBE2F1").line(27, y + 3.5, width - 27, y + 3.5);
    y += rowGap;
  }
  doc.setFillColor(navy).rect(0, 527, width, 70, "F");
  doc.setTextColor("#FFFFFF").setFontSize(11).text("Track your journey on WhatsApp", 27, 553);
  doc.setFont("helvetica", "normal").setFontSize(10).text("Send /track in your booking chat for visa and ticket updates.", 27, 573);
  return Buffer.from(doc.output("arraybuffer"));
}
