import { registrationDb as db, runOutsideTransaction } from "./database";
import { availablePackages } from "./packages";
import { extractionFields, reviewFieldsSchema } from "./validation";
import { imageMime } from "../channels/media";
import {
  db as rootDb,
  aiRegistrationSessionsTable,
  aiRegistrationSubmissionsTable,
  aiRegistrationAuditTable,
  bookingsTable,
  profilesTable,
  notificationsTable,
  userActivityTable,
  type AiRegistrationSession,
} from "@workspace/db";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { isR2Configured, uploadToR2 } from "../../lib/r2";
import { extractPassport } from "../passport/PassportExtractionService";
import { detectDuplicate } from "./DuplicateDetectionService";
import { answerCompanyQuestion, isCompanyQuestion } from "./CompanyAssistantService";
import { createBooking, RegistrationError } from "./RegistrationService";
import {
  resolveChannelActor,
  redeemLinkCode,
  linkByAgentCode,
  unlinkChannel,
  getRecentActorSubmissions,
  type ResolvedChannelActor,
} from "./ChannelIdentityService";
import { getRegistrationConfig, resolveWhatsAppProvider } from "./config";
import { createChannelPaystackCheckout } from "../payments/channelPaystack";
import { enqueueReply } from "../channels/ChannelQueue";
import type { NormalizedInboundMessage, OutboundReply } from "../channels/ChannelAdapter";
import {
  getOrCreateSession,
  recordMessage,
  mergeCollectedData,
  attachPassportImage,
  recordExtractionResult,
  transitionStatus,
  recordAudit,
  type AiChannel,
} from "./ConversationService";

/** Re-exported so adapters/routes importing from here keep one source of truth. */
export type InboundMessage = NormalizedInboundMessage;

export interface QuickChoice {
  key: string;
  action: string;
}

export interface AgentTurnResult {
  session: AiRegistrationSession;
  /** True when this inbound message was a duplicate delivery and was skipped */
  deduped: boolean;
  /** Set when the agent has something to say back to the user on this turn */
  reply?: OutboundReply;
}

const PACKAGE_PAGE_SIZE = 5;
const TRANSIENT_UI_KEYS = new Set(["quickChoices", "packagePage", "lastFeedback", "awaitingBulkCount"]);

const LINK_CODE_RE = /^(?:\/start\s+|\/link\s+)?(LINK-[A-Z0-9]{4,12})$/i;
const AGENT_CMD_RE = /^\/agent(?:\s+([A-Za-z0-9_-]{2,40}))?$/i;
const PKG_DEEPLINK_RE = /^(?:\/start|register)\s+pkg_([A-Za-z0-9_-]+)$/i;

function formatNaira(price: string | number | null | undefined): string {
  const n = Number(price || 0);
  return Number.isFinite(n) && n > 0 ? `₦${n.toLocaleString("en-NG")}` : "Price on request";
}

function cleanSnapshotData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!TRANSIENT_UI_KEYS.has(k) && v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function actorMetadataPatch(actor: ResolvedChannelActor): Record<string, unknown> {
  if (!actor.isLinked) {
    return {
      actorRole: undefined,
      actorProfileId: undefined,
      actorName: undefined,
      agentId: undefined,
      agentName: undefined,
      agentCode: undefined,
    };
  }
  return {
    actorRole: actor.actorRole,
    actorProfileId: actor.profileId,
    actorName: actor.profileName,
    ...(actor.agentId
      ? { agentId: actor.agentId, agentName: actor.agentName, agentCode: actor.agentCode }
      : { agentId: undefined, agentName: undefined, agentCode: undefined }),
  };
}

async function syncActorToSession(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
): Promise<AiRegistrationSession> {
  if (session.status !== "collecting") return session;
  const data = (session.collectedData as Record<string, unknown>) || {};
  if (!actor.isLinked) {
    if (data.actorProfileId || data.actorRole || data.agentId) {
      return mergeCollectedData(session.id, actorMetadataPatch(actor), "system");
    }
    return session;
  }
  if (
    data.actorRole === actor.actorRole &&
    data.actorProfileId === actor.profileId &&
    (data.agentId ?? undefined) === (actor.agentId ?? undefined)
  ) {
    return session;
  }
  return mergeCollectedData(session.id, actorMetadataPatch(actor), "system");
}

function resolveQuickChoice(session: AiRegistrationSession, rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return trimmed;
  const data = (session.collectedData as Record<string, unknown>) || {};
  // Never remap numbers when user is entering a custom group size (2–20)
  if (data.awaitingBulkCount) return trimmed;
  // Never remap a full phone number when awaiting contact
  if (session.currentStep === "awaiting_contact" && /^\+?[\d\s()-]{7,25}$/.test(trimmed)) {
    return trimmed;
  }
  const choices = Array.isArray(data.quickChoices) ? (data.quickChoices as QuickChoice[]) : [];
  const matched = choices.find(
    (c) => typeof c?.key === "string" && c.key.toLowerCase() === trimmed.toLowerCase(),
  );
  return matched?.action ?? trimmed;
}

function quickChoicesFromButtons(
  buttons?: Array<{ id: string; label: string; url?: string }>,
): QuickChoice[] | undefined {
  if (!buttons?.length) return undefined;
  const selectable = buttons.filter((b) => !b.url);
  if (!selectable.length) return undefined;
  return selectable.map((b, idx) => ({ key: String(idx + 1), action: b.id }));
}

async function resolveTerminalFallbackQuickChoice(
  session: AiRegistrationSession,
  rawText: string,
): Promise<string> {
  const trimmed = rawText.trim();
  if (!/^[1-9]$/.test(trimmed)) return trimmed;
  const previous = await db.query.aiRegistrationSessionsTable.findFirst({
    where: and(
      eq(aiRegistrationSessionsTable.channel, session.channel),
      eq(aiRegistrationSessionsTable.channelUserId, session.channelUserId),
      ne(aiRegistrationSessionsTable.id, session.id),
      inArray(aiRegistrationSessionsTable.status, ["approved", "cancelled"]),
    ),
    orderBy: desc(aiRegistrationSessionsTable.createdAt),
  });
  const prevData = (previous?.collectedData as Record<string, unknown> | undefined) || {};
  const choices = Array.isArray(prevData.quickChoices) ? (prevData.quickChoices as QuickChoice[]) : [];
  const matched = choices.find((c) => typeof c?.key === "string" && c.key === trimmed);
  return matched?.action ?? trimmed;
}

async function persistQuickChoices(
  session: AiRegistrationSession,
  choices: QuickChoice[] | undefined,
  clearFeedback = false,
): Promise<AiRegistrationSession> {
  if (!["collecting", "pending_review", "approved", "cancelled"].includes(session.status)) {
    return session;
  }
  const data = (session.collectedData as Record<string, unknown>) || {};
  // Do not store quickChoices when awaiting custom numeric group count
  const effectiveChoices = data.awaitingBulkCount ? undefined : choices;
  const existing = data.quickChoices as QuickChoice[] | undefined;
  const shouldClearFeedback = clearFeedback && "lastFeedback" in data;

  const nextData = { ...data };
  let changed = false;

  if (shouldClearFeedback) {
    delete nextData.lastFeedback;
    changed = true;
  }

  if (!effectiveChoices?.length) {
    if (existing !== undefined) {
      delete nextData.quickChoices;
      changed = true;
    }
  } else if (JSON.stringify(existing) !== JSON.stringify(effectiveChoices)) {
    nextData.quickChoices = effectiveChoices;
    changed = true;
  }

  if (!changed) return session;
  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({ collectedData: nextData, updatedAt: new Date() })
    .where(eq(aiRegistrationSessionsTable.id, session.id))
    .returning();
  return updated ?? session;
}

function menuButtonsForRole(
  channel: AiChannel,
  actor: ResolvedChannelActor,
  includeAsk = true,
): Array<{ id: string; label: string }> {
  const isAgent = actor.actorRole === "agent";
  if (channel === "whatsapp") {
    const btns: Array<{ id: string; label: string }> = [
      { id: "/single", label: isAgent ? "1 Client (Single)" : "1 Pilgrim (Single)" },
      { id: "/bulk", label: "Group (2-20/Custom)" },
    ];
    if (actor.isLinked) {
      btns.push({ id: "/my", label: "My Recent" });
    } else if (includeAsk) {
      btns.push({ id: "/ask", label: "Ask about FlyRaudah" });
    }
    return btns;
  }
  const btns: Array<{ id: string; label: string }> = [
    { id: "/single", label: isAgent ? "👤 Register 1 Client (Single)" : "👤 1 Pilgrim (Single Registration)" },
    { id: "/bulk", label: isAgent ? "👥 Register Group (2–20 / Custom)" : "👥 Group / Family (2–20 or Custom)" },
  ];
  if (actor.isLinked) {
    btns.push({ id: "/my", label: "📋 My Recent Registrations" });
  }
  if (includeAsk) {
    btns.push({ id: "/ask", label: "💬 Ask about FlyRaudah" });
  }
  btns.push({ id: "/help", label: "ℹ️ How it works / Help" });
  return btns;
}

