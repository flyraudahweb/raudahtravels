import { and, eq } from "drizzle-orm";
import {
  aiChannelLinksTable as links,
  aiRegistrationSessionsTable as sessions,
  bookingsTable as bookings,
  paymentsTable as payments,
  agentsTable as agents,
  profilesTable as profiles,
} from "@workspace/db";
import type { DbExecutor } from "../payments/channelNotifications";
import type { AiChannel, OutboundReply } from "./ChannelAdapter";
import { hasStaffGrant } from "../../lib/bookingAccess";
import { packageBalanceKobo, packageSalesModeAllowed } from "../payments/packagePaystack";

export type Delivery = {
  bookingId: string;
  binding?: { id: string; profileId: string; role: string } | null;
} & (
  | {
      kind: "receipt";
      paymentId: string;
      role: "agent" | "staff" | "pilgrim";
      paid: string;
      amount: string;
      reconciliation?: boolean;
    }
  | { kind: "checkout"; reference: string; url: string; amount: number }
  | { kind: "journey" }
  | { kind: "expired" }
);

export async function lookupBinding(
  db: DbExecutor,
  channel: AiChannel,
  chat: string,
) {
  return (
    (await db.query.aiChannelLinksTable.findFirst({
      where: and(eq(links.channel, channel), eq(links.channelUserId, chat)),
      columns: { id: true, profileId: true, role: true },
    })) ?? null
  );
}

