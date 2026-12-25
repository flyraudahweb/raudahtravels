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

export async function renderReceipt(row: {
  name: string | null; booking: string | null; packageName: string; amount: string;
  reference: string; date: Date | null;
}) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "a5" });
  doc.setProperties({ title: "FlyRaudah payment receipt" });
  const width = doc.internal.pageSize.getWidth();
  const navy = "#24276D", ink = "#141A39", muted = "#53627A";
  doc.setFillColor(navy).rect(0, 0, width, 120, "F");
  doc.setFillColor("#FF541C").rect(26, 114, 65, 6, "F");
  let logo: Buffer | undefined;
  for (const dir of ["artifacts/raudah-travels/dist/public", "../raudah-travels/public", "artifacts/raudah-travels/public"]) {
    try { logo = readFileSync(dir + "/logo.png"); break; } catch { /* API-only build */ }
  }
  if (logo) {
    const image = doc.getImageProperties(logo);
    const scale = Math.min(74 / image.width, 32 / image.height);
    const w = image.width * scale, h = image.height * scale;
    doc.setFillColor("#FFFFFF").roundedRect(26,17,88,42,7,7,"F");
    doc.addImage(logo,"PNG",70-w/2,38-h/2,w,h);
  } else {
    doc.setTextColor("#FFFFFF").setFont("helvetica","bold").setFontSize(14).text("RAUDAH",26,43);
  }
  doc.setTextColor("#FFFFFF").setFont("helvetica","bold").setFontSize(11)
    .text("Raudah Travel & Tours",width-26,36,{ align:"right" });
  doc.setFont("helvetica","normal").setFontSize(9).text("www.flyraudah.com.ng",width-26,51,{ align:"right" });
  doc.setFont("helvetica","bold").setFontSize(25).text("Payment receipt",26,94);
  doc.setFillColor("#F1F4FF").roundedRect(25,140,width-50,86,10,10,"F");
  doc.setFontSize(9).setTextColor(muted).text("AMOUNT RECEIVED",40,166);
  doc.setFillColor("#D3F6E8").roundedRect(width-123,151,82,21,10,10,"F");
  doc.setTextColor("#066448").text("VERIFIED",width-82,165,{align:"center"});
  doc.setFontSize(24).setTextColor(navy).text("NGN " + Number(row.amount).toLocaleString("en-NG", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  }),40,202);
  let y = 254;
  for (const [label, value] of [
    ["Pilgrim", row.name || "Pilgrim"], ["Package", row.packageName],
    ["Booking reference", row.booking || "See booking details"], ["Payment method", "Paystack"],
    ["Transaction reference", row.reference],
    ["Verification date", row.date ? row.date.toLocaleString("en-GB", {timeZone:"Africa/Lagos"}) + " WAT" : "Date unavailable"],
  ]) {
    doc.setFont("helvetica","bold").setFontSize(10);
    const lines: string[] = doc.splitTextToSize(value.replace(/[\r\n\t]/g," "), 227);
    if (y + lines.length * 12 > 510) { doc.addPage(); y = 44; }
    doc.setTextColor(muted).setFont("helvetica","normal").text(label,27,y);
    doc.setTextColor(ink).setFont("helvetica","bold").text(lines,width-27,y,{align:"right"});
    y += 12 * lines.length;
    doc.setDrawColor("#DBE2F1").line(27,y+6,width-27,y+6);
    y += 29;
  }
  doc.setFillColor(navy).rect(0,527,width,70,"F");
  doc.setTextColor("#FFFFFF").setFontSize(11).text("Track your journey on WhatsApp",27,553);
  doc.setFont("helvetica","normal").setFontSize(10).text("Send /track in your booking chat for visa and ticket updates.",27,573);
  return Buffer.from(doc.output("arraybuffer"));
}