function roleGreetingTitle(actor: ResolvedChannelActor): string {
  if (actor.actorRole === "staff") {
    return actor.canDirectBook
      ? `FlyRaudah Staff Desk — ${actor.profileName} (Direct Booking ⚡)`
      : `FlyRaudah Staff Desk — ${actor.profileName}`;
  }
  if (actor.actorRole === "agent") {
    return `FlyRaudah Agent Desk — ${actor.agentName || actor.profileName}${actor.agentCode ? ` (${actor.agentCode})` : ""}`;
  }
  if (actor.isLinked && actor.profileName) {
    return `Welcome back, ${actor.profileName}! — FlyRaudah Pilgrim Registration`;
  }
  return "Welcome to FlyRaudah Pilgrim Registration!";
}

function buildLinkedGreetingReply(channel: AiChannel, actor: ResolvedChannelActor): OutboundReply {
  const buttons = menuButtonsForRole(channel, actor, false);
  if (actor.actorRole === "staff") {
    const modeLine = actor.canDirectBook
      ? "⚡ Direct Booking is active — you can confirm & create bookings immediately (with instant Paystack links) or send drafts to the review queue."
      : "Your registrations will be tagged with your Staff profile for review.";
    return {
      text: [
        `✅ Connected as Staff: ${actor.profileName}`,
        "",
        modeLine,
        "",
        "Send a pilgrim's passport photo right now, or choose an option below:",
      ].join("\n"),
      buttons,
    };
  }
  if (actor.actorRole === "agent") {
    return {
      text: [
        `✅ Connected as Travel Agent: ${actor.profileName}`,
        `Agency: ${actor.agentName || actor.profileName}${actor.agentCode ? ` (${actor.agentCode})` : ""}`,
        "",
        "Every client you register here is automatically attributed to your agency & commission.",
        "",
        "Send a client's passport photo right now, or choose an option below:",
      ].join("\n"),
      buttons,
    };
  }
  return {
    text: [
      `✅ Connected as ${actor.profileName}!`,
      "",
      "Send a clear photo of your passport data page right now, or choose an option below:",
    ].join("\n"),
    buttons,
  };
}

function buildHelpGuideText(actor: ResolvedChannelActor): string {
  const lines = [
    "FlyRaudah Registration Guide",
    "",
    "How to register a pilgrim:",
    "1. Send a clear photo of the passport data page (we auto-read the name & passport details!) — or type their full name.",
    "2. Enter the contact phone number.",
    "3. Choose a package (or select 'Let staff choose').",
    actor.canDirectBook
      ? "4. Review the summary and choose 'Confirm & Book Now' (instant booking) or 'Submit for Review'."
      : "4. Review the summary and tap 'Yes, submit'.",
    "",
    "Quick commands:",
    "• /new or /start — Start a new pilgrim registration (register as many as you need)",
    "• /bulk 3 — Register a group (2–20 pilgrims)",
    "• /my — View your recent registrations & booking references",
    "• /ask — Ask any question about FlyRaudah packages, prices, office, or visas",
    "• /status — See what details you've entered so far",
    "• /back — Go back to the previous step",
    "• /cancel — Cancel current draft and start over",
    "• /whoami — View your connected Staff/Agent/Pilgrim account",
    ...(actor.isLinked
      ? ["• /unlink — Disconnect your Staff/Agent account from this chat"]
      : ["• /agent YOUR_CODE — Connect your Travel Agent account on WhatsApp"]),
    "• /help — Show this guide anytime",
    "",
    "Tip: Send 'name: ...', 'phone: ...', or 'edit package' anytime to update details.",
  ];
  return lines.join("\n");
}

function schedulePostCommitPaystackLink(
  booking: {
    id: string;
    reference: string | null;
    userId: string | null;
    email: string | null;
    fullName: string | null;
    totalPrice: string;
    amountPaid: string;
  },
  session: { id: string; channel: AiChannel; channelUserId: string },
) {
  const run = async (attempt = 0) => {
    try {
      // Wait for the outer registrationTransaction to commit so rootDb sees the booking row
      const committed = await rootDb.query.bookingsTable.findFirst({
        where: eq(bookingsTable.id, booking.id),
        columns: {
          id: true,
          reference: true,
          userId: true,
          email: true,
          fullName: true,
          totalPrice: true,
          amountPaid: true,
        },
      });
      if (!committed) {
        if (attempt < 10) {
          runOutsideTransaction(() => {
            const retryTimer = setTimeout(() => void run(attempt + 1), 150);
            retryTimer.unref();
          });
        }
        return;
      }

      const checkout = await createChannelPaystackCheckout(committed);
      if (!checkout) return;

      const formattedAmt = `₦${checkout.amountNgn.toLocaleString("en-NG")}`;
      const refLabel = committed.reference || committed.id.slice(0, 8);
      const config = await getRegistrationConfig().catch(() => null);
      const twilioContent =
        session.channel === "whatsapp" &&
        config &&
        resolveWhatsAppProvider(config) === "twilio" &&
        config.twilioPaymentContentSid
          ? {
              contentSid: config.twilioPaymentContentSid,
              variables: {
                "1": refLabel,
                "2": formattedAmt,
                "3": checkout.checkoutUrl,
              },
            }
          : undefined;

      const payText =
        session.channel === "telegram"
          ? `Ready to complete payment for booking ${refLabel} (${formattedAmt})?\n\nTap the button below to open Paystack checkout. Your confirmation receipt will arrive right here in Telegram automatically.`
          : `Ready to complete payment for booking ${refLabel} (${formattedAmt})?\n\nPay securely via Paystack:\n${checkout.checkoutUrl}\n\nYour confirmation receipt will arrive here automatically once paid.`;

      await enqueueReply(
        session.channel,
        session.channelUserId,
        {
          text: payText,
          buttons:
            session.channel === "telegram"
              ? [{ id: "paystack_checkout", label: `💳 Pay ${formattedAmt} with Paystack`, url: checkout.checkoutUrl }]
              : undefined,
          ...(twilioContent ? { twilioContent } : {}),
        },
        `paystack_link:${committed.id}`,
        session.id,
      );
    } catch {
      // Never crash or surface unhandled errors if Paystack is temporarily unavailable
    }
  };
  runOutsideTransaction(() => {
    const timer = setTimeout(() => void run(0), 100);
    timer.unref();
  });
}

/**
 * Single entry point for both WhatsApp and Telegram adapters. Advances the
 * conversation by one turn: resolves multi-role identity, records the message,
 * folds in whatever data the message carried (text answer or passport image),
 * and — once confirmed — creates a review submission or (for verified Staff)
 * creates an instant booking.
 */