export async function authorizedDelivery(
  db: DbExecutor,
  channel: AiChannel,
  chat: string,
  sessionId: string | null,
  reply: OutboundReply,
) {
  const event = reply.delivery;
  if (!event || event.binding === undefined) return false;
  const isReconciliationReceipt =
    event.kind === "receipt" && event.reconciliation === true;
  if (
    isReconciliationReceipt &&
    (reply.paystackReceiptId || reply.packageNotice)
  )
    return false;
  const b = await db.query.bookingsTable.findFirst({
    where: eq(bookings.id, event.bookingId),
  });
  if (!b || (b.isArchived && !isReconciliationReceipt)) return false;
  const link = await lookupBinding(db, channel, chat);
  if (
    link?.id !== event.binding?.id ||
    link?.profileId !== event.binding?.profileId ||
    link?.role !== event.binding?.role
  )
    return false;
  const role = link?.role ?? "user";
  if (
    event.kind === "receipt" &&
    (event.role === "pilgrim" ? "user" : event.role) !== role
  )
    return false;
  if (event.kind === "journey" && role !== "user") return false;
  if (event.kind === "checkout" && (!sessionId || sessionId !== b.aiSessionId))
    return false;
  if (event.kind === "expired") {
    if (b.status !== "cancelled" || Number(b.amountPaid) !== 0) return false;
    const { resolveHoldRecipients } = await import("../payments/packageHolds");
    const owner = b.userId
      ? await db.query.profilesTable.findFirst({
          where: eq(profiles.id, b.userId),
        })
      : null;
    return (await resolveHoldRecipients(db, b, owner)).some(
      (recipient) =>
        recipient.channel === channel &&
        recipient.channelUserId === chat &&
        recipient.sessionId === sessionId &&
        recipient.binding === link?.profileId &&
        !!recipient.isOperator === (role === "staff" || role === "agent"),
    );
  }
  if (sessionId) {
    const session = await db.query.aiRegistrationSessionsTable.findFirst({
      where: and(
        eq(sessions.id, sessionId),
        eq(sessions.channel, channel),
        eq(sessions.channelUserId, chat),
      ),
      columns: { collectedData: true },
    });
    if (!session) return false;
    const data = session.collectedData as {
      actorRole?: string;
      actorProfileId?: string;
    } | null;
    if (
      (data?.actorRole && data.actorRole !== role) ||
      (data?.actorProfileId && data.actorProfileId !== link?.profileId)
    )
      return false;
  }
  if (!link) {
    if (!sessionId || sessionId !== b.aiSessionId) return false;
    if (b.userId) {
      const owner = await db.query.profilesTable.findFirst({
        where: eq(profiles.id, b.userId),
        columns: { accountStatus: true, role: true },
      });
      if (owner?.accountStatus !== "active" || owner.role !== "user")
        return false;
    }
  } else {
    const profile = await db.query.profilesTable.findFirst({
      where: eq(profiles.id, link.profileId),
    });
    if (!profile || profile.accountStatus !== "active") return false;
    if (role === "user") {
      if (profile.role !== "user") return false;
      if (profile.id !== b.userId) {
        // Allow a newly-linked pilgrim to receive delivery for their own prior
        // unlinked `walkin-` chat booking from this exact chat session.
        if (!sessionId || !b.aiSessionId || sessionId !== b.aiSessionId || !b.userId)
          return false;
        const bookingOwner = await db.query.profilesTable.findFirst({
          where: eq(profiles.id, b.userId),
          columns: { accountStatus: true, role: true, clerkUserId: true },
        });
        if (
          bookingOwner?.accountStatus !== "active" ||
          bookingOwner.role !== "user" ||
          !bookingOwner.clerkUserId?.startsWith("walkin-")
        )
          return false;
      }
    } else if (role === "staff") {
      if (
        profile.id !== b.registeredByStaffId ||
        !(await hasStaffGrant(profile, "register_pilgrim", "ai_registrations"))
      )
        return false;
    } else if (role === "agent") {
      if (
        profile.role !== "agent" ||
        !b.agentId ||
        !(await db.query.agentsTable.findFirst({
          where: and(
            eq(agents.id, b.agentId),
            eq(agents.userId, profile.id),
            eq(agents.status, "active"),
          ),
          columns: { id: true },
        }))
      )
        return false;
    } else return false;
  }
  if (event.kind === "journey") {
    const { journeyProgress } = await import("../registration/journeyProgress");
    const current = await journeyProgress(db, b.id, chat);
    return (
      !!current &&
      current.sessionId === sessionId &&
      current.ref === reply.journeyUpdate?.reference &&
      current.text.split("\n\n")[0].replace(/\n/g, " | ") ===
        reply.journeyUpdate?.summary
    );
  }

  if (b.status === "cancelled" && !isReconciliationReceipt) return false;
  if (event.kind === "receipt") {
    const payment = await db.query.paymentsTable.findFirst({
      where: and(
        eq(payments.id, event.paymentId),
        eq(payments.bookingId, b.id),
      ),
    });
    if (!payment || payment.status !== "verified") return false;
    if (payment.checkoutMode === "test" && !packageSalesModeAllowed("test"))
      return false;
    if (Number(payment.amount) !== Number(event.amount)) return false;
    if (isReconciliationReceipt) {
      const isActuallyReconciling =
        b.isArchived ||
        b.status === "cancelled" ||
        payment.isArchived ||
        Number(b.amountPaid) > Number(b.totalPrice);
      return (
        isActuallyReconciling &&
        !reply.paystackReceiptId &&
        !reply.packageNotice &&
        (payment.isArchived || Number(b.amountPaid) >= Number(event.paid))
      );
    }
    return (
      !payment.isArchived &&
      Number(b.amountPaid) >= Number(event.paid) &&
      Number(b.amountPaid) <= Number(b.totalPrice) &&
      (!reply.paystackReceiptId || reply.paystackReceiptId === payment.id)
    );
  }
  const p = await db.query.paymentsTable.findFirst({
    where: and(
      eq(payments.bookingId, b.id),
      eq(payments.reference, event.reference),
      eq(payments.method, "paystack"),
    ),
  });
  return (
    !!p &&
    !p.isArchived &&
    !p.checkoutRetiredAt &&
    p.status === "pending" &&
    p.checkoutUrl === event.url &&
    (!p.checkoutExpiresAt || p.checkoutExpiresAt.getTime() > Date.now()) &&
    (!b.capacityHoldExpiresAt ||
      b.capacityHoldExpiresAt.getTime() > Date.now()) &&
    Number(p.amount) === event.amount &&
    event.amount > 0 &&
    packageBalanceKobo(b) === Math.round(event.amount * 100)
  );
}
