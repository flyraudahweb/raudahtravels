import { describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", () => ({
  db: {},
  bookingsTable: {},
  packagesTable: {},
  packageDatesTable: {},
  profilesTable: {},
  aiChannelLinksTable: {},
  aiRegistrationAuditTable: {},
  aiRegistrationSessionsTable: {},
  userActivityTable: {},
  siteSettingsTable: {},
}));
vi.mock("../src/services/registration/database", () => ({
  registrationDb: {},
  registrationTransaction: async (fn: any) => fn(),
}));

import {
  buildChatPackageInfoLines,
  buildSummaryFromRecords,
  computeDurationDays,
  formatCompactInclusions,
  formatRoomTypeLabel,
  formatShortTravelDate,
  formatTravelWindow,
} from "../src/services/payments/packageSummary";
import { renderReceipt, sanitizePdfText } from "../src/services/payments/receiptPdf";
import { buildReceiptEmail } from "../src/utils/email";
import {
  renderBroadcastMessage,
  toWhatsAppRecipientDigits,
} from "../src/services/channels/PackageBroadcastService";

describe("Package summary & compact receipts", () => {
  it("formats travel dates, duration days, room type, and compact inclusions cleanly", () => {
    expect(formatShortTravelDate("2027-02-10")).toBe("10 Feb 2027");
    expect(computeDurationDays("2027-02-10", "2027-02-24", 10)).toBe(14);
    expect(formatTravelWindow("2027-02-10", "2027-02-24", 14)).toBe(
      "10 Feb 2027 – 24 Feb 2027 (14 days)",
    );

    expect(formatRoomTypeLabel("Quad", "umrah")).toBe("4-Person Room (Standard)");
    expect(formatRoomTypeLabel("quadruple", "umrah")).toBe("4-Person Room (Standard)");
    expect(formatCompactInclusions("Return Flight" as any)).toBe("Return Flight");
    expect(formatCompactInclusions({ bad: true } as any)).toBeNull();
    expect(
      formatRoomTypeLabel("Double", "umrah", [
        { id: "two_person_room", name: "2-Person Room Upgrade", price: 350000 },
      ]),
    ).toBe("2-Person Room (Upgraded)");
    expect(formatRoomTypeLabel("Quad", "visa_only")).toBeNull();

    const compact = formatCompactInclusions(
      [
        "Return Flight",
        "Umrah Visa",
        "5-Star Makkah Hotel",
        "Madinah Hotel",
        "Airport Transfers",
        "Daily Breakfast",
      ],
      [{ id: "speed_train", name: "Haramain Speed Train", price: 150000 }],
    );
    expect(compact).toContain("Return Flight");
    expect(compact).toContain("(+");
    expect(compact!.length).toBeLessThanOrEqual(140);

    const summary = buildSummaryFromRecords({
      packageId: "pkg-1",
      pkg: {
        name: "Ramadan Luxury Umrah",
        category: "premium",
        type: "umrah",
        departureDate: "2027-03-01",
        returnDate: "2027-03-15",
        durationDays: 14,
        inclusions: ["Return Flight", "Umrah Visa", "Makkah Hotel", "Transfers"],
      },
      roomPreference: "Double",
      specialRequestAddons: [{ id: "two_person_room", name: "2-Person Room", price: 350000 }],
    });
    const chatLines = buildChatPackageInfoLines(summary, { includeInclusions: true });
    expect(chatLines).toEqual([
      "• Travel Dates: 1 Mar 2027 – 15 Mar 2027 (14 days)",
      "• Flight details pending",
      "• Room Type: 2-Person Room (Upgraded)",
      "• Package Includes: Return Flight • Umrah Visa • Makkah Hotel • Transfers (+1 more)",
    ]);
  });

  it("removes the pending notice once the booking has an assigned departure", () => {
    const summary = buildSummaryFromRecords({
      packageId: "example", pkg: { name: "Example", inclusions: ["Return Flights"] },
      packageDate: { outbound: "2090-01-19", returnDate: "2090-02-02" },
    });
    expect(buildChatPackageInfoLines(summary).join(" ")).not.toContain("pending");
  });

  it("renders a compact single-page A4 PDF receipt with key package summary", async () => {
    const pdf = await renderReceipt({
      name: "Amina Musa",
      booking: "RDH-TEST0001",
      packageName: "Economy Umrah 2027",
      amount: "1850000",
      reference: "PSK-REF-001",
      date: new Date("2027-01-15T10:30:00Z"),
      travelWindow: "10 Feb 2027 – 20 Feb 2027 (10 days)",
      roomType: "4-Person Room (Standard)",
      packageIncludes: "Return Flight • Umrah Visa • Hotel • Transfers (+2 more)",
    });

    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    // Verify the compact receipt fits on 1 page cleanly
    const pageMatches = text.match(/\/Type\s*\/Page\b/g) ?? [];
    expect(pageMatches.length).toBe(1);
    expect(text.includes("11:30:00 WAT")).toBe(true);
    expect(text.includes("NGN 1,850,000.00")).toBe(true);
    expect(text.includes("View your payments")).toBe(true);
    expect(text).toContain("Travel dates");
    expect(text).toContain("Room type");
    expect(text).toContain("Package includes");
  });

  it("keeps the A4 PDF receipt strictly on 1 page even with long wrapped fields", async () => {
    const pdf = await renderReceipt({
      name: "Alhaji Abdullahi Muhammad-Sani Danjuma-Kano",
      booking: "RDH-2027LONGREF9988",
      packageName: "Ramadan Last Ten Days Royal Five-Star Haram View Luxury Umrah Package 2027",
      amount: "14850000.50",
      reference: "PSK-FLYR-2027-02-19-LONG-TRANSACTION-REF-000123456",
      date: new Date("2027-02-19T16:45:00Z"),
      travelWindow: "10 Mar 2027 – 24 Mar 2027 (14 days)",
      roomType: "2-Person Room (Upgraded)",
      packageIncludes:
        "Return Economy Flight • Saudi Umrah E-Visa • 5-Star Makkah Clock Tower Hotel • Madinah Hotel (+3 more)",
      paymentMethod: "Paystack Online Payment",
    });

    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    const pageMatches = text.match(/\/Type\s*\/Page\b/g) ?? [];
    expect(pageMatches.length).toBe(1);
  });

  it("sanitizes non-WinAnsi characters (₦, Nigerian diacritics, stars, emoji) in A4 PDF receipts without mojibake", async () => {
    expect(sanitizePdfText("5★ Makkah Hotel 🕋 — ₦350,000 (Ọláwálé ƙano ✓)")).toBe(
      "5-Star Makkah Hotel — NGN 350,000 (Olawale kano [OK])",
    );
    const pdf = await renderReceipt({
      name: "Aṣaoluwa Ọláwálé ƙano",
      booking: "RDH-UNI-001",
      packageName: "5★ VIP Ramadan Umrah 🕋",
      amount: "2500000",
      reference: "PSK-UNI-001",
      date: new Date("2027-02-19T16:45:00Z"),
      travelWindow: "10 Mar 2027 – 24 Mar 2027 (14 days)",
      roomType: "2-Person Room (Upgraded)",
      packageIncludes: "5★ Hotel • Speed Train (₦200,000) • Visa ✓",
    });
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    const pageMatches = text.match(/\/Type\s*\/Page\b/g) ?? [];
    expect(pageMatches.length).toBe(1);
    expect(text).toContain("Asaoluwa Olawale kano");
    expect(text).toContain("5-Star VIP Ramadan Umrah");
    expect(text).toContain("NGN 200,000");
  });

  it("includes travel dates, room type, and package includes in HTML receipt emails", () => {
    const html = buildReceiptEmail({
      pilgrimName: "Amina Musa",
      email: "amina@example.com",
      bookingRef: "RDH-TEST0001",
      packageName: "Economy Umrah 2027",
      travelWindow: "10 Feb 2027 – 20 Feb 2027 (10 days)",
      roomType: "4-Person Room (Standard)",
      packageIncludes: "Return Flight • Umrah Visa • Hotel",
      amount: 1850000,
      method: "paystack",
      reference: "PSK-REF-001",
    });

    expect(html).toContain("Travel Dates");
    expect(html).toContain("10 Feb 2027 – 20 Feb 2027 (10 days)");
    expect(html).toContain("Room Type");
    expect(html).toContain("4-Person Room (Standard)");
    expect(html).toContain("Package Includes");
    expect(html).toContain("Return Flight • Umrah Visa • Hotel");

    const walletHtml = buildReceiptEmail({
      pilgrimName: "Amina Musa",
      email: "amina@example.com",
      amount: 500000,
      method: "wallet",
    });
    expect(walletHtml).toContain("Agent Wallet");

    const escapedHtml = buildReceiptEmail({
      pilgrimName: "Amina Musa",
      email: "amina@example.com",
      amount: 500000,
      method: "<script>alert(1)</script>",
    });
    expect(escapedHtml).not.toContain("<script>");
    expect(escapedHtml).toContain("&lt;script&gt;");
  });
});

