import qrcode from "qrcode-generator";
import { readFileSync } from "node:fs";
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

export type Receipt = {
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
  packageType?: string | null;
  maskedPassport?: string | null;
  durationDays?: number | null;
  departure?: string | null;
  returnDate?: string | null;
  airline?: string | null;
  route?: string | null;
  upgrades?: string | null;
  total?: string;
  paid?: string;
  verificationUrl?: string | null;
  contact?: { phone?: string; address?: string };
};

export const receiptMoney = (amount: string | number) =>
  "NGN " + Number(amount).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function receiptTime(date: Date | null) {
  return date ? date.toLocaleString("en-GB", {
    timeZone: "Africa/Lagos", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }) + " WAT" : "Date unavailable";
}

export async function renderReceipt(row: Receipt) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "a4", precision: 3 });
  doc.setProperties({ title: "FlyRaudah booking slip & payment receipt" });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  const margin = 34, right = W - margin, inner = right - margin;
  const navy = "#1C1F66", indigo = "#2D3199", orange = "#FF3B00";
  const ink = "#17224A", muted = "#53627A", line = "#DBE1F1", white = "#FFFFFF";
  const clean = (value?: string | null) => sanitizePdfText(value || "");
  const place = (text: string, x: number, y: number, size: number, color: string, bold = false, align: "right" | "left" = "left") => {
    doc.setFont("helvetica", bold ? "bold" : "normal").setFontSize(size).setTextColor(color)
      .text(text, x, y, { align });
  };
  const wrap = (text: string, width: number, size: number, bold = false): string[] => {
    doc.setFont("helvetica", bold ? "bold" : "normal").setFontSize(size);
    // Keep the currency and figure together, including prices inside package notes.
    const lines: string[] = doc.splitTextToSize(text.replace(/\bNGN (?=\d)/g, "NGN\u00a0"), width - 3);
    return lines.map(line => line.replaceAll("\u00a0", " "));
  };
  const box = (x: number, y: number, w: number, h: number, color: string, radius = 0) => {
    doc.setFillColor(color);
    if (radius) doc.roundedRect(x, y, w, h, radius, radius, "F");
    else doc.rect(x, y, w, h, "F");
  };
  const ref = clean(row.booking) || "See payment details";
  const phone = clean(row.contact?.phone) || "08034803504, 08036264607";
  const email = "contact@flyraudah.com.ng";
  const address = clean(row.contact?.address) || "Raudah Building, Nitel Training Center, Zungeru Road, Kano";
  let logo: Buffer | undefined;
  for (const dir of ["artifacts/raudah-travels/dist/public", "../raudah-travels/public", "artifacts/raudah-travels/public"]) {
    try { logo = readFileSync(dir + "/logo.png"); break; } catch { /* API-only build */ }
  }
  if (logo) {
    const image = doc.getImageProperties(logo);
    const scale = Math.min(116 / image.width, 59 / image.height);
    const w = image.width * scale, h = image.height * scale;
    doc.addImage(logo, "PNG", margin, 49 - h / 2, w, h, undefined, "FAST");
  } else place("RAUDAH", margin, 61, 24, navy, true);
  place("RAUDAH TRAVELS & TOURS LTD", right, 32, 13, navy, true, "right");
  let top = 48;
  for (const contact of [address, email]) {
    for (const chunk of wrap(contact, 342, 9)) {
      place(chunk, right, top, 9, muted, false, "right");
      top += 12;
    }
  }
  top = Math.max(92, top + 10);
  const refLines = wrap(ref, 218, 15, true);
  const band = 106 + (refLines.length - 1) * 17;
  const split = margin + 280;
  const kind = clean(row.packageType?.replace(/_/g, " ")).toUpperCase();
  // A detachable ticket motif groups the two details used at check-in.
  box(margin, top, inner, band, navy, 10);
  box(split, top, right - split, band, indigo, 10);
  box(split, top, 14, band, indigo);
  for (let yy = top + 13; yy < top + band - 10; yy += 6) box(split, yy, 0.8, 3, "#969CE2");
  for (const yy of [top, top + band]) doc.setFillColor(white).circle(split, yy, 6, "F");
  place(kind ? kind + " PACKAGE" : "PACKAGE PAYMENT", margin + 18, top + 22, 9, "#FFB38B", true);
  place("Booking slip", margin + 17, top + 51, 26, white, true);
  box(margin + 18, top + 64, 21, 2, "#F46421");
  place("Payment receipt", margin + 18, top + 85, 11, "#E0E4FF");
  place("BOOKING REFERENCE", split + 17, top + 23, 8.5, "#E0E4FF", true);
  refLines.forEach((v, i) => place(v, split + 17, top + 47 + i * 17, 15, white, true));
  const cy = top + band - 27;
  doc.setFillColor(white).circle(split + 24, cy, 7, "F");
  doc.setDrawColor(indigo).setLineWidth(1.4).line(split + 20.5, cy, split + 23, cy + 2.5)
    .line(split + 23, cy + 2.5, split + 27.5, cy - 2.5);
  place("Payment verified", split + 37, cy + 3.5, 10, white, true);

  const section = (x: number, y: number, title: string) => {
    box(x, y + 1, 3, 11, orange, 1);
    place(title, x + 10, y + 11, 11, navy, true);
    return y + 21;
  };
  const continued = () => {
    doc.addPage();
    box(0, 0, W, 5, indigo);
    place("RAUDAH   /   BOOKING SLIP", margin, 34, 11, navy, true);
    place(refLines[0], right, 34, 10, muted, true, "right");
    return 55;
  };
  type Field = [string, string | null | undefined];
  const left: Field[] = [["Pilgrim name", row.name || "Pilgrim"], ["Passport no.", row.maskedPassport],
  ];
  const payment: Field[] = [
    ["Method", row.paymentMethod || "Paystack"], ["Transaction ref.", row.reference],
    ["Verified on", receiptTime(row.date)],

    ["Booking total", row.total && receiptMoney(row.total)],
    ["Balance due", row.total && row.paid && receiptMoney(Math.max(0, Number(row.total) - Number(row.paid)))],
  ];
  const pkg: Field[] = [
    ["Package", row.packageName], ["Duration", row.durationDays ? row.durationDays + (row.durationDays === 1 ? " day" : " days") : null],
    ["Departure", row.departure], ["Return", row.returnDate],
    ["Travel dates", row.departure || row.returnDate ? null : row.travelWindow],
    ["Airline", row.airline], ["Route", row.route], ["Room type", row.roomType],
    ["Package includes", row.packageIncludes], ["Upgrades", row.upgrades],
  ];

  const gap = 23, col = (inner - gap) / 2, x2 = right - col;
  const start = top + band + 23;
  const bottom = H - 57;
  // Each column flows independently, even for long references and package inclusions.
  function fields(x: number, y: number, rows: Field[], title: string) {
    if (y + (rows === payment ? 100 : 50) > bottom) y = continued();
    y = section(x, y, title);
    if (rows === payment) {
      box(x, y + 1, col, 48, "#EEF1FF", 6);
      place("AMOUNT RECEIVED", x + 11, y + 17, 8.5, muted, true);
      place(receiptMoney(row.amount), x + 11, y + 37, 16, indigo, true);
      y += 54;
    }
    for (const [label, value] of rows) {
      const text = clean(value);
      if (!text) continue;
      const lines = wrap(text, col - 87, 9.6, true);
      while (lines.length) {
        if (y + 25 > bottom) y = section(x, continued(), title + "  /  CONTINUED");
        const part = lines.splice(0, Math.max(1, Math.floor((bottom - y - 13) / 12)));
        place(label, x, y + 15, 9, muted);
        part.forEach((v, i) => place(v, x + 87, y + 15 + i * 12, 9.6, ink, true));
        y += 13 + part.length * 12;
        box(x, y - 1, col, 0.55, line);
      }
    }
    return y;
  }
  const personalEnd = fields(margin, start, left, "PILGRIM INFORMATION");
  const payEnd = fields(margin, personalEnd + 17, payment, "PAYMENT DETAILS");
  const leftPages = doc.getNumberOfPages();
  doc.setPage(1);
  const packageEnd = fields(x2, start, pkg, "PACKAGE DETAILS");
  // If either column continued, finish on the last occupied page.
  const pages = doc.getNumberOfPages();
  doc.setPage(pages);
  let y = (pages > leftPages ? packageEnd : leftPages > 1 ? payEnd : Math.max(payEnd, packageEnd)) + 13;
  const notes = [
    "Keep this slip and quote your booking reference when contacting Raudah.",
    "Check your name against your passport and report any differences promptly.",
    "Check the passport and visa requirements for your destination before you travel.",
    "This receipt confirms a payment. Your visa and flight ticket are issued separately.",
    "Travel dates may change with visa approvals and airline schedules. Package terms apply to changes and refunds.",
  ];
  const noteLines = notes.map(note => wrap(note, inner - 16, 9.3));
  const notesHeight = 24 + noteLines.reduce((sum, lines) => sum + lines.length * 12 + 6, 0);
  if (y + 108 + notesHeight > bottom) y = continued();
  box(margin, y, inner, 90, line, 9);
  box(margin + 0.8, y + 0.8, inner - 1.6, 88.4, "#F6F8FE", 8);
  const url = row.verificationUrl || "https://flyraudah.com.ng/dashboard/payments";
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const side = qr.getModuleCount(), unit = Math.min(1.5, 86 / (side + 8));
  const inset = (90 - unit * side) / 2;
  box(margin + 5, y + 2, 86, 86, white, 3);
  // Fill the QR in one path so screen renderers do not leave seams between rows.
  doc.setFillColor("#090F28");
  for (let i = 0; i < side; i++) {
    for (let j = 0; j < side;) {
      if (!qr.isDark(i, j)) { j++; continue; }
      const from = j++;
      while (j < side && qr.isDark(i, j)) j++;
      doc.rect(margin + 3 + inset + from * unit, y + inset + i * unit, (j - from) * unit, unit, null);
    }
  }
  doc.fill();
  place(row.verificationUrl ? "Verify this slip" : "View your payments", margin + 106, y + 24, 13, navy, true);
  place(row.verificationUrl ? "Scan the QR code or tap here to check this payment on FlyRaudah."
    : "Scan the QR code or tap here to sign in to your FlyRaudah dashboard.", margin + 106, y + 41, 9.8, ink);
  place("For visa and ticket updates, open My Bookings or send /track", margin + 106, y + 60, 9.3, muted);
  place("in your WhatsApp booking chat.", margin + 106, y + 73, 9.3, muted);
  doc.link(margin, y, inner, 90, { url });
  y = section(margin, y + 108, "IMPORTANT NOTES") + 8;
  for (const lines of noteLines) {
    doc.setFillColor(orange).circle(margin + 3, y - 3, 1.7, "F");
    for (const text of lines) { place(text, margin + 14, y, 9.3, ink); y += 12; }
    y += 6;
  }
  for (let page = 1; page <= doc.getNumberOfPages(); page++) {
    doc.setPage(page);
    box(0, H - 45, W, 45, navy);
    box(0, H - 47, W, 3, orange);
    place(phone, margin, H - 26, 9.5, white, true);
    place(email + "    /    www.flyraudah.com.ng", margin, H - 12, 9, white);
    doc.link(margin, H - 22, 112, 13, { url: "mailto:" + email });
    doc.link(margin + 125, H - 22, 106, 13, { url: "https://flyraudah.com.ng" });
    place("Page " + page + " of " + doc.getNumberOfPages(), right, H - 19, 9, white, true, "right");
  }
  return Buffer.from(doc.output("arraybuffer"));
}