export async function handleInboundMessage(msg: InboundMessage): Promise<AgentTurnResult> {
  let actor = await resolveChannelActor(msg.channel, msg.channelUserId);
  let session = await getOrCreateSession(msg.channel, msg.channelUserId);

  const rawText = msg.text?.trim() ?? "";
  let effectiveCmd =
    (msg.type === "text" || msg.type === "button") && rawText
      ? resolveQuickChoice(session, rawText)
      : rawText;

  // On a brand-new session right after a terminal /cancel or Staff instant_book menu,
  // allow replying "1".."4" to invoke the post-action menu shown on the previous turn.
  const sessionDataPre = (session.collectedData as Record<string, unknown>) || {};
  if (
    !session.lastMessageAt &&
    session.status === "collecting" &&
    !sessionDataPre.quickChoices &&
    (msg.type === "text" || msg.type === "button") &&
    effectiveCmd === rawText &&
    /^[1-9]$/.test(rawText)
  ) {
    effectiveCmd = await resolveTerminalFallbackQuickChoice(session, rawText);
  }

  const isIdentityOrMetaCommand =
    (msg.type === "text" || msg.type === "button") &&
    (LINK_CODE_RE.test(effectiveCmd) ||
      AGENT_CMD_RE.test(effectiveCmd) ||
      /^\/?(logout|unlink|whoami|my|recent|help)$/i.test(effectiveCmd));

  const wantsNewFromSubmitted =
    session.status === "pending_review" &&
    !isIdentityOrMetaCommand &&
    (/^\/?(start|new|single|new registration|register (?:another|1)(?:\s+pilgrim)?)$/i.test(effectiveCmd) ||
      /^\/bulk(?:_custom|\s|$)/i.test(effectiveCmd) ||
      PKG_DEEPLINK_RE.test(effectiveCmd) ||
      ((msg.type === "image" || msg.type === "document") && Boolean(msg.mediaBase64)));

  if (wantsNewFromSubmitted) {
    session = await getOrCreateSession(msg.channel, msg.channelUserId, true);
  }

  let resumed = false;
  const firstTurn = !session.lastMessageAt;
  if (session.status === "expired" && !isIdentityOrMetaCommand) {
    const command = effectiveCmd.replace(/^\//, "").toLowerCase();
    if (command === "resume" || command === "1") {
      session = await transitionStatus(session.id, "collecting", "user");
      if (!session.passportImageR2Key) {
        session = await mergeCollectedData(session.id, {
          passportExtracted: false,
          manualReview: false,
          confirmed: false,
        });
      }
      resumed = true;
    } else if (command === "restart" || command === "2") {
      await transitionStatus(session.id, "cancelled", "user");
      session = await getOrCreateSession(msg.channel, msg.channelUserId);
      resumed = true;
    } else {
      const recorded = await recordMessage({
        sessionId: session.id,
        direction: "inbound",
        type: msg.type,
        channelMessageId: `${msg.channel}:${msg.channelMessageId}`,
        body: msg.type === "text" || msg.type === "button" ? msg.text : undefined,
      });
      return {
        session,
        deduped: !recorded.created,
        reply: {
          text: "Your registration expired. Resume your details or start again?",
          buttons: [
            { id: "resume", label: "Resume" },
            { id: "restart", label: "Start again" },
          ],
        },
      };
    }
  }

  if (!session.displayName && (msg.displayName || msg.telegramUsername || msg.phone)) {
    const [updated] = await db
      .update(aiRegistrationSessionsTable)
      .set({
        displayName: msg.displayName ?? session.displayName,
        telegramUsername: msg.telegramUsername ?? session.telegramUsername,
        phone: msg.phone ?? session.phone,
        updatedAt: new Date(),
      })
      .where(eq(aiRegistrationSessionsTable.id, session.id))
      .returning();
    session = updated;
  } else if (!session.phone && msg.phone) {
    const [updated] = await db
      .update(aiRegistrationSessionsTable)
      .set({ phone: msg.phone, updatedAt: new Date() })
      .where(eq(aiRegistrationSessionsTable.id, session.id))
      .returning();
    session = updated;
  }

  const { created } = await recordMessage({
    sessionId: session.id,
    direction: "inbound",
    type: msg.type,
    channelMessageId: `${msg.channel}:${msg.channelMessageId}`,
    body: msg.type === "text" || msg.type === "button" ? msg.text : undefined,
  });
  if (!created) {
    return { session, deduped: true };
  }

  // Keep linked Staff/Agent metadata attached to active collecting sessions
  session = await syncActorToSession(session, actor);

  if (resumed) {
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback);
    return { session, deduped: false, reply: built.reply };
  }

  const trimmedCmd = effectiveCmd;

  /* ── 1. Identity & Deep-Link Commands (ALWAYS checked before step answers!) ── */

  if (msg.type === "text" || msg.type === "button") {
    // 1a. Portal Link Code (LINK-XXXXXX, /start LINK-XXXXXX, /link LINK-XXXXXX)
    const linkMatch = trimmedCmd.match(LINK_CODE_RE);
    if (linkMatch) {
      const code = linkMatch[1];
      const displayLabel = msg.displayName || msg.telegramUsername || msg.phone || undefined;
      const redeemed = await redeemLinkCode(msg.channel, msg.channelUserId, code, displayLabel);
      if (!redeemed.ok) {
        const buttons = menuButtonsForRole(msg.channel, actor, false);
        session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
        return {
          session,
          deduped: false,
          reply: { text: redeemed.error, buttons },
        };
      }
      actor = redeemed.actor;
      if (session.status === "expired") {
        await transitionStatus(session.id, "cancelled", "user");
        session = await getOrCreateSession(msg.channel, msg.channelUserId);
      }
      session = await syncActorToSession(session, actor);
      const reply = buildLinkedGreetingReply(msg.channel, actor);
      session = await persistQuickChoices(session, quickChoicesFromButtons(reply.buttons));
      return { session, deduped: false, reply };
    }

    // 1b. Agent Code linking (/agent or /agent CODE)
    const agentMatch = trimmedCmd.match(AGENT_CMD_RE);
    if (agentMatch) {
      const agentCode = agentMatch[1];
      if (!agentCode) {
        session = await persistQuickChoices(session, undefined);
        return {
          session,
          deduped: false,
          reply: {
            text: [
              "Connect Your Travel Agent Account",
              "",
              "• On WhatsApp (from your registered agent phone): send /agent YOUR_CODE",
              "• On Telegram or any phone: open your Agent Portal and tap 'Connect WhatsApp / Telegram' to get a 1-tap Link Code.",
            ].join("\n"),
          },
        };
      }
      const displayLabel = msg.displayName || msg.telegramUsername || msg.phone || undefined;
      const linked = await linkByAgentCode(
        msg.channel,
        msg.channelUserId,
        agentCode,
        msg.phone || session.phone || undefined,
        displayLabel,
      );
      if (!linked.ok) {
        session = await persistQuickChoices(session, undefined);
        return {
          session,
          deduped: false,
          reply: { text: linked.error },
        };
      }
      actor = linked.actor;
      if (session.status === "expired") {
        await transitionStatus(session.id, "cancelled", "user");
        session = await getOrCreateSession(msg.channel, msg.channelUserId);
      }
      session = await syncActorToSession(session, actor);
      const reply = buildLinkedGreetingReply(msg.channel, actor);
      session = await persistQuickChoices(session, quickChoicesFromButtons(reply.buttons));
      return { session, deduped: false, reply };
    }

    // 1c. /logout or /unlink
    if (/^\/?(logout|unlink)$/i.test(trimmedCmd)) {
      const removed = await unlinkChannel(msg.channel, msg.channelUserId);
      actor = { isLinked: false, actorRole: "user", canDirectBook: false };
      session = await syncActorToSession(session, actor);
      const buttons = menuButtonsForRole(msg.channel, actor, false);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: removed
            ? `Disconnected! Your ${msg.channel === "whatsapp" ? "WhatsApp" : "Telegram"} chat is back in normal Pilgrim mode.`
            : "This chat is not currently linked to a Staff or Agent account.",
          buttons,
        },
      };
    }

    // 1d. /whoami
    if (/^\/?whoami$/i.test(trimmedCmd)) {
      session = await persistQuickChoices(session, undefined);
      const lines = !actor.isLinked
        ? [
            "Account Status: Normal Pilgrim Mode (not linked)",
            "",
            "Staff & Travel Agents can connect via their portal's 1-tap 'Connect WhatsApp / Telegram' button (or /agent YOUR_CODE on WhatsApp).",
          ]
        : actor.actorRole === "staff"
          ? [
              "Connected Account",
              `• Role: Staff (${actor.profileRole || "staff"})`,
              `• Name: ${actor.profileName || "—"}`,
              `• Direct Booking: ${actor.canDirectBook ? "Enabled ⚡" : "Review queue only"}`,
              "",
              "Send /unlink anytime to disconnect.",
            ]
          : actor.actorRole === "agent"
            ? [
                "Connected Account",
                "• Role: Travel Agent",
                `• Name: ${actor.profileName || "—"}`,
                `• Agency: ${actor.agentName || "—"}${actor.agentCode ? ` (${actor.agentCode})` : ""}`,
                "• Attribution: All clients you register link automatically to your agency & commission.",
                "",
                "Send /unlink anytime to disconnect.",
              ]
            : [
                "Connected Account",
                "• Role: Pilgrim",
                `• Name: ${actor.profileName || "—"}`,
                "",
                "Send /unlink anytime to disconnect.",
              ];
      return { session, deduped: false, reply: { text: lines.join("\n") } };
    }

    // 1e. /my or /recent
    if (/^\/?(my|recent)$/i.test(trimmedCmd)) {
      const items = await getRecentActorSubmissions(actor, msg.channel, msg.channelUserId, 5);
      const buttons = menuButtonsForRole(msg.channel, actor, false);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      if (!items.length) {
        return {
          session,
          deduped: false,
          reply: {
            text: "You don't have any submitted registrations yet. Send a passport photo or choose an option below to get started!",
            buttons,
          },
        };
      }
      const statusLabel = (item: (typeof items)[number]) => {
        if (item.status === "approved") {
          return item.bookingReference ? `Approved · ${item.bookingReference}` : "Approved";
        }
        if (item.status === "rejected") {
          return item.rejectionReason
            ? `Rejected (${item.rejectionReason.slice(0, 60)})`
            : "Rejected";
        }
        return "Pending Review";
      };
      const lines = [
        "Your Recent Registrations:",
        "",
        ...items.map((item, idx) => `${idx + 1}. ${item.fullName} — ${statusLabel(item)}`),
      ];
      return {
        session,
        deduped: false,
        reply: { text: lines.join("\n"), buttons },
      };
    }

    // 1f. /help
    if (/^\/?help$/i.test(trimmedCmd)) {
      const buttons =
        session.status === "pending_review"
          ? menuButtonsForRole(msg.channel, actor, true)
          : session.channel === "whatsapp"
            ? [
                { id: "/single", label: "1 Pilgrim (Single)" },
                { id: "/bulk", label: "Group (2-20/Custom)" },
                { id: "/status", label: "Check progress" },
              ]
            : [
                { id: "/single", label: "👤 1 Pilgrim (Single)" },
                { id: "/bulk", label: "👥 Register a Group (2–20 / Custom)" },
                { id: "/status", label: "Check my progress" },
                { id: "/ask", label: "💬 Ask about FlyRaudah" },
              ];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: { text: buildHelpGuideText(actor), buttons },
      };
    }

    // 1g. Package deep-link (/start pkg_<id> or register pkg_<id>)
    const pkgDeepLink = trimmedCmd.match(PKG_DEEPLINK_RE);
    if (pkgDeepLink && session.status === "collecting") {
      const requestedPkgId = pkgDeepLink[1];
      const pkg = (await availablePackages()).find((p) => p.id === requestedPkgId);
      if (!pkg) {
        const built = await buildReplyWithChoices(session, actor, true);
        session = await persistQuickChoices(session, built.quickChoices);
        return {
          session,
          deduped: false,
          reply: {
            text: `That package is no longer available or is currently full.\n\n${built.reply?.text || "Choose an option below to register:"}`,
            buttons: built.reply?.buttons,
            suppressButtonMenu: built.reply?.suppressButtonMenu,
          },
        };
      }
      session = await mergeCollectedData(session.id, {
        packageId: pkg.id,
        awaitingBulkCount: undefined,
        packagePage: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
      const built = await buildReplyWithChoices(session, actor);
      session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback);
      return {
        session,
        deduped: false,
        reply: {
          text: `Selected Package: ${pkg.name} (${formatNaira(pkg.price)})\n\n${built.reply?.text || "Send a clear photo of the passport data page or type the pilgrim's full name."}`,
          buttons: built.reply?.buttons,
          suppressButtonMenu: built.reply?.suppressButtonMenu,
        },
      };
    }
  }

  /* ── 2. Status & Pending-Review Handling ─────────────────────────────────── */

  if (/^\/?status$/i.test(trimmedCmd)) {
    const d = (session.collectedData as Record<string, any>) || {};
    const selectedPkg = d.packageId
      ? d.packageId === "staff_assign"
        ? "Let staff choose"
        : (await availablePackages()).find((p) => p.id === d.packageId)?.name || String(d.packageId)
      : "Not selected yet";
    const statusLines = [
      "Current Registration Progress:",
      `• Status: ${session.status.replace(/_/g, " ")}`,
      `• Full Name: ${d.fullName || "Not set yet"}`,
      `• Phone: ${d.phone || "Not set yet"}`,
      `• Package: ${selectedPkg}`,
      `• Passport Photo: ${session.passportImageR2Key ? "Uploaded" : "Not uploaded yet"}`,
      `• Passport No.: ${d.passportNumber || "Pending OCR / review"}`,
    ];
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback);
    return {
      session,
      deduped: false,
      reply: {
        text: `${statusLines.join("\n")}\n\nNext: ${built.reply?.text || "Continue below."}`,
        buttons: built.reply?.buttons,
        suppressButtonMenu: built.reply?.suppressButtonMenu,
      },
    };
  }

  if (session.status === "pending_review") {
    if (
      (msg.type === "text" || msg.type === "button") &&
      isCompanyQuestion(trimmedCmd, session.currentStep, session.status)
    ) {
      const answer = await answerCompanyQuestion(trimmedCmd);
      const buttons = [
        { id: "/new", label: "Register another pilgrim" },
        { id: "/bulk", label: "Register a group (2–20)" },
      ];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: { text: answer, buttons },
      };
    }
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback);
    return { session, deduped: false, reply: built.reply };
  }

  const activeData = (session.collectedData as Record<string, any>) || {};
  const hasStartedCurrent = Boolean(
    activeData.fullName || activeData.phone || session.passportImageR2Key || activeData.bulkId,
  );

  /* ── 3. Flow Control Commands (/single, /bulk, /back, /start, /new, /cancel) ── */

  if (/^\/?(single|1\s*pilgrim|1\s*client)$/i.test(trimmedCmd)) {
    if (activeData.bulkId && (activeData.fullName || session.passportImageR2Key || Number(activeData.bulkIndex) > 1)) {
      const buttons = [{ id: "/cancel", label: "Cancel & restart" }];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: "You already have a group registration in progress. Finish this pilgrim or tap Cancel below to switch to single registration.",
          buttons,
        },
      };
    }
    if (activeData.awaitingBulkCount || activeData.bulkId || activeData.quickChoices) {
      session = await mergeCollectedData(session.id, {
        awaitingBulkCount: undefined,
        bulkId: undefined,
        bulkSize: undefined,
        bulkIndex: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    }
    const label = actor.actorRole === "agent" ? "Single Client Registration" : "Single Pilgrim Registration";
    return {
      session,
      deduped: false,
      reply: {
        text: [
          `${label} — Step 1 of 4`,
          "",
          "Send a clear photo of the passport data page right now (we'll read the name & details automatically!) — OR type the pilgrim's full name.",
        ].join("\n"),
      },
    };
  }

  if (/^\/?bulk_custom$/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      const buttons = [{ id: "/cancel", label: "Cancel & start fresh" }];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: "Finish this pilgrim or send /cancel before starting a group registration.",
          buttons,
        },
      };
    }
    session = await mergeCollectedData(session.id, { awaitingBulkCount: true, quickChoices: undefined });
    return {
      session,
      deduped: false,
      reply: {
        text: [
          "Custom Group Size",
          "",
          "How many pilgrims are in this group? Just reply with any number from 2 to 20 (for example: 4, 7, 12, or 18).",
        ].join("\n"),
        buttons: [
          { id: "/single", label: "👤 1 Pilgrim (Single instead)" },
          { id: "/cancel", label: "Cancel" },
        ],
        suppressButtonMenu: session.channel === "whatsapp" ? true : undefined,
      },
    };
  }

  if (/^\/bulk(?:\s|$)/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      session = await persistQuickChoices(session, undefined);
      return {
        session,
        deduped: false,
        reply: { text: "Finish this pilgrim or send /cancel before starting a bulk registration." },
      };
    }
    const match = trimmedCmd.match(/^\/bulk\s+(\d+)$/i);
    const count = Number(match?.[1]);
    if (!Number.isInteger(count) || count < 2 || count > 20) {
      session = await mergeCollectedData(session.id, { awaitingBulkCount: true, quickChoices: undefined });
      return {
        session,
        deduped: false,
        reply: {
          text:
            session.channel === "whatsapp"
              ? [
                  "How many pilgrims would you like to register?",
                  "",
                  "1. 1 Pilgrim (Single)",
                  "2–20. Reply with your group size (e.g. 2, 4, or 10)",
                ].join("\n")
              : [
                  "How many pilgrims would you like to register?",
                  "",
                  "Choose an option below, tap Custom Number, or simply type any number from 2 to 20 (e.g. 4 or 10).",
                ].join("\n"),
          buttons:
            session.channel === "whatsapp"
              ? [
                  { id: "/single", label: "1 Pilgrim (Single)" },
                  { id: "/bulk 2", label: "2 Pilgrims" },
                  { id: "/bulk_custom", label: "Custom (2-20)" },
                ]
              : [
                  { id: "/single", label: "👤 1 Pilgrim (Single)" },
                  { id: "/bulk 2", label: "2 Pilgrims" },
                  { id: "/bulk 3", label: "3 Pilgrims" },
                  { id: "/bulk 5", label: "5 Pilgrims" },
                  { id: "/bulk_custom", label: "✏️ Custom Number (2–20)" },
                ],
          suppressButtonMenu: session.channel === "whatsapp" ? true : undefined,
        },
      };
    }
    session = await mergeCollectedData(session.id, {
      awaitingBulkCount: undefined,
      quickChoices: undefined,
      lastFeedback: undefined,
      bulkId: randomUUID(),
      bulkSize: count,
      bulkIndex: 1,
    });
    return {
      session,
      deduped: false,
      reply: {
        text: `Group registration started for ${count} pilgrims.\nWe'll reuse the phone number and package, and each pilgrim will be reviewed separately.\n\nPilgrim 1 of ${count}: Send their passport photo or type their full name.`,
      },
    };
  }

  if (/^\/?back$/i.test(trimmedCmd)) {
    let stepped = session;
    switch (session.currentStep) {
      case "awaiting_confirmation":
      case "awaiting_passport_image":
        stepped = await mergeCollectedData(session.id, {
          packageId: undefined,
          confirmed: false,
          packagePage: 0,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
        break;
      case "awaiting_package":
        stepped = await mergeCollectedData(session.id, {
          phone: undefined,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
        break;
      case "awaiting_contact":
        stepped = await mergeCollectedData(session.id, {
          fullName: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
        break;
      default:
        break;
    }
    const built = await buildReplyWithChoices(stepped, actor);
    stepped = await persistQuickChoices(stepped, built.quickChoices, built.hadFeedback);
    return { session: stepped, deduped: false, reply: built.reply };
  }

  if (firstTurn && /^(hi|hello|hey|\/start)$/i.test(trimmedCmd)) {
    const built = await buildReplyWithChoices(session, actor, true);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback);
    return { session, deduped: false, reply: built.reply };
  }

  if (/^\/?(start|new|new registration|register (?:another|1)(?:\s+pilgrim)?)$/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      const built = await buildReplyWithChoices(session, actor);
      const existingButtons = built.reply?.buttons || [];
      const alreadyHasCancel = existingButtons.some((b) => b.id === "/cancel");
      const canAppendCancelButton =
        !alreadyHasCancel &&
        !built.reply?.suppressButtonMenu &&
        (session.channel !== "whatsapp" || existingButtons.length < 3);

      const buttons = canAppendCancelButton
        ? [
            ...existingButtons,
            { id: "/cancel", label: session.channel === "whatsapp" ? "Cancel" : "Cancel & start fresh" },
          ]
        : existingButtons.length
          ? existingButtons
          : undefined;
      const choices = canAppendCancelButton
        ? quickChoicesFromButtons(buttons)
        : built.quickChoices;
      const cancelHint = !alreadyHasCancel && !canAppendCancelButton ? "\n\n(Send /cancel anytime to start fresh.)" : "";
      session = await persistQuickChoices(session, choices, built.hadFeedback);
      return {
        session,
        deduped: false,
        reply: {
          text: `You already have a registration in progress${activeData.fullName ? ` (${activeData.fullName})` : ""}.\n\n${built.reply?.text || "Continue below, or send /cancel to start a new one."}${cancelHint}`,
          buttons,
          suppressButtonMenu: built.reply?.suppressButtonMenu,
        },
      };
    }
    if (activeData.awaitingBulkCount) {
      session = await mergeCollectedData(session.id, { awaitingBulkCount: undefined });
    }
    const built = await buildReplyWithChoices(session, actor, true);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback);
    return { session, deduped: false, reply: built.reply };
  }

  if (/^\/?cancel$/i.test(trimmedCmd)) {
    session = await transitionStatus(session.id, "cancelled", "user");
    const buttons = [
      { id: "/single", label: session.channel === "whatsapp" ? "Register 1 Pilgrim" : "👤 Register 1 Pilgrim" },
      { id: "/bulk", label: session.channel === "whatsapp" ? "Group (2-20)" : "👥 Register a Group (2–20)" },
    ];
    session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
    return {
      session,
      deduped: false,
      reply: {
        text: "Registration cancelled. Tap below or send /start whenever you're ready to begin again.",
        buttons,
      },
    };
  }

  /* ── 4. Data Collection Turn (Passport Image or Text/Button Answer) ──────── */

  let current = session;

  if ((msg.type === "image" || msg.type === "document") && msg.mediaBase64) {
    if ((current.collectedData as Record<string, any>)?.awaitingBulkCount) {
      current = await mergeCollectedData(current.id, { awaitingBulkCount: undefined });
    }
    current = await handlePassportImage(current, msg.mediaBase64, msg.mediaMimeType, msg.channelMessageId);
  } else if ((msg.type === "text" || msg.type === "button") && trimmedCmd) {
    const curData = (current.collectedData as Record<string, any>) || {};

    // Handle numeric group size input when user opened Custom / Group count
    if (curData.awaitingBulkCount && !hasStartedCurrent) {
      const numMatch = trimmedCmd.match(/^(\d{1,3})(?:\s*pilgrims?)?$/i);
      if (numMatch) {
        const count = Number(numMatch[1]);
        if (count === 1) {
          current = await mergeCollectedData(current.id, { awaitingBulkCount: undefined, quickChoices: undefined });
          return {
            session: current,
            deduped: false,
            reply: {
              text: "Single Pilgrim Registration — Step 1 of 4\n\nSend a clear photo of the passport data page OR type the pilgrim's full name.",
            },
          };
        }
        if (count >= 2 && count <= 20) {
          current = await mergeCollectedData(current.id, {
            awaitingBulkCount: undefined,
            quickChoices: undefined,
            lastFeedback: undefined,
            bulkId: randomUUID(),
            bulkSize: count,
            bulkIndex: 1,
          });
          return {
            session: current,
            deduped: false,
            reply: {
              text: `Group registration started for ${count} pilgrims.\nWe'll reuse the phone number and package, and each pilgrim will be reviewed separately.\n\nPilgrim 1 of ${count}: Send their passport photo or type their full name.`,
            },
          };
        }
        return {
          session: current,
          deduped: false,
          reply: {
            text: "Please enter a number between 2 and 20 (or tap 1 Pilgrim for a single registration).",
            buttons: [
              { id: "/single", label: "👤 1 Pilgrim (Single)" },
              { id: "/cancel", label: "Cancel" },
            ],
            suppressButtonMenu: current.channel === "whatsapp" ? true : undefined,
          },
        };
      }
      if (!isCompanyQuestion(trimmedCmd, current.currentStep, current.status)) {
        current = await mergeCollectedData(current.id, { awaitingBulkCount: undefined });
      }
    }

    // Company Q&A interception (never hijacks exact package choices or slash commands other than /ask)
    const isExactPackageChoice =
      current.currentStep === "awaiting_package" &&
      (await availablePackages()).some(
        (pkg) => pkg.id === trimmedCmd || pkg.name.toLowerCase() === trimmedCmd.toLowerCase(),
      );

    if (!isExactPackageChoice && isCompanyQuestion(trimmedCmd, current.currentStep, current.status)) {
      const answer = await answerCompanyQuestion(trimmedCmd);
      const data = (current.collectedData as Record<string, any>) || {};
      const hasStarted = Boolean(data.fullName || data.phone || current.passportImageR2Key || data.bulkId);
      if (hasStarted) {
        const built = await buildReplyWithChoices(current, actor);
        current = await persistQuickChoices(current, built.quickChoices, built.hadFeedback);
        return {
          session: current,
          deduped: false,
          reply: {
            text: built.reply?.text ? `${answer}\n\n—\nTo continue your registration:\n${built.reply.text}` : answer,
            buttons: built.reply?.buttons,
            suppressButtonMenu: built.reply?.suppressButtonMenu,
          },
        };
      }
      const buttons =
        current.channel === "whatsapp"
          ? [
              { id: "/single", label: "1 Pilgrim (Single)" },
              { id: "/bulk", label: "Group (2-20/Custom)" },
            ]
          : [
              { id: "/single", label: "👤 Register 1 Pilgrim (Single)" },
              { id: "/bulk", label: "👥 Register a Group (2–20)" },
            ];
      current = await persistQuickChoices(current, quickChoicesFromButtons(buttons));
      return {
        session: current,
        deduped: false,
        reply: { text: answer, buttons },
      };
    }

    // Guard: never save an unrecognized /command as a pilgrim's name or field!
    if (trimmedCmd.startsWith("/")) {
      const buttons = [
        { id: "/help", label: "Show commands" },
        { id: "/status", label: "Check progress" },
      ];
      current = await persistQuickChoices(current, quickChoicesFromButtons(buttons));
      return {
        session: current,
        deduped: false,
        reply: {
          text: "I didn't recognize that command. Send /help to see available commands, or continue your registration.",
          buttons,
        },
      };
    }

    // Verified Staff Instant Direct Booking action at confirmation step
    if (
      current.currentStep === "awaiting_confirmation" &&
      /^instant_book$/i.test(trimmedCmd) &&
      actor.canDirectBook &&
      actor.profileId
    ) {
      return handleStaffInstantBook(current, actor, msg);
    }

    current = await handleTextAnswer(current, trimmedCmd, actor, msg);
  }

  /* ── 5. Submission Finalization & Bulk Chaining ──────────────────────────── */

  if (isReadyForSubmission(current)) {
    current = await finalizeSubmission(current);
    const data = (current.collectedData as Record<string, any>) || {};
    if (data.bulkId && data.bulkIndex < data.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        bulkId: data.bulkId,
        bulkSize: data.bulkSize,
        bulkIndex: data.bulkIndex + 1,
        phone: data.phone,
        packageId: data.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: `Pilgrim ${data.bulkIndex} submitted for review. Pilgrim ${data.bulkIndex + 1} of ${data.bulkSize}: what's their full name? Send a separate passport photo for this pilgrim.`,
        },
      };
    }
  }

  const built = await buildReplyWithChoices(current, actor);
  current = await persistQuickChoices(current, built.quickChoices, built.hadFeedback);
  return { session: current, deduped: false, reply: built.reply };
}

