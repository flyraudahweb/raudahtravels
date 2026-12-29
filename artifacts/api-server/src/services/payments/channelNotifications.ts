import { holdNotice, inventoryLine } from "./holdTiming";
import { workers } from "../workerActivity";
import { afterRegistrationCommit } from "../registration/database";
import { maskedPassport } from "../registration/normalizers";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  agentPackageDiscountsTable,
  agentWalletsTable,
  agentsTable,
  aiChannelLinksTable,
  aiRegistrationAuditTable,
  aiRegistrationSessionsTable,
  bookingsTable,
  db,
  notificationsTable,
  packagesTable,
} from "@workspace/db";
import type { AiChannel, OutboundReply } from "../channels/ChannelAdapter";
import { agentCommission } from "../commissions/rates";
import { getRegistrationConfig, resolveWhatsAppProvider } from "../registration/config";
import { parseBookingSpecialRequestSnapshots } from "../specialRequests";
import type { ChannelPaystackCheckout } from "./channelPaystack";
import { packageBalanceKobo, packageSalesModeAllowed } from "./packagePaystack";
import {
  buildChatPackageInfoLines,
  resolveBookingPackageSummary,
} from "./packageSummary";

export type DbExecutor = Pick<
  typeof db,
  "query" | "execute" | "select" | "insert" | "update" | "delete"
>;

export interface ChannelReceiptRecipient {
  channel: AiChannel;
  channelUserId: string;
  sessionId?: string | null;
  roleTag?: "agent" | "staff" | "pilgrim";
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []);
}

async function hasTable(tableName: string, executor: DbExecutor): Promise<boolean> {
  const res = await executor.execute(
    sql`SELECT to_regclass(${`public.${tableName}`}) IS NOT NULL AS ok`,
  );
  return Boolean(rowsOf<{ ok: boolean }>(res)[0]?.ok);
}

