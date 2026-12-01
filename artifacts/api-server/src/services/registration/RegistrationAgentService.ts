import { registrationDb as db } from "./database";
import { availablePackages } from "./packages";
import { extractionFields, reviewFieldsSchema } from "./validation";
import { imageMime } from "../channels/media";
import { aiRegistrationSessionsTable, aiRegistrationSubmissionsTable, profilesTable, notificationsTable, type AiRegistrationSession } from "@workspace/db";
import { eq, sql, inArray } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { isR2Configured, uploadToR2 } from "../../lib/r2";
import { extractPassport } from "../passport/PassportExtractionService";
import { detectDuplicate } from "./DuplicateDetectionService";
import { answerCompanyQuestion, isCompanyQuestion } from "./CompanyAssistantService";
import type { NormalizedInboundMessage } from "../channels/ChannelAdapter";
import {
  getOrCreateSession,
  recordMessage,
  mergeCollectedData,
  attachPassportImage,
  recordExtractionResult,
  transitionStatus,
  recordAudit,
} from "./ConversationService";

/** Re-exported so adapters/routes importing from here keep one source of truth. */
export type InboundMessage = NormalizedInboundMessage;

export interface AgentTurnResult {
  session: AiRegistrationSession;
  /** True when this inbound message was a duplicate delivery and was skipped */
  deduped: boolean;
  /** Set when the agent has something to say back to the user on this turn */
  reply?: { text: string; buttons?: Array<{ id: string; label: string }> };
}

/**
 * Single entry point for both WhatsApp and Telegram adapters. Advances the
 * conversation by one turn: records the message, folds in whatever data the
 * message carried (text answer or a passport image), and — once nothing is
 * missing — runs duplicate detection and creates the review submission.
 */
