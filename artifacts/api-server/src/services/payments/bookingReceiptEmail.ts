import {
  db,
  bookingsTable,
  packagesTable,
  profilesTable,
  paymentsTable,
} from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { logger } from "../../lib/logger";
import { sendPaymentReceipt } from "../../utils/email";
import { bookingSlipPdf } from "./bookingSlipData";
import { resolveBookingPackageSummary } from "./packageSummary";
import { resolveNotificationEmail } from "./packageHolds";

export async function deliverBookingReceipt(
  paymentId: string,
  bookingId: string,
  _amount: number,
  _reference?: string,
  _method?: string,
  _date?: Date,
) {
  try {
    const loadPayment = () =>
      db.query.paymentsTable.findFirst({
        where: and(
          eq(paymentsTable.id, paymentId),
          eq(paymentsTable.bookingId, bookingId),
          eq(paymentsTable.status, "verified"),
          eq(paymentsTable.isArchived, false),
        ),
      });
    const payment = await loadPayment();
    if (!payment || payment.checkoutMode === "test") return;
    const booking = await db.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, bookingId),
    });
    if (
      !booking ||
      booking.isArchived ||
      booking.status === "cancelled" ||
      Number(booking.amountPaid) > Number(booking.totalPrice)
    )
      return;
    const [profile, pkg] = await Promise.all([
      booking.userId
        ? db.query.profilesTable.findFirst({
            where: eq(profilesTable.id, booking.userId),
          })
        : Promise.resolve(null),
      booking.packageId
        ? db.query.packagesTable.findFirst({
            where: eq(packagesTable.id, booking.packageId),
          })
        : Promise.resolve(null),
    ]);
    if (profile && profile.accountStatus !== "active") return;
    const email = resolveNotificationEmail(
      booking,
      profile?.role === "user" && profile.accountStatus === "active"
        ? profile
        : null,
    );
    if (!email) return;
    const summary = await resolveBookingPackageSummary(booking, db).catch(
      () => null,
    );
    // PDF failures must not suppress the email or change settlement.
    const slip = await bookingSlipPdf(paymentId, {
      channel: "email",
      bookingId,
    }).catch(() => {
      logger.warn(
        { paymentId },
        "Booking slip unavailable, sending the email summary",
      );
      return null;
    });
    // The slip can take time to render. Recheck settlement before sending even the text fallback.
    const [current, latest, owner] = await Promise.all([
      loadPayment(),
      db.query.bookingsTable.findFirst({
        where: eq(bookingsTable.id, bookingId),
      }),
      booking.userId
        ? db.query.profilesTable.findFirst({
            where: eq(profilesTable.id, booking.userId),
          })
        : null,
    ]);
    if (
      !latest ||
      latest.isArchived ||
      latest.status === "cancelled" ||
      latest.userId !== booking.userId ||
      latest.amountPaid !== booking.amountPaid ||
      latest.totalPrice !== booking.totalPrice ||
      latest.updatedAt.getTime() !== booking.updatedAt.getTime() ||
      (booking.userId && owner?.accountStatus !== "active") ||
      resolveNotificationEmail(
        latest,
        owner?.role === "user" ? owner : null,
      ) !== email
    )
      return;
    if (
      !current ||
      current.checkoutMode === "test" ||
      current.amount !== payment.amount ||
      current.reference !== payment.reference ||
      current.method !== payment.method
    )
      return;
    return await sendPaymentReceipt({
      paymentId,
      slip,
      pilgrimName: booking.fullName ?? profile?.fullName ?? "Pilgrim",
      email,
      bookingRef: booking.reference || bookingId.slice(0, 8).toUpperCase(),
      packageName: summary?.packageName ?? pkg?.name ?? undefined,
      travelWindow: summary?.travelWindow ?? null,
      roomType: summary?.roomType ?? null,
      packageIncludes: summary?.compactInclusions ?? null,
      amount: Number(current.amount),
      method: current.method,
      reference: current.reference ?? undefined,
      date: current.verifiedAt ?? current.createdAt,
    });
  } catch (err) {
    logger.warn({ bookingId }, "Receipt email failed (non-blocking)");
    return false;
  }
}