function formatNgn(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `₦${safe.toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
}

function formatAddonPriceLabel(addon: { name: string; price: number }): string {
  return addon.price > 0 ? `${addon.name} (+${formatNgn(addon.price)})` : `${addon.name} (Included)`;
}

function formatMethodLabel(method: string): string {
  switch (method) {
    case "paystack":
      return "Paystack";
    case "wallet":
    case "approved_wallet":
      return "Agent Wallet";
    case "bank_transfer":
      return "Bank Transfer";
    case "cash":
      return "Cash";
    case "ussd":
      return "USSD";
    default:
      return method;
  }
}

function formatExpiryTime(expiresAt: Date): string {
  try {
    return `${expiresAt.toLocaleString("en-NG", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Africa/Lagos",
    })} WAT`;
  } catch {
    return expiresAt.toISOString();
  }
}

export async function enqueueOutboundJob(
  channel: AiChannel,
  channelUserId: string,
  reply: OutboundReply,
  dedupeKey: string,
  sessionId: string | null | undefined,
  executor: DbExecutor,
): Promise<boolean> {
  if (!(await hasTable("ai_registration_jobs", executor))) return false;
  if(reply.delivery){
    const {lookupBinding}=await import("../channels/bookingDelivery");
    reply={...reply,delivery:{...reply.delivery,binding:await lookupBinding(executor,channel,channelUserId)}};
  }
  const inserted=await executor.execute(sql`
    INSERT INTO ai_registration_jobs(dedupe_key, direction, channel, channel_user_id, payload, session_id)
    VALUES (${dedupeKey}, 'outbound', ${channel}, ${channelUserId}, ${JSON.stringify(reply)}::jsonb, ${sessionId ?? null})
    ON CONFLICT (dedupe_key) DO NOTHING RETURNING id
  `);
  const queued = rowsOf(inserted).length === 1;
  if (queued) afterRegistrationCommit(workers.wakeChat);
  return queued;
}

export async function getLinkedChannelsForProfile(
  profileId: string,
  executor: DbExecutor = db,
): Promise<Array<{ channel: AiChannel; channelUserId: string }>> {
  if (!profileId) return [];
  if (!(await hasTable("ai_channel_links", executor))) return [];
  return executor
    .select({
      channel: aiChannelLinksTable.channel,
      channelUserId: aiChannelLinksTable.channelUserId,
    })
    .from(aiChannelLinksTable)
    .where(eq(aiChannelLinksTable.profileId, profileId));
}

async function resolvePackageName(
  packageId: string | null | undefined,
  providedName: string | null | undefined,
  executor: DbExecutor,
): Promise<string | null> {
  if (providedName) return providedName;
  if (!packageId) return null;
  const pkg = await executor.query.packagesTable.findFirst({
    where: eq(packagesTable.id, packageId),
    columns: { name: true },
  });
  return pkg?.name ?? null;
}

async function resolveStaffChatRecipients(
  booking: Pick<typeof bookingsTable.$inferSelect, "registeredByStaffId" | "aiSessionId">,
  executor: DbExecutor,
): Promise<Array<{ channel: AiChannel; channelUserId: string; sessionId: string | null }>> {
  const recipients = new Map<
    string,
    { channel: AiChannel; channelUserId: string; sessionId: string | null }
  >();

  const hasLinksTable = await hasTable("ai_channel_links", executor);

  if (booking.registeredByStaffId && hasLinksTable) {
    const links = await getLinkedChannelsForProfile(booking.registeredByStaffId, executor);
    for (const link of links) {
      recipients.set(`${link.channel}:${link.channelUserId}`, {
        channel: link.channel,
        channelUserId: link.channelUserId,
        sessionId: null,
      });
    }
  }

  if (booking.aiSessionId && (await hasTable("ai_registration_sessions", executor))) {
    const session = await executor.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, booking.aiSessionId),
      columns: {
        id: true,
        channel: true,
        channelUserId: true,
        collectedData: true,
      },
    });
    if (session) {
      const key = `${session.channel}:${session.channelUserId}`;
      const existing = recipients.get(key);
      const data =
        session.collectedData && typeof session.collectedData === "object"
          ? (session.collectedData as Record<string, unknown>)
          : {};
      const isStaffSession =
        data.actorRole === "staff" &&
        (!data.actorProfileId ||
          !booking.registeredByStaffId ||
          data.actorProfileId === booking.registeredByStaffId);
      if (existing) {
        existing.sessionId = session.id;
      } else if (isStaffSession) {
        // When `ai_channel_links` exists, never fall back to a staff session whose
        // channel link has been unlinked/revoked or reassigned to another profile.
        let allowed = !hasLinksTable;
        if (hasLinksTable && !booking.registeredByStaffId) {
          const [activeLink] = await executor
            .select({ id: aiChannelLinksTable.id })
            .from(aiChannelLinksTable)
            .where(
              and(
                eq(aiChannelLinksTable.channel, session.channel),
                eq(aiChannelLinksTable.channelUserId, session.channelUserId),
                eq(aiChannelLinksTable.role, "staff"),
              ),
            )
            .limit(1);
          allowed = Boolean(activeLink);
        }
        if (allowed) {
          recipients.set(key, {
            channel: session.channel,
            channelUserId: session.channelUserId,
            sessionId: session.id,
          });
        }
      }
    }
  }

  return [...recipients.values()];
}

/**
 * Computes an agency's net package price mirroring `RegistrationService.ts` identically:
 * package-specific `agent_package_discounts` overrides the default `agentCommission`.
 */
export async function quoteAgentPackagePrice(
  agentId: string,
  packageId: string,
  basePrice: number,
  executor: DbExecutor = db,
): Promise<{
  netPrice: number;
  basePrice: number;
  discountAmount: number;
  commissionAmount: number;
}> {
  const safeBase = Math.max(0, Math.round(Number(basePrice || 0) * 100) / 100);
  if (!agentId || !packageId || safeBase <= 0) {
    return { netPrice: safeBase, basePrice: safeBase, discountAmount: 0, commissionAmount: 0 };
  }

  const agentRecord = await executor.query.agentsTable.findFirst({
    where: eq(agentsTable.id, agentId),
  });
  if (!agentRecord || agentRecord.status !== "active") {
    return { netPrice: safeBase, basePrice: safeBase, discountAmount: 0, commissionAmount: 0 };
  }

  let price = safeBase;
  let discountAmount = 0;
  let commissionAmount = 0;
  let hasAgentDiscount = false;

  const agentDiscount = await executor.query.agentPackageDiscountsTable.findFirst({
    where: and(
      eq(agentPackageDiscountsTable.agentId, agentId),
      eq(agentPackageDiscountsTable.packageId, packageId),
    ),
  });

  if (agentDiscount) {
    hasAgentDiscount = true;
    const discountValue = Number(agentDiscount.discountValue);
    if (agentDiscount.discountType === "percentage") {
      price = Math.max(0, Math.round((price - (price * discountValue) / 100) * 100) / 100);
    } else {
      price = Math.max(0, Math.round((price - discountValue) * 100) / 100);
    }
    discountAmount = Math.max(0, Math.round((safeBase - price) * 100) / 100);
  }

  if (!hasAgentDiscount) {
    const commRate = Number(agentRecord.commissionRate);
    if (Number.isFinite(commRate) && commRate > 0) {
      commissionAmount = agentCommission(
        price,
        agentRecord.commissionType || "percentage",
        commRate,
      );
      price = Math.max(0, Math.round((price - commissionAmount) * 100) / 100);
    }
  }

  return {
    netPrice: price,
    basePrice: safeBase,
    discountAmount,
    commissionAmount,
  };
}

/**
 * Enqueues the canonical full-amount Paystack payment link notification into
 * `ai_registration_jobs` (optionally inside a caller's transaction).
 */
export async function enqueueChannelPaymentLink(
  session: { id: string; channel: "whatsapp" | "telegram"; channelUserId: string },
  booking: {
    id: string;
    reference: string | null;
    fullName?: string | null;
    packageId?: string | null;
    packageDateId?: string | null;
    roomPreference?: string | null;
    specialRequests?: string | null;
    specialRequestAddons?: unknown;
    capacityHoldExpiresAt?: Date | null;
  },
  paymentCheckout: ChannelPaystackCheckout,
  options: { dedupeKey: string; customMessage?: string; packageName?: string | null },
  executor: DbExecutor = db,
): Promise<void> {
  const formattedAmt = formatNgn(paymentCheckout.amountNgn);
  const bookingRef = booking.reference || booking.id.slice(0, 8);
  const pilgrimName = booking.fullName?.trim() || "";
  const addons = parseBookingSpecialRequestSnapshots(booking.specialRequestAddons);
  const addonSummary = addons.length
    ? addons.map((a) => formatAddonPriceLabel(a)).join(", ")
    : "";
  const specialNote = typeof booking.specialRequests === "string" ? booking.specialRequests.trim() : "";
  const packageSummary = booking.packageId
    ? await resolveBookingPackageSummary(
        {
          packageId: booking.packageId,
          packageDateId: booking.packageDateId ?? null,
          roomPreference: booking.roomPreference ?? null,
          specialRequestAddons: booking.specialRequestAddons,
        },
        executor,
      ).catch(() => null)
    : null;
  const resolvedPackageName = options.packageName || packageSummary?.packageName || null;
  const packageInfoLines = buildChatPackageInfoLines(packageSummary);
  const regConfig = await getRegistrationConfig().catch(() => null);
  const useTwilioTemplate =
    !options.customMessage &&
    session.channel === "whatsapp" &&
    regConfig &&
    resolveWhatsAppProvider(regConfig) === "twilio" &&
    Boolean(regConfig.twilioPaymentContentSid);
  const twilioContent =
    useTwilioTemplate && regConfig
      ? {
          contentSid: regConfig.twilioPaymentContentSid,
          variables: {
            "1": bookingRef,
            "2": formattedAmt,
            "3": paymentCheckout.checkoutUrl,
          },
        }
      : undefined;

  const holdLines = holdNotice(booking.capacityHoldExpiresAt);
  const places = holdLines.length ? await inventoryLine(executor, booking.packageId, booking.packageDateId) : "";

  const greeting = pilgrimName ? `Assalamu Alaikum ${pilgrimName},` : "Assalamu Alaikum,";
  const detailsLines = [
    `• Booking Ref: ${bookingRef}`,
    ...(resolvedPackageName ? [`• Package: ${resolvedPackageName}`] : []),
    ...packageInfoLines,
    ...(addonSummary ? [`• Special Upgrades: ${addonSummary}`] : []),
    ...(specialNote ? [`• Special Request: ${specialNote}`] : []),
    `• Full Amount Due: ${formattedAmt}`,
    ...holdLines,
    ...(places ? [places] : []),
  ].join("\n");
  const noteBlock = options.customMessage ? `\n\n${options.customMessage}` : "";

  const payText =
    session.channel === "telegram"
      ? `${greeting}\n\nYour FlyRaudah registration is approved and ready for full payment:\n\n${detailsLines}${noteBlock}\n\nTap the button below to complete your secure Paystack payment. Your confirmed receipt will arrive right here in Telegram immediately.`
      : `${greeting}\n\nYour FlyRaudah registration is approved and ready for full payment:\n\n${detailsLines}${noteBlock}\n\nComplete your secure payment via Paystack:\n${paymentCheckout.checkoutUrl}\n\nYour confirmed receipt will arrive right here automatically once payment is completed.`;

  const reply: OutboundReply = {
    text: payText,
    delivery:{kind:"checkout",bookingId:booking.id,reference:paymentCheckout.reference,url:paymentCheckout.checkoutUrl,amount:paymentCheckout.amountNgn},
    ...(booking.capacityHoldExpiresAt && !options.customMessage ? {
      packageNotice: { kind: "reserved" as const, reference: bookingRef,
        value: booking.capacityHoldExpiresAt.toLocaleString("en-GB", {timeZone:"Africa/Lagos",dateStyle:"medium",timeStyle:"short"})+" WAT" }
    } : {}),
    buttons:
      session.channel === "telegram"
        ? [
            {
              id: "paystack_checkout",
              label: `💳 Pay ${formattedAmt} (Full Payment)`,
              url: paymentCheckout.checkoutUrl,
            },
          ]
        : undefined,
    ...(twilioContent ? { twilioContent } : {}),
  };

  await enqueueOutboundJob(
    session.channel,
    session.channelUserId,
    reply,
    options.dedupeKey,
    session.id,
    executor,
  );
}

/**
 * Atomically enqueues official WhatsApp/Telegram payment receipt notifications
 * inside the payment verification transaction (deduped per `(channel, channelUserId)`).
 */
export async function enqueueChannelPaymentReceipt(
  params: {
    booking: {
      id: string;
      reference: string | null;
      fullName?: string | null;
      packageId?: string | null;
      packageDateId?: string | null;
      roomPreference?: string | null;
      totalPrice: string;
      amountPaid: string;
      status: string;
      isArchived?: boolean | null;
      aiSessionId?: string | null;
      agentId?: string | null;
      registeredByStaffId?: string | null;
      specialRequestAddons?: unknown;
      specialRequests?: string | null;
    };
    payment: {
      id: string;
      amount: string;
      method: string;
      reference?: string | null;
      verifiedAt?: Date | null;
      isArchived?: boolean | null;
      checkoutMode?: string | null;
    };
    walletBalanceAfter?: number | null;
    extraRecipients?: ChannelReceiptRecipient[];
  },
  executor: DbExecutor = db,
): Promise<{ enqueued: number }> {
  if (params.payment.checkoutMode === "test" && !packageSalesModeAllowed("test")) {
    return { enqueued: 0 };
  }
  if (!(await hasTable("ai_registration_jobs", executor))) {
    return { enqueued: 0 };
  }

  const recipients = new Map<string, ChannelReceiptRecipient>();

  if (params.booking.aiSessionId && (await hasTable("ai_registration_sessions", executor))) {
    const session = await executor.query.aiRegistrationSessionsTable.findFirst({
      where: eq(aiRegistrationSessionsTable.id, params.booking.aiSessionId),
      columns: { id: true, channel: true, channelUserId: true, collectedData: true },
    });
    if (session) {
      const data =
        session.collectedData && typeof session.collectedData === "object"
          ? (session.collectedData as Record<string, unknown>)
          : {};
      const actorRole =
        data.actorRole === "staff" || data.actorRole === "agent" ? data.actorRole : null;
      const actorProfileId =
        typeof data.actorProfileId === "string" && data.actorProfileId.trim()
          ? data.actorProfileId.trim()
          : null;

      let allowed = true;
      let roleTag: ChannelReceiptRecipient["roleTag"] = "pilgrim";

      if (actorRole) {
        roleTag = actorRole;
        if (await hasTable("ai_channel_links", executor)) {
          const conditions = [
            eq(aiChannelLinksTable.channel, session.channel),
            eq(aiChannelLinksTable.channelUserId, session.channelUserId),
            eq(aiChannelLinksTable.role, actorRole),
          ];
          if (actorProfileId) {
            conditions.push(eq(aiChannelLinksTable.profileId, actorProfileId));
          }
          const [activeLink] = await executor
            .select({ id: aiChannelLinksTable.id })
            .from(aiChannelLinksTable)
            .where(and(...conditions))
            .limit(1);
          allowed = Boolean(activeLink);
        }
      }

      if (allowed) {
        recipients.set(`${session.channel}:${session.channelUserId}`, {
          channel: session.channel,
          channelUserId: session.channelUserId,
          sessionId: session.id,
          roleTag,
        });
      }
    }
  }

  for (const recipient of params.extraRecipients ?? []) {
    const key = `${recipient.channel}:${recipient.channelUserId}`;
    const existing = recipients.get(key);
    if (existing) {
      recipients.set(key, {
        channel: existing.channel,
        channelUserId: existing.channelUserId,
        sessionId: existing.sessionId ?? recipient.sessionId ?? null,
        roleTag:
          existing.roleTag === "agent" || recipient.roleTag === "agent"
            ? "agent"
            : (recipient.roleTag ?? existing.roleTag),
      });
    } else {
      recipients.set(key, recipient);
    }
  }

  if (recipients.size === 0) {
    return { enqueued: 0 };
  }

  const packageSummary = params.booking.packageId
    ? await resolveBookingPackageSummary(
        {
          packageId: params.booking.packageId,
          packageDateId: params.booking.packageDateId ?? null,
          roomPreference: params.booking.roomPreference ?? null,
          specialRequestAddons: params.booking.specialRequestAddons,
        },
        executor,
      ).catch(() => null)
    : null;
  const packageName =
    packageSummary?.packageName ?? (await resolvePackageName(params.booking.packageId, null, executor));
  const receiptPackageLines = buildChatPackageInfoLines(packageSummary, {
    includeInclusions: true,
  });
  const rawBalanceKobo = packageBalanceKobo(params.booking);
  const isOverpaid = rawBalanceKobo < 0;
  const remainingKobo = Math.max(0, rawBalanceKobo);
  const isPaidInFull = remainingKobo <= 0;
  const isPaymentArchived = Boolean(params.payment.isArchived);
  const isCancelledOrArchived =
    params.booking.status === "cancelled" ||
    Boolean(params.booking.isArchived) ||
    isPaymentArchived;
  const isReconciliation = isCancelledOrArchived || isOverpaid;
  const isConfirmedAndPaid = isPaidInFull && !isReconciliation;
  const remainingNgn = Number((remainingKobo / 100).toFixed(2));
  const excessNgn = Number((Math.abs(rawBalanceKobo) / 100).toFixed(2));
  const bookingRef = params.booking.reference || params.booking.id.slice(0, 8).toUpperCase();
  const pilgrimName = params.booking.fullName?.trim() || "Pilgrim";
  const amountPaidStr = formatNgn(Number(params.payment.amount));
  const methodLabel = formatMethodLabel(params.payment.method);
  const headerLine = isReconciliation
    ? "⚠️ Payment Reconciliation Notice — FlyRaudah"
    : "🧾 Official Payment Receipt — FlyRaudah";
  const statusLine = isPaymentArchived
    ? "⚠️ Payment recorded (archived) — our team will reconcile."
    : isCancelledOrArchived
      ? "⚠️ Payment recorded — booking is cancelled/archived; our team will reconcile."
      : isOverpaid
        ? `⚠️ Payment recorded (overpaid by ${formatNgn(excessNgn)}) — our team will reconcile.`
        : isConfirmedAndPaid
          ? "✅ Confirmed & Paid in Full"
          : `Partially Paid — Remaining: ${formatNgn(remainingNgn)}`;
  const footer = isPaymentArchived
    ? "This payment was received on an archived payment record. Our support team has been alerted to reconcile your account."
    : isCancelledOrArchived
      ? "This payment was received on a cancelled or archived booking. Our support team has been alerted to reconcile your account."
      : isOverpaid
        ? "This payment exceeded the booking total. Our finance team has been alerted to reconcile or refund the excess amount."
        : isConfirmedAndPaid
          ? "Your booking is confirmed and our team will proceed with your travel & visa arrangements. Send /my anytime to view your registrations."
          : "Your payment has been verified and credited to your booking. Send /my anytime to view your registrations.";

  const receiptAddons = parseBookingSpecialRequestSnapshots(params.booking.specialRequestAddons);
  const receiptAddonSummary = receiptAddons.length
    ? receiptAddons.map((a) => formatAddonPriceLabel(a)).join(", ")
    : "";

  let enqueued = 0;
  for (const recipient of recipients.values()) {
    const lines = [
      headerLine,
      "",
      `• Status: ${statusLine}`,
      `• Booking Ref: ${bookingRef}`,
      `• Pilgrim: ${pilgrimName}`,
      ...(packageName ? [`• Package: ${packageName}`] : []),
      ...receiptPackageLines,
      ...(receiptAddonSummary ? [`• Special Upgrades: ${receiptAddonSummary}`] : []),
      `• Amount Paid: ${amountPaidStr}`,
      `• Payment Method: ${methodLabel}`,
      ...(params.payment.reference ? [`• Receipt Ref: ${params.payment.reference}`] : []),
      ...(recipient.roleTag === "agent" && params.walletBalanceAfter != null
        ? [`• Remaining Wallet Balance: ${formatNgn(params.walletBalanceAfter)}`]
        : []),
      "",
      footer,
    ];

    const dedupeKey = `payment_receipt:${params.payment.id}:${recipient.channel}:${recipient.channelUserId}`;
    const ok = await enqueueOutboundJob(
      recipient.channel,
      recipient.channelUserId,
      { text: lines.join("\n"),
        delivery: {
          kind: "receipt",
          bookingId: params.booking.id,
          paymentId: params.payment.id,
          paid: params.booking.amountPaid,
          amount: params.payment.amount,
          role: recipient.roleTag ?? "pilgrim",
          ...(isReconciliation ? { reconciliation: true } : {}),
        },
        ...(!isReconciliation ? { packageNotice: { kind: "receipt" as const, reference: bookingRef, value: amountPaidStr } } : {}),
        ...(recipient.channel === "whatsapp" && params.payment.method === "paystack" && !isReconciliation
          ? { paystackReceiptId: params.payment.id } : {}),
      },
      dedupeKey,
      recipient.sessionId ?? null,
      executor,
    );
    if (ok) enqueued++;
  }

  return { enqueued };
}

/**
 * Alerts an Agent (in-app + every linked WhatsApp/Telegram channel) that a registering
 * staff member requested Wallet Approval for a specific booking snapshot.
 */
export async function notifyAgentWalletRequest(
  params: {
    booking: typeof bookingsTable.$inferSelect;
    snapshot: string;
    staffName: string;
    packageName?: string | null;
    agent: {
      id: string;
      userId: string;
      businessName: string;
      agentCode?: string | null;
    };
  },
  executor: DbExecutor = db,
): Promise<{ notifiedChannels: string[] }> {
  const amountNgn = Math.max(0, Number((packageBalanceKobo(params.booking) / 100).toFixed(2)));
  const formattedAmt = formatNgn(amountNgn);
  const bookingRef = params.booking.reference || params.booking.id.slice(0, 8).toUpperCase();
  const pilgrimName = params.booking.fullName?.trim() || "Pilgrim";
  const packageName = await resolvePackageName(
    params.booking.packageId,
    params.packageName,
    executor,
  );

  await executor.insert(notificationsTable).values({
    id: randomUUID(),
    userId: params.agent.userId,
    title: "Wallet Approval Requested",
    message: `${params.staffName} requested ${formattedAmt} wallet approval for ${pilgrimName}${packageName ? ` (${packageName})` : ""} — Ref: ${bookingRef}.`,
    type: "payment",
    link: "/agent/wallet",
    isRead: false,
  });

  const links = await getLinkedChannelsForProfile(params.agent.userId, executor);
  const notifiedChannels: string[] = [];
  if (links.length === 0) {
    return { notifiedChannels };
  }

  const wallet = await executor.query.agentWalletsTable.findFirst({
    where: eq(agentWalletsTable.agentId, params.agent.id),
    columns: { balance: true },
  });
  const walletBalance = wallet ? Number(wallet.balance) : 0;
  const insufficient = walletBalance < amountNgn;
  const canAudit = await hasTable("ai_registration_audit", executor);

  for (const link of links) {
    if (canAudit) {
      await executor.insert(aiRegistrationAuditTable).values({
        id: randomUUID(),
        sessionId: params.booking.aiSessionId ?? null,
        event: "wallet_approval_requested",
        actor: params.booking.registeredByStaffId
          ? `staff:${params.booking.registeredByStaffId}`
          : "system",
        metadata: {
          bookingId: params.booking.id,
          snapshot: params.snapshot,
          staffId: params.booking.registeredByStaffId ?? null,
          agentId: params.agent.id,
          amount: amountNgn,
          channel: link.channel,
          channelUserId: link.channelUserId,
        },
      });
    }

    const walletAddons = parseBookingSpecialRequestSnapshots(params.booking.specialRequestAddons);
    const walletAddonSummary = walletAddons.length
      ? walletAddons.map((a) => formatAddonPriceLabel(a)).join(", ")
      : "";
    const walletSpecialNote =
      typeof params.booking.specialRequests === "string"
        ? params.booking.specialRequests.trim()
        : "";

    const lines = [
      "🏦 Wallet Approval Request — FlyRaudah",
      "",
      `• Pilgrim: ${pilgrimName}`,
      ...(params.booking.passportNumber
        ? [`• Passport No.: ${maskedPassport(params.booking.passportNumber)}`]
        : []),
      ...(packageName ? [`• Package: ${packageName}`] : []),
      ...(walletAddonSummary ? [`• Special Upgrades: ${walletAddonSummary}`] : []),
      ...(walletSpecialNote ? [`• Special Request: ${walletSpecialNote}`] : []),
      `• Booking Ref: ${bookingRef}`,
      `• Requested by: ${params.staffName}`,
      `• Full Amount to Debit: ${formattedAmt}`,
      `• Current Wallet Balance: ${formatNgn(walletBalance)}${
        insufficient ? " ⚠️ (Insufficient balance — please fund wallet before staff charges)" : ""
      }`,
      "",
      link.channel === "telegram"
        ? `Tap Approve below to authorize for 1 hour or tap Decline. You can also review in Agent Portal → Wallet.`
        : `Reply /approve_wallet ${bookingRef} to approve for 1 hour, or /decline_wallet ${bookingRef} to decline. You can also review in Agent Portal → Wallet.`,
      `For a different duration, send /approve_wallet ${bookingRef} 15m or replace 15m with 6h or 24h.`,
    ];

    const snap16 = params.snapshot.slice(0, 16);
    const reply: OutboundReply = {
      text: lines.join("\n"),
      buttons:
        link.channel === "telegram"
          ? [
              {
                id: `wa_app:${params.booking.id}:${snap16}`,
                label: `✅ Approve ${formattedAmt} (1 hr)`,
              },
              { id: `wa_dec:${params.booking.id}`, label: "❌ Decline" },
            ]
          : undefined,
    };

    const dedupeKey = `wallet_req:${params.booking.id}:${params.snapshot.slice(0, 12)}:${link.channel}:${link.channelUserId}`;
    const enqueued = await enqueueOutboundJob(
      link.channel,
      link.channelUserId,
      reply,
      dedupeKey,
      null,
      executor,
    );
    if (enqueued && !notifiedChannels.includes(link.channel)) {
      notifiedChannels.push(link.channel);
    }
  }

  return { notifiedChannels };
}

/**
 * Alerts the registering Staff member (in-app + linked WhatsApp/Telegram) immediately
 * when an Agent approves a wallet debit from either the Portal or Chat.
 */
export async function notifyStaffWalletApproved(
  params: {
    booking: typeof bookingsTable.$inferSelect;
    approvalId: string;
    expiresAt: Date;
    amount: number;
    agentName: string;
    packageName?: string | null;
  },
  executor: DbExecutor = db,
): Promise<{ notifiedChannels: string[] }> {
  const formattedAmt = formatNgn(params.amount);
  const bookingRef = params.booking.reference || params.booking.id.slice(0, 8).toUpperCase();
  const pilgrimName = params.booking.fullName?.trim() || "Pilgrim";
  const packageName = await resolvePackageName(
    params.booking.packageId,
    params.packageName,
    executor,
  );
  const expiresDisplay = formatExpiryTime(params.expiresAt);

  if (params.booking.registeredByStaffId) {
    await executor.insert(notificationsTable).values({
      id: randomUUID(),
      userId: params.booking.registeredByStaffId,
      title: "Wallet Approval Ready",
      message: `${params.agentName} approved ${formattedAmt} from their wallet for ${pilgrimName} (Ref: ${bookingRef}). Expires ${expiresDisplay}.`,
      type: "payment",
      link: "/admin/book-pilgrim",
      isRead: false,
    });
  }

  const recipients = await resolveStaffChatRecipients(params.booking, executor);
  const notifiedChannels: string[] = [];

  for (const recipient of recipients) {
    const lines = [
      "✅ Wallet Approval Ready!",
      "",
      `• Pilgrim: ${pilgrimName}`,
      ...(packageName ? [`• Package: ${packageName}`] : []),
      `• Booking Ref: ${bookingRef}`,
      `• Approved by: ${params.agentName}`,
      `• Amount: ${formattedAmt}`,
      `• Expires: ${expiresDisplay}`,
      "",
      recipient.channel === "telegram"
        ? `Tap below to deduct ${formattedAmt} from ${params.agentName}'s wallet and confirm the booking.`
        : `Reply /pay_wallet ${bookingRef} now to deduct ${formattedAmt} from ${params.agentName}'s wallet and confirm the booking.`,
    ];

    const reply: OutboundReply = {
      text: lines.join("\n"),
      buttons:
        recipient.channel === "telegram"
          ? [
              {
                id: `pay_wal:${params.approvalId}`,
                label: `💳 Charge Wallet Now (${formattedAmt})`,
              },
            ]
          : undefined,
    };

    const dedupeKey = `wallet_approved:${params.approvalId}:${recipient.channel}:${recipient.channelUserId}`;
    const enqueued = await enqueueOutboundJob(
      recipient.channel,
      recipient.channelUserId,
      reply,
      dedupeKey,
      recipient.sessionId,
      executor,
    );
    if (enqueued && !notifiedChannels.includes(recipient.channel)) {
      notifiedChannels.push(recipient.channel);
    }
  }

  return { notifiedChannels };
}