export async function handleInboundMessage(msg: InboundMessage): Promise<AgentTurnResult> {
  let session = await getOrCreateSession(msg.channel, msg.channelUserId);

  const preCmd = msg.text?.trim() ?? "";
  const wantsNewFromSubmitted =
    session.status === "pending_review" &&
    (/^\/?(start|new|single|new registration|register (?:another|1)(?:\s+pilgrim)?)$/i.test(preCmd) ||
      /^\/bulk(?:_custom|\s|$)/i.test(preCmd) ||
      ((msg.type === "image" || msg.type === "document") && Boolean(msg.mediaBase64)));
  if (wantsNewFromSubmitted) {
    session = await getOrCreateSession(msg.channel, msg.channelUserId, true);
  }

  let resumed = false;
  const firstTurn = !session.lastMessageAt;
  if (session.status === "expired") {
    const command = msg.text?.trim().replace(/^\//, "").toLowerCase();
    if (command === "resume") {
      session = await transitionStatus(session.id, "collecting", "user");
      if (!session.passportImageR2Key) session = await mergeCollectedData(session.id, { passportExtracted: false, manualReview: false, confirmed: false });
      resumed = true;
    }
    else if (command === "restart") {
      await transitionStatus(session.id, "cancelled", "user");
      session = await getOrCreateSession(msg.channel, msg.channelUserId);
      resumed = true;
    } else {
      const recorded = await recordMessage({ sessionId: session.id, direction: "inbound", type: msg.type,
        channelMessageId: `${msg.channel}:${msg.channelMessageId}`, body: msg.type === "text" ? msg.text : undefined });
      return { session, deduped: !recorded.created, reply: { text: "Your registration expired. Resume your details or start again?",
      buttons: [{ id: "resume", label: "Resume" }, { id: "restart", label: "Start again" }] } };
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

const HELP_GUIDE_TEXT = [
  "FlyRaudah Registration Guide",
  "",
  "How to register a pilgrim:",
  "1. Send a clear photo of the passport data page (we auto-read the name & passport details!) — or type their full name.",
  "2. Enter the contact phone number.",
  "3. Tap a package (or tap 'Let staff choose').",
  "4. Review the summary and tap 'Yes, submit'.",
  "",
  "Quick commands:",
  "• /new or /start — Start a new pilgrim registration (register as many as you need)",
  "• /bulk 3 — Register a group (2–20 pilgrims)",
  "• /ask — Ask any question about FlyRaudah packages, prices, office, or visas",
  "• /status — See what details you've entered so far",
  "• /cancel — Cancel current draft and start over",
  "• /help — Show this guide anytime",
  "",
  "Tip: You can ask questions about Raudah Travels anytime, or send 'name: ...' / 'phone: ...' to edit details.",
].join("\n");

  if (resumed) return { session, deduped: false, reply: await buildReply(session) };
  const trimmedCmd = msg.text?.trim() ?? "";
  if (/^\/?help$/i.test(trimmedCmd)) {
    return {
      session,
      deduped: false,
      reply: {
        text: HELP_GUIDE_TEXT,
        buttons:
          session.status === "pending_review"
            ? session.channel === "whatsapp"
              ? [
                  { id: "/single", label: "Register 1 Pilgrim" },
                  { id: "/bulk", label: "Group (2-20/Custom)" },
                  { id: "/ask", label: "Ask about FlyRaudah" },
                ]
              : [
                  { id: "/single", label: "👤 Register 1 Pilgrim (Single)" },
                  { id: "/bulk", label: "👥 Register a Group (2–20 / Custom)" },
                  { id: "/ask", label: "💬 Ask about FlyRaudah" },
                ]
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
                ],
      },
    };
  }
  if (/^\/?status$/i.test(trimmedCmd)) {
    const d = (session.collectedData as Record<string, any>) || {};
    const statusLines = [
      "Current Registration Progress:",
      `• Status: ${session.status.replace(/_/g, " ")}`,
      `• Full Name: ${d.fullName || "Not set yet"}`,
      `• Phone: ${d.phone || "Not set yet"}`,
      `• Passport Photo: ${session.passportImageR2Key ? "Uploaded" : "Not uploaded yet"}`,
      `• Passport No.: ${d.passportNumber || "Pending OCR / review"}`,
    ];
    const nextPrompt = await buildReply(session);
    return {
      session,
      deduped: false,
      reply: {
        text: `${statusLines.join("\n")}\n\nNext: ${nextPrompt?.text || "Continue below."}`,
        buttons: nextPrompt?.buttons,
      },
    };
  }
  if (session.status === "pending_review") {
    if ((msg.type === "text" || msg.type === "button") && isCompanyQuestion(trimmedCmd, session.currentStep, session.status)) {
      const answer = await answerCompanyQuestion(trimmedCmd);
      return {
        session,
        deduped: false,
        reply: {
          text: answer,
          buttons: [
            { id: "/new", label: "Register another pilgrim" },
            { id: "/bulk", label: "Register a group (2–20)" },
          ],
        },
      };
    }
    return { session, deduped: false, reply: await buildReply(session) };
  }
  const activeData = (session.collectedData as Record<string, any>) || {};
  const hasStartedCurrent = Boolean(
    activeData.fullName || activeData.phone || session.passportImageR2Key || activeData.bulkId,
  );

  // Explicit single-pilgrim selection (/single or "1 pilgrim")
  if (/^\/?(single|1\s*pilgrim)$/i.test(trimmedCmd)) {
    if (activeData.bulkId && (activeData.fullName || session.passportImageR2Key || Number(activeData.bulkIndex) > 1)) {
      return {
        session,
        deduped: false,
        reply: {
          text: "You already have a group registration in progress. Finish this pilgrim or tap Cancel below to switch to single registration.",
          buttons: [{ id: "/cancel", label: "Cancel & restart" }],
        },
      };
    }
    if (activeData.awaitingBulkCount || activeData.bulkId) {
      session = await mergeCollectedData(session.id, {
        awaitingBulkCount: false,
        bulkId: undefined,
        bulkSize: undefined,
        bulkIndex: undefined,
      });
    }
    return {
      session,
      deduped: false,
      reply: {
        text: [
          "Single Pilgrim Registration — Step 1 of 4",
          "",
          "Send a clear photo of the passport data page right now (we'll read the name & details automatically!) — OR type the pilgrim's full name.",
        ].join("\n"),
      },
    };
  }

  // Custom group count prompt (/bulk_custom)
  if (/^\/?bulk_custom$/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      return {
        session,
        deduped: false,
        reply: {
          text: "Finish this pilgrim or send /cancel before starting a group registration.",
          buttons: [{ id: "/cancel", label: "Cancel & start fresh" }],
        },
      };
    }
    session = await mergeCollectedData(session.id, { awaitingBulkCount: true });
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
      },
    };
  }

  // Bulk menu & preset/inline counts (/bulk, /bulk 2, /bulk 3, /bulk 5, /bulk <n>)
  if (/^\/bulk(?:\s|$)/i.test(trimmedCmd)) {
    const match = trimmedCmd.match(/^\/bulk\s+(\d+)$/i);
    const count = Number(match?.[1]);
    if (!Number.isInteger(count) || count < 2 || count > 20) {
      if (!hasStartedCurrent) {
        session = await mergeCollectedData(session.id, { awaitingBulkCount: true });
      }
      return {
        session,
        deduped: false,
        reply: {
          text: [
            "How many pilgrims would you like to register?",
            "",
            "Choose an option below, tap Custom Number, or simply type any number from 2 to 20 (e.g. 4 or 10).",
          ].join("\n"),
          buttons:
            session.channel === "whatsapp"
              ? [
                  { id: "/single", label: "1 Pilgrim (Single)" },
                  { id: "/bulk 2", label: "2 Pilgrims" },
                  { id: "/bulk_custom", label: "Custom Number (2-20)" },
                ]
              : [
                  { id: "/single", label: "👤 1 Pilgrim (Single)" },
                  { id: "/bulk 2", label: "2 Pilgrims" },
                  { id: "/bulk 3", label: "3 Pilgrims" },
                  { id: "/bulk 5", label: "5 Pilgrims" },
                  { id: "/bulk_custom", label: "✏️ Custom Number (2–20)" },
                ],
        },
      };
    }
    if (hasStartedCurrent) {
      return {
        session,
        deduped: false,
        reply: { text: "Finish this pilgrim or send /cancel before starting a bulk registration." },
      };
    }
    session = await mergeCollectedData(session.id, {
      awaitingBulkCount: false,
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

  if (firstTurn && /^(hi|hello|hey|\/start)$/i.test(trimmedCmd)) {
    return { session, deduped: false, reply: await buildReply(session, true) };
  }
  if (/^\/?(start|new|new registration|register (?:another|1)(?:\s+pilgrim)?)$/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      const nextPrompt = await buildReply(session);
      return {
        session,
        deduped: false,
        reply: {
          text: `You already have a registration in progress${activeData.fullName ? ` (${activeData.fullName})` : ""}.\n\n${nextPrompt?.text || "Continue below, or tap Cancel to start a new one."}`,
          buttons: [
            ...(nextPrompt?.buttons || []),
            { id: "/cancel", label: "Cancel & start fresh" },
          ],
        },
      };
    }
    if (activeData.awaitingBulkCount) {
      session = await mergeCollectedData(session.id, { awaitingBulkCount: false });
    }
    return { session, deduped: false, reply: await buildReply(session, true) };
  }
  if (/^\/?cancel$/i.test(trimmedCmd)) {
    session = await transitionStatus(session.id, "cancelled", "user");
    return {
      session,
      deduped: false,
      reply: {
        text: "Registration cancelled. Tap below or send /start whenever you're ready to begin again.",
        buttons: [
          { id: "/single", label: "👤 Register 1 Pilgrim" },
          { id: "/bulk", label: "👥 Register a Group (2–20)" },
        ],
      },
    };
  }

  let current = session;

  if ((msg.type === "image" || msg.type === "document") && msg.mediaBase64) {
    if ((current.collectedData as Record<string, any>)?.awaitingBulkCount) {
      current = await mergeCollectedData(current.id, { awaitingBulkCount: false });
    }
    current = await handlePassportImage(current, msg.mediaBase64, msg.mediaMimeType, msg.channelMessageId);
  } else if ((msg.type === "text" || msg.type === "button") && msg.text) {
    const curData = (current.collectedData as Record<string, any>) || {};
    // Handle numeric group size input when user opened Custom / Group count
    if (curData.awaitingBulkCount && !hasStartedCurrent) {
      const numMatch = trimmedCmd.match(/^(\d{1,3})(?:\s*pilgrims?)?$/i);
      if (numMatch) {
        const count = Number(numMatch[1]);
        if (count === 1) {
          current = await mergeCollectedData(current.id, { awaitingBulkCount: false });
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
            awaitingBulkCount: false,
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
          },
        };
      }
      // If user asks a company question instead, answer it without losing awaitingBulkCount
      if (!isCompanyQuestion(trimmedCmd, current.currentStep, current.status)) {
        current = await mergeCollectedData(current.id, { awaitingBulkCount: false });
      }
    }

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
        const nextPrompt = await buildReply(current);
        return {
          session: current,
          deduped: false,
          reply: {
            text: nextPrompt?.text ? `${answer}\n\n—\nTo continue your registration:\n${nextPrompt.text}` : answer,
            buttons: nextPrompt?.buttons,
          },
        };
      }
      return {
        session: current,
        deduped: false,
        reply: {
          text: answer,
          buttons:
            current.channel === "whatsapp"
              ? [
                  { id: "/single", label: "1 Pilgrim (Single)" },
                  { id: "/bulk", label: "Group (2-20/Custom)" },
                ]
              : [
                  { id: "/single", label: "👤 Register 1 Pilgrim (Single)" },
                  { id: "/bulk", label: "👥 Register a Group (2–20)" },
                ],
        },
      };
    }
    current = await handleTextAnswer(current, msg.text);
  }

  if (isReadyForSubmission(current)) {
    current = await finalizeSubmission(current);
    const data = current.collectedData as Record<string, any>;
    if (data.bulkId && data.bulkIndex < data.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, { bulkId: data.bulkId, bulkSize: data.bulkSize, bulkIndex: data.bulkIndex + 1,
        phone: data.phone, packageId: data.packageId });
      return { session: nextSession, deduped: false, reply: { text: `Pilgrim ${data.bulkIndex} submitted for review. Pilgrim ${data.bulkIndex + 1} of ${data.bulkSize}: what's their full name? Send a separate passport photo for this pilgrim.` } };
    }
  }

  return { session: current, deduped: false, reply: await buildReply(current) };
}

