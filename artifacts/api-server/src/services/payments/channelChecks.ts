import { and, eq, or, desc } from "drizzle-orm";
import {
  bookingsTable as b,
  paymentsTable as p,
  profilesTable as profiles,
  aiRegistrationSessionsTable as sessions,
  aiRegistrationSubmissionsTable as subs,
  aiChannelLinksTable,
} from "@workspace/db";
import { registrationDb as db } from "../registration/database";
import type { ResolvedChannelActor } from "../registration/ChannelIdentityService";
import type { NormalizedInboundMessage } from "../channels/ChannelAdapter";
import type { Slip } from "./slipReader";
import { botText } from "../channels/messageStyle";

export async function checkPayment(
  input: Slip,
  actor: ResolvedChannelActor,
  msg: NormalizedInboundMessage,
) {
  const help =
    "Send a clear receipt photo, your RDH booking reference, or /verify followed by the Paystack reference. For staff help, send /payment_help.";
  const uncertain = [
    botText(msg.channel, "Payment not yet confirmed"),
    botText(msg.channel, "If you’ve paid, please don’t pay again."),
    "Send /payment_help for a staff review.",
  ].join("\n");
  if ("help" in input) return help;
  const lookup =
    "id" in input
      ? eq(p.id, input.id)
      : or(eq(b.reference, input.reference), eq(p.reference, input.reference));
  const rawMatches = await db
    .select({ booking: b, payment: p })
    .from(b)
    .innerJoin(p, eq(p.bookingId, b.id))
    .where(
      and(
        lookup,
        eq(p.method, "paystack"),
        eq(p.isArchived, false),
        eq(b.isArchived, false),
      ),
    )
    .orderBy(desc(p.createdAt))
    .limit(20);
  const missing =
    "I couldn’t match that to a payment in this chat. Check the reference or use the account that made the booking. If you’ve paid, don’t pay again. Send /payment_help for help.";
  const first = rawMatches[0];
  if (!first) return missing;
  const booking = first.booking;
  if (rawMatches.some((m) => m.booking.id !== booking.id)) return missing;

  let allowed =
    actor.isLinked &&
    !!actor.profileId &&
    (actor.actorRole === "staff"
      ? actor.permissions?.includes("payments")
      : actor.actorRole === "agent"
        ? !!actor.agentId && actor.agentId === booking.agentId
        : actor.profileId === booking.userId);
  if (!allowed && booking.aiSessionId && (!actor.isLinked || actor.actorRole === "user")) {
    const [row] = await db
      .select({ snapshot: subs.snapshot })
      .from(sessions)
      .innerJoin(subs, eq(subs.sessionId, sessions.id))
      .where(
        and(
          eq(sessions.id, booking.aiSessionId),
          eq(sessions.channel, msg.channel),
          eq(sessions.channelUserId, msg.channelUserId),
          eq(subs.bookingId, booking.id),
          eq(subs.status, "approved"),
        ),
      )
      .limit(1);
    const snapshot = row?.snapshot as
      | { actorRole?: string; actorProfileId?: string }
      | undefined;
    const isSelfServiceSession =
      !!snapshot &&
      !snapshot.actorProfileId &&
      (!snapshot.actorRole || snapshot.actorRole === "user");
    if (isSelfServiceSession) {
      if (!actor.isLinked) {
        allowed = !(await db.query.aiChannelLinksTable.findFirst({
          where: and(
            eq(aiChannelLinksTable.channel, msg.channel),
            eq(aiChannelLinksTable.channelUserId, msg.channelUserId),
          ),
        }));
      } else if (actor.actorRole === "user" && booking.userId) {
        // Newly-linked pilgrim verifying their own prior unlinked `walkin-` chat booking
        const bookingOwner = await db.query.profilesTable.findFirst({
          where: eq(profiles.id, booking.userId),
          columns: { clerkUserId: true, role: true, accountStatus: true },
        });
        allowed =
          bookingOwner?.accountStatus === "active" &&
          bookingOwner.role === "user" &&
          Boolean(bookingOwner.clerkUserId?.startsWith("walkin-"));
      }
    }
  }
  if (!allowed) return missing;

  // Prefer verified payments; otherwise ignore retired expired checkouts so retrying
  // an expired link never permanently triggers "several payments for this booking".
  let matches = rawMatches;
  if (matches.length > 1) {
    const verifiedMatches = matches.filter((m) => m.payment.status === "verified");
    if (verifiedMatches.length > 0) {
      matches = verifiedMatches;
    } else {
      const unretiredMatches = matches.filter((m) => m.payment.checkoutRetiredAt === null);
      if (unretiredMatches.length > 0) {
        matches = unretiredMatches;
      }
    }
  }
  if (matches.length > 1)
    return "There are several payments for this booking. Send the transaction reference from your Paystack receipt or /payment_help for help.";
  let payment = matches[0].payment;
  if (payment.status === "refunded")
    return "This payment is marked as refunded. Send /payment_help for assistance.";
  let current = booking;
  if (payment.status !== "verified") {
    try {
      const { verifyChannelPayment } = await import("../../routes/payments");
      const result = await verifyChannelPayment(payment.id, payment.reference);
      if (!result?.booking) return uncertain;
      payment = result.payment;
      current = result.booking;
    } catch {
      return uncertain;
    }
  }
  if (
    payment.status !== "verified" ||
    current.status === "cancelled" ||
    payment.isArchived ||
    current.isArchived ||
    Number(current.amountPaid) > Number(current.totalPrice)
  )
    return uncertain;
  return [
    botText(msg.channel, "Payment verified"),
    "Booking " + (current.reference || "on file"),
    "Payment received: ₦" +
      Number(payment.amount).toLocaleString("en-NG", {
        maximumFractionDigits: 2,
      }),
    Number(current.amountPaid) < Number(current.totalPrice)
      ? "A balance remains on this booking."
      : "Send /track for registration updates.",
  ].join("\n");
}
