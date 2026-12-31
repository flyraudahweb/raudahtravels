import { and, eq, ne, or, isNull, sql } from "drizzle-orm";
import { db, bookingsTable, paymentsTable, packagesTable, packageDatesTable, siteSettingsTable } from "@workspace/db";
import { maskedPassport } from "../registration/normalizers";
import { parseBookingSpecialRequestSnapshots } from "../specialRequests";
import { packageSalesModeAllowed } from "./packagePaystack";
import { buildSummaryFromRecords, formatShortTravelDate } from "./packageSummary";
import { receiptVerificationUrl } from "./receiptPdf";
import { renderReceipt, type Receipt } from "./bookingSlip";

// A media signature, dashboard sign-in or printed QR never overrides payment state.
function currentPayment(id: string) {
  return and(
    eq(paymentsTable.id, id),
    eq(paymentsTable.status, "verified"),
    eq(paymentsTable.isArchived, false),
    eq(bookingsTable.isArchived, false),
    ne(bookingsTable.status, "cancelled"),
    sql`${bookingsTable.amountPaid}::numeric <= ${bookingsTable.totalPrice}::numeric`,
    packageSalesModeAllowed("test")
      ? undefined
      : or(isNull(paymentsTable.checkoutMode), ne(paymentsTable.checkoutMode, "test")),
  );
}

export async function checkSlip(id: string) {
  const [row] = await db.select({
    booking: bookingsTable.reference,
    amount: paymentsTable.amount,
    date: paymentsTable.verifiedAt,
  }).from(paymentsTable)
    .innerJoin(bookingsTable, eq(bookingsTable.id, paymentsTable.bookingId))
    .where(currentPayment(id));
  return row;
}

type Access = { channel: "whatsapp" } | { channel: "email"; bookingId: string }
  | { channel: "dashboard"; ownerId: string };

export async function bookingSlipPdf(id: string, access: Access) {
  const scope = access.channel === "whatsapp" ? eq(paymentsTable.method, "paystack")
    : access.channel === "dashboard" ? eq(paymentsTable.userId, access.ownerId)
    : eq(paymentsTable.bookingId, access.bookingId);
  const [row] = await db.select({
    name: bookingsTable.fullName, passport: bookingsTable.passportNumber,
    booking: bookingsTable.reference, packageId: bookingsTable.packageId,
    roomPreference: bookingsTable.roomPreference, specialRequestAddons: bookingsTable.specialRequestAddons,
    total: bookingsTable.totalPrice, paid: bookingsTable.amountPaid,
    pkg: {
      name: packagesTable.name, type: packagesTable.type, category: packagesTable.category,
      departureDate: packagesTable.departureDate, returnDate: packagesTable.returnDate,
      durationDays: packagesTable.durationDays, inclusions: packagesTable.inclusions,
    },
    flight: {
      outbound: packageDatesTable.outbound, returnDate: packageDatesTable.returnDate,
      airline: packageDatesTable.airline, flightNumber: packageDatesTable.flightNumber, route: packageDatesTable.outboundRoute, back: packageDatesTable.returnRoute,
    },
    amount: paymentsTable.amount, method: paymentsTable.method, reference: paymentsTable.reference,
    gateway: paymentsTable.paystackReference, date: paymentsTable.verifiedAt,
  }).from(paymentsTable)
    .innerJoin(bookingsTable, eq(bookingsTable.id, paymentsTable.bookingId))
    .innerJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
    .leftJoin(packageDatesTable, and(eq(packageDatesTable.id, bookingsTable.packageDateId),
      or(eq(packageDatesTable.packageId, bookingsTable.packageId),
        and(isNull(packageDatesTable.packageId),eq(packagesTable.type,"umrah")))))
    .where(and(currentPayment(id), scope));
  if (!row) return null;
  const summary = buildSummaryFromRecords({
    packageId: row.packageId, pkg: row.pkg, packageDate: row.flight,
    roomPreference: row.roomPreference, specialRequestAddons: row.specialRequestAddons,
  });
  const setting = await db.query.siteSettingsTable.findFirst({
    where: eq(siteSettingsTable.key, "contact_info"), columns: { value: true },
  });
  const info = setting?.value as Record<string, unknown> | undefined;
  const contact: Receipt["contact"] = {};
  for (const key of ["address", "phone"] as const) {
    const text = info?.[key];
    if (typeof text === "string" && text.trim().length <= (key === "address" ? 200 : 78)) contact[key] = text.trim();
  }
  const methods = { paystack: "Paystack", wallet: "Agent wallet", bank_transfer: "Bank transfer", cash: "Cash", ussd: "USSD" };
  return renderReceipt({
    name: row.name, booking: row.booking, maskedPassport: row.passport ? maskedPassport(row.passport) : null,
    packageName: row.pkg.name, packageType: row.pkg.type, amount: row.amount, total: row.total, paid: row.paid,
    paymentMethod: methods[row.method], reference: row.gateway || row.reference || id, date: row.date,
    departure: formatShortTravelDate(summary.departureDate), returnDate: formatShortTravelDate(summary.returnDate),
    durationDays: summary.durationDays, roomType: summary.roomType,
    route: [row.flight?.route, row.flight?.back].filter(Boolean).join(" / "),
    airline: [row.flight?.airline, row.flight?.flightNumber].filter(Boolean).join(" ") || (summary.flightDetailsPending ? "Flight details pending" : null),
    packageIncludes: row.pkg.inclusions.filter(Boolean).join(" • "),
    upgrades: parseBookingSpecialRequestSnapshots(row.specialRequestAddons).map(a => a.name).join(" • "),
    verificationUrl: receiptVerificationUrl(id), contact,
  });
}