/** Picks the next prompt to send back to the user based on where the session landed. */
async function buildReply(session: AiRegistrationSession, showWelcomeGuide = false): Promise<AgentTurnResult["reply"]> {
  if (session.status === "pending_review") {
    const data = session.collectedData as Record<string, any>;
    return {
      text: data.bulkId
        ? `All ${data.bulkSize} pilgrims have been submitted for separate staff review. We'll send each outcome here.\n\nWant to register another pilgrim or ask a question? Tap below anytime.`
        : "Submitted! Your registration is now with our staff for quick review. We'll message you here once it's approved.\n\nNeed to register another pilgrim or ask about FlyRaudah? Tap a button below or send a new passport photo anytime.",
      buttons:
        session.channel === "whatsapp"
          ? [
              { id: "/single", label: "Register 1 Pilgrim" },
              { id: "/bulk", label: "Group (2-20/Custom)" },
              { id: "/ask", label: "Ask about FlyRaudah" },
            ]
          : [
              { id: "/single", label: "👤 Register 1 Pilgrim (Single)" },
              { id: "/bulk", label: "👥 Register a Group (2–20 / Custom)" },
              { id: "/ask", label: "💬 Ask about FlyRaudah" },
            ],
    };
  }
  const data = (session.collectedData as Record<string, any>) || {};
  const bulkTag = data.bulkId ? ` (Pilgrim ${data.bulkIndex} of ${data.bulkSize})` : "";
  switch (session.currentStep) {
    case "awaiting_name":
      if (showWelcomeGuide && !data.bulkId) {
        return {
          text: [
            "Welcome to FlyRaudah Pilgrim Registration!",
            "",
            "Choose an option below — or simply send a clear photo of the passport data page (or type a full name) right now to start for 1 pilgrim.",
            "",
            "Commands: /new · /bulk · /ask · /status · /help",
          ].join("\n"),
          buttons:
            session.channel === "whatsapp"
              ? [
                  { id: "/single", label: "1 Pilgrim (Single)" },
                  { id: "/bulk", label: "Group (2-20/Custom)" },
                  { id: "/ask", label: "Ask about FlyRaudah" },
                ]
              : [
                  { id: "/single", label: "👤 1 Pilgrim (Single Registration)" },
                  { id: "/bulk", label: "👥 Group / Family (2–20 or Custom)" },
                  { id: "/ask", label: "💬 Ask about FlyRaudah" },
                  { id: "/help", label: "ℹ️ How it works / Help" },
                ],
        };
      }
      return { text: `Step 1 of 4${bulkTag} — Send a clear photo of the passport data page OR type the pilgrim's full name.` };
    case "awaiting_contact":
      return {
        text: `Step 2 of 4${bulkTag}${data.fullName ? ` (${data.fullName})` : ""} — What is the best phone number to reach them on? (e.g. 08031234567)`,
      };
    case "awaiting_package": {
      const maxPackages = session.channel === "whatsapp" ? 2 : 5;
      const options = (await availablePackages()).slice(0, maxPackages);
      const formatPrice = (p: string | number | null | undefined) => {
        const n = Number(p || 0);
        return Number.isFinite(n) && n > 0 ? `₦${n.toLocaleString("en-NG")}` : "Price on request";
      };
      const priceList = options.map((p, idx) => `${idx + 1}. ${p.name} — ${formatPrice(p.price)}`).join("\n");
      return {
        text: `Step 3 of 4${bulkTag} — Choose a package below (or let our staff assign one):\n\n${priceList}`,
        buttons: [
          ...options.map((p) => ({
            id: p.id,
            label: session.channel === "whatsapp"
              ? p.name.slice(0, 20)
              : `${p.name.slice(0, 24)} (${formatPrice(p.price)})`,
          })),
          { id: "staff", label: "Let staff choose package" },
        ],
      };
    }
    case "awaiting_passport_image":
      return {
        text: `Step 4 of 4${bulkTag} — Please send a clear photo of the passport's data page (avoid glare or cropped edges).`,
      };
    case "awaiting_confirmation": {
      const summary = [
        `Final Check${bulkTag} — Please review and confirm:`,
        `• Name: ${data.fullName || "—"}`,
        `• Phone: ${data.phone || "—"}`,
        ...(data.passportNumber ? [`• Passport No.: ${data.passportNumber}`] : []),
        "",
        "Tap 'Yes, submit' if correct, or send 'name: ...' / 'phone: ...' to edit.",
      ].join("\n");
      return {
        text: summary,
        buttons: [
          { id: "confirm", label: "Yes, submit registration" },
          { id: "/cancel", label: "Cancel & start over" },
        ],
      };
    }
    default:
      return undefined;
  }
}