/* ── Verified Staff Instant Direct Booking ────────────────────────────────── */

async function handleStaffInstantBook(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  msg: InboundMessage,
): Promise<AgentTurnResult> {
  const data = (session.collectedData as Record<string, unknown>) || {};

  const fallbackToReview = async (reason: string): Promise<AgentTurnResult> => {
    const confirmedSession = await mergeCollectedData(session.id, {
      confirmed: true,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
    const submitted = await finalizeSubmission(confirmedSession);
    const sData = (submitted.collectedData as Record<string, any>) || {};
    if (sData.bulkId && sData.bulkIndex < sData.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        bulkId: sData.bulkId,
        bulkSize: sData.bulkSize,
        bulkIndex: sData.bulkIndex + 1,
        phone: sData.phone,
        packageId: sData.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: `⚠️ Pilgrim ${sData.bulkIndex} could not be instant-booked (${reason}), so it was sent to Admin AI Registrations for review.\n\nPilgrim ${sData.bulkIndex + 1} of ${sData.bulkSize}: Send their passport photo or type their full name.`,
        },
      };
    }
    const buttons = menuButtonsForRole(msg.channel, actor, false);
    const withChoices = await persistQuickChoices(submitted, quickChoicesFromButtons(buttons));
    return {
      session: withChoices,
      deduped: false,
      reply: {
        text: `⚠️ Could not instant-book (${reason}).\n\nI've submitted this draft to the Admin AI Registrations review queue instead so you can complete or override it there.`,
        buttons,
      },
    };
  };

  if (data.packageId === "staff_assign") {
    return fallbackToReview("package is set to 'Let staff choose'");
  }

  const cleanedForParse = Object.fromEntries(
    Object.entries(data).filter(
      ([k, v]) => k in reviewFieldsSchema.shape && v !== null && v !== undefined,
    ),
  );
  const parsed = reviewFieldsSchema.safeParse(cleanedForParse);
  if (!parsed.success) {
    return fallbackToReview("some pilgrim details need manual verification");
  }
  const fields = parsed.data;
  const missingReq: string[] = [];
  if (!fields.packageId) missingReq.push("package");
  if (!fields.fullName) missingReq.push("full name");
  if (!fields.phone) missingReq.push("phone");
  if (!fields.passportNumber) missingReq.push("passport number");
  if (!fields.dateOfBirth) missingReq.push("date of birth");
  if (!fields.passportExpiry) missingReq.push("passport expiry");
  if (missingReq.length > 0) {
    return fallbackToReview(`missing ${missingReq.join(", ")}`);
  }

  const today = new Date().toISOString().slice(0, 10);
  if (fields.passportExpiry! <= today) {
    return fallbackToReview("passport expiry date has passed");
  }
  if (fields.dateOfBirth! > today) {
    return fallbackToReview("date of birth is in the future");
  }

  // Serialize duplicate checks identically to POST /admin/ai-registrations/:id/approve
  await db.execute(sql`SELECT pg_advisory_xact_lock(746281009)`);
  const duplicate = await detectDuplicate({
    ...fields,
    passportImageHash: session.passportImageHash,
    excludeSessionId: session.id,
  });
  if (duplicate.status === "duplicate_confirmed") {
    return fallbackToReview("a confirmed duplicate was detected and requires manual override");
  }

  const submissionId = randomUUID();
  let booking: any;
  try {
    const created = await createBooking({
      ...fields,
      packageId: fields.packageId!,
      batchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
      registeredByStaffId: actor.profileId,
      reviewedById: actor.profileId,
      source: session.channel === "whatsapp" ? "whatsapp_ai" : "telegram_ai",
      aiSessionId: session.id,
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches,
      passportCopyUrl: session.passportImageR2Key
        ? `/api/admin/ai-registrations/${submissionId}/passport-image`
        : undefined,
      profilePhotoUrl: fields.profilePhotoUrl || undefined,
    });
    booking = created.booking;
  } catch (err) {
    if (err instanceof RegistrationError) {
      return fallbackToReview(err.message);
    }
    throw err;
  }

  await transitionStatus(session.id, "ready_for_review", `staff:${actor.profileId}`);

  await db
    .update(aiRegistrationSessionsTable)
    .set({
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches as any,
      duplicateCheckedAt: new Date(),
      bookingId: booking.id,
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, session.id));

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: submissionId,
    sessionId: session.id,
    snapshot: {
      ...cleanSnapshotData(data),
      packageId: fields.packageId,
      extractionResult: session.extractionResult,
    },
    reviewData: fields,
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "approved",
    reviewedById: actor.profileId,
    reviewedAt: new Date(),
    bookingId: booking.id,
  });

  const approvedSession = await transitionStatus(session.id, "approved", `staff:${actor.profileId}`);

  await db.insert(aiRegistrationAuditTable).values({
    id: randomUUID(),
    sessionId: session.id,
    submissionId,
    event: "instant_booking_created",
    actor: `staff:${actor.profileId}`,
    metadata: { bookingId: booking.id, reference: booking.reference, duplicateStatus: duplicate.status },
  });
  await db.insert(userActivityTable).values({
    id: randomUUID(),
    userId: actor.profileId!,
    eventType: "ai_registration_approved",
    bookingId: booking.id,
  });

  // Trigger Paystack link generation safely AFTER the registrationTransaction commits
  schedulePostCommitPaystackLink(booking, approvedSession);

  const pkg = (await availablePackages()).find((p) => p.id === fields.packageId);
  const dupNote =
    duplicate.status === "possible_duplicate"
      ? "\nℹ️ Note: A possible duplicate match was logged on the booking for staff awareness."
      : "";

  const bulkData = data as Record<string, any>;
  if (bulkData.bulkId && bulkData.bulkIndex < bulkData.bulkSize) {
    const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
    const nextSession = await mergeCollectedData(next.id, {
      ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
      bulkId: bulkData.bulkId,
      bulkSize: bulkData.bulkSize,
      bulkIndex: bulkData.bulkIndex + 1,
      phone: bulkData.phone,
      packageId: bulkData.packageId,
    });
    return {
      session: nextSession,
      deduped: false,
      reply: {
        text: [
          `⚡ Pilgrim ${bulkData.bulkIndex} Booked!`,
          `• Pilgrim: ${booking.fullName || fields.fullName}`,
          `• Booking Ref: ${booking.reference}`,
          ...(pkg ? [`• Package: ${pkg.name} (${formatNaira(pkg.price)})`] : []),
          dupNote,
          "",
          `Pilgrim ${bulkData.bulkIndex + 1} of ${bulkData.bulkSize}: Send their passport photo or type their full name.`,
        ]
          .filter((l) => l !== undefined)
          .join("\n"),
      },
    };
  }

  const buttons = menuButtonsForRole(msg.channel, actor, false);
  const approvedWithMenu = await persistQuickChoices(approvedSession, quickChoicesFromButtons(buttons));
  return {
    session: approvedWithMenu,
    deduped: false,
    reply: {
      text: [
        "⚡ Booking Created Immediately!",
        `• Pilgrim: ${booking.fullName || fields.fullName}`,
        `• Booking Ref: ${booking.reference}`,
        ...(pkg ? [`• Package: ${pkg.name} (${formatNaira(pkg.price)})`] : []),
        ...(dupNote ? [dupNote] : []),
        "",
        "If online payment is enabled, a Paystack checkout link will follow right here.",
      ].join("\n"),
      buttons,
    },
  };
}