/**
 * Alerts the registering Staff member (in-app + linked WhatsApp/Telegram) when an
 * Agent declines a wallet approval request, offering 1-tap Paystack link fallback.
 */
export async function notifyStaffWalletDeclined(
  params: {
    booking: typeof bookingsTable.$inferSelect;
    agentName: string;
    reason?: string;
    packageName?: string | null;
  },
  executor: DbExecutor = db,
): Promise<{ notifiedChannels: string[] }> {
  const amountNgn = Math.max(0, Number((packageBalanceKobo(params.booking) / 100).toFixed(2)));
  const formattedAmt = formatNgn(amountNgn);
  const bookingRef = params.booking.reference || params.booking.id.slice(0, 8).toUpperCase();
  const pilgrimName = params.booking.fullName?.trim() || "Pilgrim";
  const packageName = await resolvePackageName(
    params.booking.packageId,
    params.packageName,
    executor,
  );

  if (params.booking.registeredByStaffId) {
    await executor.insert(notificationsTable).values({
      id: randomUUID(),
      userId: params.booking.registeredByStaffId,
      title: "Wallet Approval Declined",
      message: `${params.agentName} declined the wallet payment request for ${pilgrimName} (Ref: ${bookingRef})${params.reason ? `: ${params.reason}` : ""}. You can send a Paystack payment link instead.`,
      type: "payment",
      link: "/admin/book-pilgrim",
      isRead: false,
    });
  }

  const recipients = await resolveStaffChatRecipients(params.booking, executor);
  const notifiedChannels: string[] = [];
  const stamp = Date.now();

  for (const recipient of recipients) {
    const lines = [
      "❌ Agent Wallet Request Declined",
      "",
      `• Pilgrim: ${pilgrimName}`,
      ...(packageName ? [`• Package: ${packageName}`] : []),
      `• Booking Ref: ${bookingRef}`,
      `• Agent: ${params.agentName}`,
      `• Amount Due: ${formattedAmt}`,
      ...(params.reason ? [`• Reason: ${params.reason}`] : []),
      "",
      recipient.channel === "telegram"
        ? `Tap below to send a Paystack full-payment link instead, or send /pay_link ${bookingRef}.`
        : `Reply /pay_link ${bookingRef} to send a Paystack full-payment link instead.`,
    ];

    const reply: OutboundReply = {
      text: lines.join("\n"),
      buttons:
        recipient.channel === "telegram"
          ? [
              {
                id: `pay_paystack:${params.booking.id}`,
                label: "💳 Send Paystack Payment Link",
              },
            ]
          : undefined,
    };

    const dedupeKey = `wallet_declined:${params.booking.id}:${stamp}:${recipient.channel}:${recipient.channelUserId}`;
    const enqueued = await enqueueOutboundJob(
      recipient.channel,
      recipient.channelUserId,
      reply,
      dedupeKey,
      recipient.sessionId,
      executor,
    );
    if (enqueued && !notifiedChannels.includes(recipient.channel)) {
      notifiedChannels.push(recipient.channel);
    }
  }

  return { notifiedChannels };
}