/** Very small heuristic step router — the step tells us what field a plain-text reply fills. */
async function handleTextAnswer(
  session: AiRegistrationSession,
  text: string,
): Promise<AiRegistrationSession> {
  const trimmed = text.trim();
  if (!trimmed) return session;

  const correction = trimmed.match(/^(?:actually\s+)?(?:my\s+)?(name|phone|email|passport(?: number)?)\s*(?:is|:|=)\s*(.+)$/i);
  if (correction) {
    const field = ({ name: "fullName", phone: "phone", email: "email", passport: "passportNumber", "passport number": "passportNumber" } as Record<string, string>)[correction[1].toLowerCase()];
    const patch = reviewFieldsSchema.safeParse({ [field]: correction[2] });
    if (!patch.success) return session;
    return mergeCollectedData(session.id, { ...patch.data, confirmed: false });
  }
  switch (session.currentStep) {
    case "awaiting_name":
      if (!reviewFieldsSchema.safeParse({ fullName: trimmed }).success) return session;
      return mergeCollectedData(session.id, { fullName: trimmed });
    case "awaiting_contact":
      if (!reviewFieldsSchema.safeParse({ phone: trimmed }).success) return session;
      return mergeCollectedData(session.id, { phone: trimmed });
    case "awaiting_package": {
      if (/^(staff|skip)$/i.test(trimmed)) return mergeCollectedData(session.id, { packageId: "staff_assign" });
      const selected = (await availablePackages()).find((p) => p.id === trimmed || p.name.toLowerCase() === trimmed.toLowerCase());
      return selected ? mergeCollectedData(session.id, { packageId: selected.id }) : session;
    }
    case "awaiting_confirmation":
      if (/^(yes|confirm|y)$/i.test(trimmed)) {
        return mergeCollectedData(session.id, { confirmed: true });
      }
      return session;
    default:
      // Treat as a correction to an already-collected field set by the caller's UI/button flow.
      return session;
  }
}