/* ── Reply Builder (with numbered quick-choices metadata) ─────────────────── */

async function buildReplyWithChoices(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  showWelcomeGuide = false,
): Promise<{ reply?: OutboundReply; quickChoices?: QuickChoice[]; hadFeedback?: boolean }> {
  if (session.status === "pending_review") {
    const data = (session.collectedData as Record<string, any>) || {};
    const isAgent = data.actorRole === "agent" || actor.actorRole === "agent";
    const agencyNote = isAgent
      ? ` — linked to ${data.agentName || actor.agentName || "your agency"} for commission attribution`
      : "";
    const buttons = menuButtonsForRole(session.channel, actor, true);
    const reply: OutboundReply = {
      text: data.bulkId
        ? `All ${data.bulkSize} pilgrims have been submitted for separate staff review${agencyNote}. We'll send each outcome here.\n\nWant to register another pilgrim or ask a question? Tap below anytime.`
        : `Submitted! Your registration is now with our staff for quick review${agencyNote}. We'll message you here once it's approved.\n\nNeed to register another pilgrim or ask about FlyRaudah? Tap a button below or send a new passport photo anytime.`,
      buttons,
    };
    return { reply, quickChoices: quickChoicesFromButtons(buttons), hadFeedback: Boolean(data.lastFeedback) };
  }

  const data = (session.collectedData as Record<string, any>) || {};
  const bulkTag = data.bulkId ? ` (Pilgrim ${data.bulkIndex} of ${data.bulkSize})` : "";
  const hadFeedback = typeof data.lastFeedback === "string" && Boolean(data.lastFeedback.trim());
  const feedbackPrefix = hadFeedback ? `${data.lastFeedback.trim()}\n\n` : "";

  switch (session.currentStep) {
    case "awaiting_name": {
      if (showWelcomeGuide && !data.bulkId) {
        const buttons = menuButtonsForRole(session.channel, actor, true);
        const cmdHint = actor.isLinked
          ? "Commands: /new · /bulk · /my · /whoami · /status · /help · /unlink"
          : "Commands: /new · /bulk · /ask · /my · /status · /help";
        const reply: OutboundReply = {
          text: [
            roleGreetingTitle(actor),
            "",
            "Choose an option below — or simply send a clear photo of the passport data page (or type a full name) right now to start for 1 pilgrim.",
            "",
            cmdHint,
          ].join("\n"),
          buttons,
        };
        return { reply, quickChoices: quickChoicesFromButtons(buttons), hadFeedback };
      }
      return {
        reply: {
          text: `${feedbackPrefix}Step 1 of 4${bulkTag} — Send a clear photo of the passport data page OR type the pilgrim's full name.`,
        },
        hadFeedback,
      };
    }

    case "awaiting_contact": {
      const canUseOwnWhatsApp =
        session.channel === "whatsapp" &&
        actor.actorRole === "user" &&
        Boolean(session.phone && session.phone.replace(/\D/g, "").length >= 7);

      if (canUseOwnWhatsApp) {
        const digits = session.phone!.replace(/\D/g, "");
        const displayPhone = `+${digits}`;
        const buttons = [{ id: "use_my_phone", label: `Use ${displayPhone}`.slice(0, 20) }];
        return {
          reply: {
            text: `${feedbackPrefix}Step 2 of 4${bulkTag}${data.fullName ? ` (${data.fullName})` : ""} — What is the best phone number to reach you on? Type a number (e.g. 08031234567) or reply 1 to use your WhatsApp number (${displayPhone}).`,
            buttons,
            suppressButtonMenu: true,
          },
          quickChoices: [{ key: "1", action: "use_my_phone" }],
          hadFeedback,
        };
      }
      return {
        reply: {
          text: `${feedbackPrefix}Step 2 of 4${bulkTag}${data.fullName ? ` (${data.fullName})` : ""} — What is the best phone number to reach them on? (e.g. 08031234567)`,
        },
        hadFeedback,
      };
    }

    case "awaiting_package": {
      const allPkgs = await availablePackages();
      const totalPages = Math.max(1, Math.ceil(allPkgs.length / PACKAGE_PAGE_SIZE));
      const requestedPage = Number.isInteger(Number(data.packagePage)) ? Number(data.packagePage) : 0;
      const page = Math.max(0, Math.min(totalPages - 1, requestedPage));
      const options = allPkgs.slice(page * PACKAGE_PAGE_SIZE, (page + 1) * PACKAGE_PAGE_SIZE);

      const listLines = options.map((p, idx) => `${idx + 1}. ${p.name} — ${formatNaira(p.price)}`);
      listLines.push("0. Let staff choose package");

      const navHints: string[] = [];
      const quickChoices: QuickChoice[] = options.map((p, idx) => ({
        key: String(idx + 1),
        action: p.id,
      }));
      quickChoices.push({ key: "0", action: "staff" });

      const navButtons: Array<{ id: string; label: string }> = [];
      if (page > 0) {
        navHints.push("Reply P for previous packages");
        quickChoices.push({ key: "p", action: "pkg_prev" });
        navButtons.push({ id: "pkg_prev", label: "⬅️ Previous packages" });
      }
      if (page + 1 < totalPages) {
        navHints.push("Reply N for more packages");
        quickChoices.push({ key: "n", action: "pkg_next" });
        navButtons.push({ id: "pkg_next", label: "More packages ➡️" });
      }

      const pageTag = totalPages > 1 ? ` (Page ${page + 1} of ${totalPages})` : "";
      const promptLines = [
        `${feedbackPrefix}Step 3 of 4${bulkTag}${pageTag} — Choose a package by number (or let our staff assign one):`,
        "",
        ...listLines,
        ...(navHints.length ? ["", navHints.join(" · ")] : []),
      ];

      const buttons =
        session.channel === "telegram"
          ? [
              ...options.map((p) => ({
                id: p.id,
                label: `${p.name.slice(0, 24)} (${formatNaira(p.price)})`,
              })),
              ...navButtons,
              { id: "staff", label: "Let staff choose package" },
            ]
          : options.length <= 2 && totalPages === 1
            ? [
                ...options.map((p) => ({ id: p.id, label: p.name.slice(0, 20) })),
                { id: "staff", label: "Let staff choose" },
              ]
            : undefined;

      return {
        reply: {
          text: promptLines.join("\n"),
          buttons,
          suppressButtonMenu: true,
        },
        quickChoices,
        hadFeedback,
      };
    }

    case "awaiting_passport_image": {
      const warnPrefix = feedbackPrefix ? `⚠️ ${feedbackPrefix}` : "";
      return {
        reply: {
          text: `${warnPrefix}Step 4 of 4${bulkTag} — Please send a clear photo of the passport's data page (good lighting, all 4 corners visible, no glare).`,
        },
        hadFeedback,
      };
    }

    case "awaiting_confirmation": {
      let packageDisplay = "To be assigned by staff";
      if (data.packageId && data.packageId !== "staff_assign") {
        const pkg = (await availablePackages()).find((p) => p.id === data.packageId);
        packageDisplay = pkg ? `${pkg.name} — ${formatNaira(pkg.price)}` : String(data.packageId);
      }

      const summaryLines = [
        ...(feedbackPrefix ? [feedbackPrefix.trim(), ""] : []),
        `Final Check${bulkTag} — Please review and confirm:`,
        `• Name: ${data.fullName || "—"}`,
        `• Phone: ${data.phone || "—"}`,
        `• Package: ${packageDisplay}`,
        ...(data.passportNumber
          ? [`• Passport No.: ${data.passportNumber}`]
          : data.manualReview
            ? ["• Passport Details: Pending manual staff verification"]
            : []),
        ...(data.dateOfBirth ? [`• Date of Birth: ${data.dateOfBirth}`] : []),
        ...(data.passportExpiry ? [`• Passport Expiry: ${data.passportExpiry}`] : []),
        ...(actor.actorRole === "agent"
          ? [`• Agency: ${actor.agentName || actor.profileName}${actor.agentCode ? ` (${actor.agentCode})` : ""} (commission linked)`]
          : actor.actorRole === "staff"
            ? [`• Staff: ${actor.profileName}`]
            : []),
        "",
        "Need to edit? Send 'name: ...', 'phone: ...', 'edit package', or /back.",
      ];

      const buttons = actor.canDirectBook
        ? session.channel === "whatsapp"
          ? [
              { id: "instant_book", label: "Confirm & Book Now" },
              { id: "confirm", label: "Submit for Review" },
              { id: "/cancel", label: "Cancel" },
            ]
          : [
              { id: "instant_book", label: "⚡ Confirm & Book Now" },
              { id: "confirm", label: "📝 Submit for Review" },
              { id: "/cancel", label: "Cancel & start over" },
            ]
        : [
            {
              id: "confirm",
              label: session.channel === "whatsapp" ? "Yes, submit" : "Yes, submit registration",
            },
            {
              id: "/cancel",
              label: session.channel === "whatsapp" ? "Cancel" : "Cancel & start over",
            },
          ];

      return {
        reply: { text: summaryLines.join("\n"), buttons },
        quickChoices: quickChoicesFromButtons(buttons),
        hadFeedback,
      };
    }

    default:
      return {};
  }
}