describe("Bulk broadcast recipient normalization & placeholders", () => {
  it("normalizes Nigerian and international phone numbers to E.164 WhatsApp digits", () => {
    expect(toWhatsAppRecipientDigits("08031234567")).toBe("2348031234567");
    expect(toWhatsAppRecipientDigits("+234 803 123 4567")).toBe("2348031234567");
    expect(toWhatsAppRecipientDigits("+234 0803 123 4567")).toBe("2348031234567");
    expect(toWhatsAppRecipientDigits("002348031234567")).toBe("2348031234567");
    expect(toWhatsAppRecipientDigits("whatsapp:+2348031234567")).toBe("2348031234567");
    expect(toWhatsAppRecipientDigits("8031234567")).toBe("2348031234567");
    expect(toWhatsAppRecipientDigits("+447700900123")).toBe("447700900123");
    expect(toWhatsAppRecipientDigits("12345")).toBeNull();
    expect(toWhatsAppRecipientDigits("")).toBeNull();
  });

  it("renders broadcast placeholders safely per pilgrim", () => {
    const rendered = renderBroadcastMessage(
      "Salam {name}, your {package} ({reference}) departs {departure} and returns {return} ({days}, {room}).",
      {
        pilgrimName: "Usman Bello",
        packageName: "Economy Umrah",
        bookingReference: "RDH-ABC123",
        departureDate: "2027-02-10",
        returnDate: "2027-02-20",
        durationDays: 10,
        roomType: "4-Person Room (Standard)",
      },
    );
    expect(rendered).toBe(
      "Salam Usman Bello, your Economy Umrah (RDH-ABC123) departs 10 Feb 2027 and returns 20 Feb 2027 (10 days, 4-Person Room (Standard)).",
    );
  });
});