async function handlePassportImage(
  session: AiRegistrationSession,
  mediaBase64: string,
  mediaMimeType: string | undefined,
  channelMessageId: string,
): Promise<AiRegistrationSession> {
  const buffer = Buffer.from(mediaBase64, "base64");
  const mime = imageMime(buffer);
  if (!await isR2Configured()) throw new Error("Passport storage unavailable");
  const hash = createHash("sha256").update(buffer).digest("hex");

  let r2Key = session.passportImageR2Key ?? "";
  if (await isR2Configured()) {
    r2Key = `passports/ai/${session.channel}/${createHash("sha256").update(channelMessageId).digest("hex")}.image`;
    await uploadToR2(r2Key, buffer, mime);
  }

  let current = await attachPassportImage(session.id, { r2Key, hash });

  current = await mergeCollectedData(session.id, { passportExtracted: false, manualReview: false, confirmed: false });
  const outcome = await extractPassport(mediaBase64, mime);

  if (!outcome.ok || !outcome.data) {
    await recordAudit(session.id, undefined, "extraction_failed", "system", {
      fallbackTriggered: outcome.fallbackTriggered,
      reason: outcome.fallbackReason ?? outcome.error?.message,
    });
    await db.update(aiRegistrationSessionsTable).set({ extractionResult: null, extractionProvider: null,
      fallbackTriggered: outcome.fallbackTriggered, fallbackReason: "Providers unavailable",
      extractionAttempts: sql`${aiRegistrationSessionsTable.extractionAttempts} + 1` }).where(eq(aiRegistrationSessionsTable.id, session.id));
    return mergeCollectedData(session.id, { manualReview: true });
  }

  if (outcome.data.isAcceptableQuality === false) {
    await recordAudit(session.id, undefined, "extraction_rejected_quality", `ai:${outcome.provider}`, {
      rejectionReason: outcome.data.rejectionReason,
    });
    return current;
  }

  current = await recordExtractionResult(session.id, {
    result: outcome.data,
    provider: outcome.provider ?? "manual",
    fallbackTriggered: outcome.fallbackTriggered,
    fallbackReason: outcome.fallbackReason,
  });

  return mergeCollectedData(current.id, extractionFields(outcome.data as unknown as Record<string, unknown>), "ai");
}