/* ── Step Text Answer Router ──────────────────────────────────────────────── */

async function handleTextAnswer(
  session: AiRegistrationSession,
  text: string,
  actor: ResolvedChannelActor,
  msg: InboundMessage,
): Promise<AiRegistrationSession> {
  const trimmed = text.trim();
  if (!trimmed) return session;

  // Explicit package edit shortcut ("edit package" / "change package")
  if (/^(?:edit|change)\s+package$/i.test(trimmed)) {
    return mergeCollectedData(session.id, {
      packageId: undefined,
      confirmed: false,
      packagePage: 0,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
  }

  // Inline field corrections ("name: ...", "phone: ...", "email: ...", "passport: ...", "package: ...")
  const correction = trimmed.match(
    /^(?:actually\s+)?(?:my\s+)?(name|phone|email|passport(?: number)?|package)\s*(?:is|:|=)\s*(.+)$/i,
  );
  if (correction) {
    const rawKey = correction[1].toLowerCase();
    const rawVal = correction[2].trim();
    if (rawKey === "package") {
      if (/^(staff|skip)$/i.test(rawVal)) {
        return mergeCollectedData(session.id, {
          packageId: "staff_assign",
          confirmed: false,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }
      const pkgs = await availablePackages();
      const matched = pkgs.find(
        (p) =>
          p.id === rawVal ||
          p.name.toLowerCase() === rawVal.toLowerCase() ||
          p.name.toLowerCase().includes(rawVal.toLowerCase()),
      );
      if (matched) {
        return mergeCollectedData(session.id, {
          packageId: matched.id,
          confirmed: false,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }
      return mergeCollectedData(session.id, {
        packageId: undefined,
        confirmed: false,
        packagePage: 0,
        quickChoices: undefined,
        lastFeedback: `I couldn't find a package matching "${rawVal}". Please pick from the list below.`,
      });
    }
    const field = (
      {
        name: "fullName",
        phone: "phone",
        email: "email",
        passport: "passportNumber",
        "passport number": "passportNumber",
      } as Record<string, string>
    )[rawKey];
    const patch = reviewFieldsSchema.safeParse({ [field]: rawVal });
    if (!patch.success) {
      return mergeCollectedData(session.id, {
        lastFeedback: `That doesn't look like a valid ${rawKey}. Please try again.`,
      });
    }
    return mergeCollectedData(session.id, {
      ...patch.data,
      confirmed: false,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
  }

  switch (session.currentStep) {
    case "awaiting_name": {
      if (!reviewFieldsSchema.safeParse({ fullName: trimmed }).success) {
        return mergeCollectedData(session.id, {
          lastFeedback: "Please enter the pilgrim's full name (at least 2 letters), or send a photo of the passport data page.",
        });
      }
      return mergeCollectedData(session.id, {
        fullName: trimmed,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    }

    case "awaiting_contact": {
      if (/^use_my_phone$/i.test(trimmed) && actor.actorRole === "user") {
        const digits = (session.phone || msg.phone || "").replace(/\D/g, "");
        if (digits.length >= 7) {
          return mergeCollectedData(session.id, {
            phone: `+${digits}`,
            quickChoices: undefined,
            lastFeedback: undefined,
          });
        }
      }
      if (!reviewFieldsSchema.safeParse({ phone: trimmed }).success) {
        return mergeCollectedData(session.id, {
          lastFeedback: "That doesn't look like a valid phone number. Please enter 7–15 digits (e.g. 08031234567 or +2348031234567).",
        });
      }
      return mergeCollectedData(session.id, {
        phone: trimmed,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    }

    case "awaiting_package": {
      const data = (session.collectedData as Record<string, unknown>) || {};
      const allPkgs = await availablePackages();
      const totalPages = Math.max(1, Math.ceil(allPkgs.length / PACKAGE_PAGE_SIZE));
      const curPage = Math.max(
        0,
        Math.min(totalPages - 1, Number.isInteger(Number(data.packagePage)) ? Number(data.packagePage) : 0),
      );

      if (/^pkg_next$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          packagePage: Math.min(totalPages - 1, curPage + 1),
          lastFeedback: undefined,
        });
      }
      if (/^pkg_prev$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          packagePage: Math.max(0, curPage - 1),
          lastFeedback: undefined,
        });
      }
      if (/^(0|staff|skip)$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          packageId: "staff_assign",
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }

      // Direct numeric selection fallback (1..5 on current page)
      if (/^[1-9]\d?$/.test(trimmed)) {
        const idx = Number(trimmed) - 1;
        const pagePkgs = allPkgs.slice(curPage * PACKAGE_PAGE_SIZE, (curPage + 1) * PACKAGE_PAGE_SIZE);
        if (idx >= 0 && idx < pagePkgs.length) {
          return mergeCollectedData(session.id, {
            packageId: pagePkgs[idx].id,
            packagePage: undefined,
            quickChoices: undefined,
            lastFeedback: undefined,
          });
        }
      }

      const selected = allPkgs.find(
        (p) => p.id === trimmed || p.name.toLowerCase() === trimmed.toLowerCase(),
      );
      if (selected) {
        return mergeCollectedData(session.id, {
          packageId: selected.id,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }

      return mergeCollectedData(session.id, {
        lastFeedback: "Please reply with a package number from the list (e.g. 1), the package name, or 0 to let staff choose.",
      });
    }

    case "awaiting_confirmation":
      if (/^(yes|confirm|y)$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          confirmed: true,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }
      return session;

    default:
      return session;
  }
}

/* ── Passport Image Handling ──────────────────────────────────────────────── */

async function handlePassportImage(
  session: AiRegistrationSession,
  mediaBase64: string,
  _mediaMimeType: string | undefined,
  channelMessageId: string,
): Promise<AiRegistrationSession> {
  const buffer = Buffer.from(mediaBase64, "base64");
  const mime = imageMime(buffer);
  if (!(await isR2Configured())) throw new Error("Passport storage unavailable");
  const hash = createHash("sha256").update(buffer).digest("hex");

  let r2Key = session.passportImageR2Key ?? "";
  if (await isR2Configured()) {
    r2Key = `passports/ai/${session.channel}/${createHash("sha256").update(channelMessageId).digest("hex")}.image`;
    await uploadToR2(r2Key, buffer, mime);
  }

  let current = await attachPassportImage(session.id, { r2Key, hash });

  current = await mergeCollectedData(session.id, {
    passportExtracted: false,
    manualReview: false,
    confirmed: false,
    quickChoices: undefined,
    lastFeedback: undefined,
  });

  const outcome = await extractPassport(mediaBase64, mime);

  if (!outcome.ok || !outcome.data) {
    await recordAudit(session.id, undefined, "extraction_failed", "system", {
      fallbackTriggered: outcome.fallbackTriggered,
      reason: outcome.fallbackReason ?? outcome.error?.message,
    });
    await db
      .update(aiRegistrationSessionsTable)
      .set({
        extractionResult: null,
        extractionProvider: null,
        fallbackTriggered: outcome.fallbackTriggered,
        fallbackReason: "Providers unavailable",
        extractionAttempts: sql`${aiRegistrationSessionsTable.extractionAttempts} + 1`,
      })
      .where(eq(aiRegistrationSessionsTable.id, session.id));
    return mergeCollectedData(session.id, {
      manualReview: true,
      lastFeedback: "Passport photo received! Our team will verify the details manually.",
    });
  }

  if (outcome.data.isAcceptableQuality === false) {
    const reason =
      outcome.data.rejectionReason?.trim() ||
      "The passport photo wasn't clear enough to read. Please retake it in good lighting with no glare or cropped edges.";
    await recordAudit(session.id, undefined, "extraction_rejected_quality", `ai:${outcome.provider}`, {
      rejectionReason: outcome.data.rejectionReason,
    });
    return mergeCollectedData(current.id, { lastFeedback: reason }, "system");
  }

  current = await recordExtractionResult(session.id, {
    result: outcome.data,
    provider: outcome.provider ?? "manual",
    fallbackTriggered: outcome.fallbackTriggered,
    fallbackReason: outcome.fallbackReason,
  });

  const rawExtracted = extractionFields(outcome.data as unknown as Record<string, unknown>);
  const cleanExtracted: Record<string, unknown> = { lastFeedback: undefined };
  for (const [k, v] of Object.entries(rawExtracted)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    cleanExtracted[k] = typeof v === "string" ? v.trim() : v;
  }

  return mergeCollectedData(current.id, cleanExtracted, "ai");
}

function isReadyForSubmission(session: AiRegistrationSession): boolean {
  if (session.status !== "collecting") return false;
  const missing = (session.missingFields as string[]) ?? [];
  const data = session.collectedData as Record<string, unknown>;
  return missing.length === 0 && Boolean(data.passportExtracted || data.manualReview) && Boolean(data.confirmed);
}

async function finalizeSubmission(session: AiRegistrationSession): Promise<AiRegistrationSession> {
  await transitionStatus(session.id, "ready_for_review");
  const data = (session.collectedData as Record<string, unknown>) || {};

  const duplicate = await detectDuplicate({
    passportImageHash: session.passportImageHash,
    excludeSessionId: session.id,
    passportNumber: data.passportNumber as string | undefined,
    phone: data.phone as string | undefined,
    email: data.email as string | undefined,
    fullName: data.fullName as string | undefined,
    dateOfBirth: data.dateOfBirth as string | undefined,
  });

  await db
    .update(aiRegistrationSessionsTable)
    .set({
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches as any,
      duplicateCheckedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, session.id));

  const cleanData = cleanSnapshotData(data);

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: randomUUID(),
    sessionId: session.id,
    snapshot: {
      ...cleanData,
      packageId: cleanData.packageId === "staff_assign" ? null : cleanData.packageId,
      extractionResult: session.extractionResult,
    },
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "pending_review",
  });

  const reviewers = await db
    .select({ id: profilesTable.id })
    .from(profilesTable)
    .where(inArray(profilesTable.role, ["admin", "super_admin"]));
  if (reviewers.length) {
    await db.insert(notificationsTable).values(
      reviewers.map((profile) => ({
        id: randomUUID(),
        userId: profile.id,
        title: "AI registration awaiting review",
        message: "A channel registration is ready for review.",
        type: "booking" as const,
        link: "/admin/ai-registrations",
      })),
    );
  }
  const updated = await transitionStatus(session.id, "pending_review", "system");
  await recordAudit(session.id, undefined, "submission_created", "system", {
    duplicateStatus: duplicate.status,
  });
  return updated;
}