function isReadyForSubmission(session: AiRegistrationSession): boolean {
  if (session.status !== "collecting") return false;
  const missing = (session.missingFields as string[]) ?? [];
  const data = session.collectedData as Record<string, unknown>;
  return missing.length === 0 && Boolean(data.passportExtracted || data.manualReview) && Boolean(data.confirmed);
}

async function finalizeSubmission(session: AiRegistrationSession): Promise<AiRegistrationSession> {
  await transitionStatus(session.id, "ready_for_review");
  const data = session.collectedData as Record<string, unknown>;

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

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: randomUUID(),
    sessionId: session.id,
    snapshot: { ...data, packageId: data.packageId === "staff_assign" ? null : data.packageId, extractionResult: session.extractionResult },
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "pending_review",
  });

  const reviewers = await db.select({ id: profilesTable.id }).from(profilesTable).where(inArray(profilesTable.role, ["admin", "super_admin"]));
  if (reviewers.length) await db.insert(notificationsTable).values(reviewers.map((profile) => ({ id: randomUUID(), userId: profile.id,
    title: "AI registration awaiting review", message: "A channel registration is ready for review.", type: "booking" as const, link: "/admin/ai-registrations" })));
  const updated = await transitionStatus(session.id, "pending_review", "system");
  await recordAudit(session.id, undefined, "submission_created", "system", { duplicateStatus: duplicate.status });
  return updated;
}
