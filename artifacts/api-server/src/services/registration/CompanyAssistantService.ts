import { registrationDb as db } from "./database";
import { getRegistrationConfig } from "./config";
import { availablePackages } from "./packages";
import { getSpecialRequestAddons, type SpecialRequestAddonConfig } from "../specialRequests";
import { roomPrices } from "../roomUpgradePricing";
import { siteSettingsTable } from "@workspace/db";
import { inArray } from "drizzle-orm";
import { Mistral } from "@mistralai/mistralai";

interface LiveCompanyContext {
  phone: string;
  whatsapp: string;
  email: string;
  address: string;
  website: string;
  instagram: string;
  facebook: string;
  whatsappChannel: string;
  packages: Array<{ id: string; name: string; type?: string; price: string | number | null }>;
  specialRequestAddons: SpecialRequestAddonConfig[];
}

function cleanKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^"+|"+$/g, "").trim();
  return cleaned || null;
}

function formatNaira(price: string | number | null | undefined): string {
  const n = Number(price || 0);
  return Number.isFinite(n) && n > 0 ? `₦${n.toLocaleString("en-NG")}` : "Price on request";
}

const QUESTION_OPENER_RE =
  /^(what|where|when|who|why|how|which|can i|can you|could you|do you|does|is there|are there|tell me|explain|give me info|i want to know|i have a question|about)\b/i;

const COMPANY_TOPIC_RE =
  /\b(prices?|pricing|costs?|how much|packages?|umrah|hajj|visas?|offices?|address|locations?|branch(?:es)?|kano|abuja|lagos|contacts?|phone number|whatsapp|email|website|payments?|paystack|banks?|transfers?|installments?|refunds?|policy|requirements?|documents?|about raudah|about flyraudah|raudah travels|flyraudah|company|agents?|commissions?|airlines?|flights?|hotels?|makkah|madinah|mecca|medina|departures?|schedules?|support|customer care|services?|speed\s*train|room\s*upgrade)\b/i;

/**
 * Determines whether an inbound text message is a question/enquiry about
 * Raudah Travels & Tours (packages, pricing, office, payments, visas, etc.)
 * rather than an answer to the current registration step.
 */
export function isCompanyQuestion(
  rawText: string,
  currentStep: string,
  sessionStatus: string,
): boolean {
  const text = rawText.trim();
  if (!text) return false;

  // Explicit /ask command always triggers the company agent
  if (/^\/?ask(?:\s|$)/i.test(text)) return true;

  // Never hijack explicit zero-arg bot commands or confirmation/selection keywords
  if (/^\/?(start|new|single|bulk_custom|status|cancel|help|help_human|resume|restart|confirm|yes|no|y|staff|skip|back|direct|approvals|unlink|logout|whoami|my|recent|instant_book|agent_instant_book|use_my_phone|pkg_next|pkg_prev|agent_next|agent_prev|menu|human|bot|resume_bot|special|special_req|sr_done|sr_clear)$/i.test(text)) {
    return false;
  }
  // Never hijack slash-prefixed commands or argument-taking commands with structured arguments
  if (/^\/(start|new|single|bulk|bulk_custom|status|cancel|help|help_human|resume|restart|confirm|yes|no|y|staff|skip|back|agent|for_agent|direct|pay_wallet|pay_my_wallet|approve_wallet|decline_wallet|revoke_wallet|request_wallet|pay_link|approvals|link|unlink|logout|whoami|my|recent|instant_book|agent_instant_book|use_my_phone|pkg_next|pkg_prev|agent_next|agent_prev|menu|human|bot|resume_bot|special)(?:\s|$)/i.test(text)) {
    return false;
  }
  if (/^(?:bulk|for_agent|agent|pay_wallet|pay_my_wallet|approve_wallet|decline_wallet|revoke_wallet|request_wallet|pay_link|link)$/i.test(text)) {
    return false;
  }
  if (/^(?:bulk\s+\d{1,2}|(?:agent|for_agent)\s+[A-Z0-9_-]{2,40}|link\s+LINK-[A-Z0-9]{4,12}|(?:pay_wallet|pay_my_wallet|approve_wallet|decline_wallet|revoke_wallet|request_wallet|pay_link)\s+RDH-[A-Z0-9]{4,20}(?:\s+(?:15m|1h|6h|24h))?)$/i.test(text)) {
    return false;
  }
  // Never hijack slash-prefixed desk/department commands (keep plain questions like "visa requirements?" working)
  if (/^\/(support|booking|find|visa|passport|handoff|note)\b/i.test(text)) {
    return false;
  }
  // Never hijack explicit human-assistance phrases or bare booking references / ref-targeted dept commands
  if (/^(?:talk to human|speak to staff|need human help)$/i.test(text)) {
    return false;
  }
  if (/^RDH-[A-Z0-9]{4,20}$/i.test(text)) {
    return false;
  }
  if (/^(?:booking|visa|passport|handoff|note)\s+RDH-[A-Z0-9]{4,20}(?:\s|$)/i.test(text)) {
    return false;
  }
  // Never hijack structured chat callback action IDs (Paystack / Wallet / Agent / Booking Hub / Special Requests)
  if (/^(?:pay_paystack|req_wallet|wa_app|wa_dec|pay_wal|select_agent|agent_pay_paystack|agent_pay_wallet|bk_open|bk_visa|bk_visa_set|bk_pass|bk_pass_set|bk_handoff|bk_ho_set|bk_note|sr_toggle):[A-Za-z0-9_:-]+$/i.test(text)) {
    return false;
  }
  // Never hijack portal link codes or package deep links
  if (/^(LINK-[A-Z0-9]{4,12}|register\s+pkg_[A-Za-z0-9_-]+)$/i.test(text)) {
    return false;
  }
  // Never hijack field correction syntax ("name: ...", "phone: ...", "package: ...", "agent: ...", "request: ...", etc.)
  if (/^(?:actually\s+)?(?:my\s+)?(name|phone|email|passport(?: number)?|package|agent|special(?:\s+requests?)?|requests?)\s*(?:is|:|=)\s*[\s\S]+$/i.test(text)) {
    return false;
  }
  if (/^(?:add|edit|change)\s+(name|phone|email|passport|package|agent|special(?:\s+requests?)?|requests?)\b/i.test(text)) {
    return false;
  }
  if (/^special\s+requests?$/i.test(text)) {
    return false;
  }
  // Never hijack a phone number when awaiting contact
  if (currentStep === "awaiting_contact" && /^\+?[\d\s()-]{7,25}$/.test(text)) {
    return false;
  }
  // In pending_review, any non-command question or company topic is answered directly
  if (sessionStatus === "pending_review") {
    return text.includes("?") || QUESTION_OPENER_RE.test(text) || COMPANY_TOPIC_RE.test(text);
  }
  // When awaiting a pilgrim's name, do not let bare location/topic words (e.g. "Musa Kano",
  // "Ibrahim Abuja", "Aisha Lagos") hijack the name unless phrased as a question.
  if (currentStep === "awaiting_name") {
    return text.includes("?") || QUESTION_OPENER_RE.test(text);
  }

  return text.includes("?") || QUESTION_OPENER_RE.test(text) || COMPANY_TOPIC_RE.test(text);
}

async function loadCompanyContext(): Promise<LiveCompanyContext> {
  const [settingsRows, pkgs, specialAddons] = await Promise.all([
    db.query.siteSettingsTable
      .findMany({
        where: inArray(siteSettingsTable.key, ["contact_info", "social_links"]),
      })
      .catch(() => []),
    availablePackages().catch(() => []),
    getSpecialRequestAddons(db).catch((): SpecialRequestAddonConfig[] => []),
  ]);

  const map = Object.fromEntries(settingsRows.map((r) => [r.key, r.value as Record<string, any>]));
  const contact = map.contact_info || {};
  const social = map.social_links || {};

  return {
    phone: String(contact.phone || "").trim(),
    whatsapp: String(contact.whatsapp || "").trim(),
    email: String(contact.email || "").trim(),
    address: String(contact.address || "").trim(),
    website: (process.env.APP_URL || "https://flyraudah.com.ng").replace(/\/+$/, ""),
    instagram: String(social.instagram || "").trim(),
    facebook: String(social.facebook || "").trim(),
    whatsappChannel: String(social.whatsapp_url || "").trim(),
    packages: pkgs,
    specialRequestAddons: specialAddons.filter((a) => a.enabled),
  };
}

function formatSpecialAddonContextLine(addon: SpecialRequestAddonConfig): string {
  if (addon.id === "two_person_room") {
    return `- ${addon.name}: Standard room is 4 people/room (included). Upgrading to a 2-person room is ${formatNaira(roomPrices.luxury)} on Luxury packages, ${formatNaira(roomPrices.economy)} on Economy packages, or ${formatNaira(addon.price)} on other packages (per pilgrim; only for packages with accommodation).`;
  }
  return addon.price > 0
    ? `- ${addon.name}: +${formatNaira(addon.price)} per pilgrim${addon.description ? ` — ${addon.description}` : ""}`
    : `- ${addon.name}: Included${addon.description ? ` — ${addon.description}` : ""}`;
}

function buildContextPrompt(ctx: LiveCompanyContext): string {
  const pkgLines = ctx.packages.length
    ? ctx.packages.map((p) => `- ${p.name}${p.type ? ` (${p.type.toUpperCase()})` : ""}: ${formatNaira(p.price)}`).join("\n")
    : "- Packages are currently being updated (contact our office or tap 'Let staff choose package').";
  const addonLines = ctx.specialRequestAddons.length
    ? ctx.specialRequestAddons.map(formatSpecialAddonContextLine).join("\n")
    : "- Pilgrims can add optional notes (wheelchair, dietary, medical needs) during registration.";

  return [
    "You are the friendly, knowledgeable customer service agent for Raudah Travels & Tours (FlyRaudah) — a trusted Nigerian Hajj, Umrah, and travel agency.",
    "",
    "LIVE COMPANY INFORMATION (use ONLY these verified facts; never invent prices, addresses, or phone numbers):",
    `- Company: Raudah Travels & Tours (FlyRaudah)`,
    `- Website: ${ctx.website}`,
    ...(ctx.address ? [`- Office Address: ${ctx.address}`] : []),
    ...(ctx.phone ? [`- Phone: ${ctx.phone}`] : []),
    ...(ctx.whatsapp ? [`- WhatsApp: ${ctx.whatsapp}`] : []),
    ...(ctx.email ? [`- Email: ${ctx.email}`] : []),
    "",
    "CURRENT ACTIVE PACKAGES:",
    pkgLines,
    "",
    "OPTIONAL SPECIAL REQUESTS & UPGRADES:",
    addonLines,
    "- Pilgrims can add optional upgrades or special notes (wheelchair, dietary, medical needs) at the Final Check screen or anytime by sending /special.",
    "",
    "REGISTRATION & PAYMENT PROCESS:",
    "- Pilgrims or agents can register directly in this chat by sending a clear photo of the passport data page (or typing /start or /new for a new pilgrim, or /bulk 3 for a group of 2–20 pilgrims).",
    "- Once staff reviews and approves the registration, a secure Paystack payment button is sent right here in chat (supporting Card, Bank Transfer, and USSD), and payment confirmation arrives automatically.",
    "- Standard Hajj/Umrah travel requirements: valid international passport (at least 6 months validity from travel date), passport photograph (we auto-crop from the passport page), and contact phone number.",
    "",
    "STYLE GUIDELINES:",
    "- Reply warmly and professionally like a real travel agent (short, clear, helpful — 3 to 8 lines max).",
    "- Use plain text (no markdown tables or code blocks) so it reads cleanly in Telegram and WhatsApp.",
    "- If the user asks something specific you don't have exact live data for (like custom flight dates or bespoke quotes), politely share the office phone/WhatsApp so our staff can assist directly.",
  ].join("\n");
}

function buildFallbackReply(question: string, ctx: LiveCompanyContext): string {
  const q = question.toLowerCase();

  const contactBlock = [
    ...(ctx.address ? [`📍 Office: ${ctx.address}`] : []),
    ...(ctx.phone ? [`📞 Phone: ${ctx.phone}`] : []),
    ...(ctx.whatsapp ? [`💬 WhatsApp: ${ctx.whatsapp}`] : []),
    ...(ctx.email ? [`✉️ Email: ${ctx.email}`] : []),
    `🌐 Website: ${ctx.website}`,
  ].join("\n");

  // 1a. Special requests / Room upgrades / Speed train
  if (/\b(2[- ]?person|two[- ]?person|double room|room upgrade|speed train|haramain|wheelchair|dietary|special request|upgrade)\b/i.test(q)) {
    const addonSummary = ctx.specialRequestAddons.length
      ? ctx.specialRequestAddons.map(formatSpecialAddonContextLine).join("\n")
      : "• You can add any optional note (wheelchair access, dietary, medical needs) during registration.";
    return [
      "Here are our optional Special Requests & Upgrades at Raudah Travels & Tours (FlyRaudah):",
      "",
      addonSummary,
      "",
      "You can add any upgrade or note right from the Final Check screen (or send /special anytime while registering).",
    ].join("\n");
  }

  // 1. Packages / Pricing / Hajj / Umrah
  if (/\b(price|prices|pricing|cost|how much|package|packages|umrah|hajj|schedule|departure)\b/i.test(q)) {
    const pkgList = ctx.packages.length
      ? ctx.packages.map((p, i) => `${i + 1}. ${p.name}${p.type ? ` (${p.type.toUpperCase()})` : ""} — ${formatNaira(p.price)}`).join("\n")
      : "Our latest packages are being updated — please contact our office for current rates.";
    return [
      "Here are our currently available packages at Raudah Travels & Tours (FlyRaudah):",
      "",
      pkgList,
      "",
      "You can register right here by sending a passport photo (or tapping 'Register a pilgrim' below), or reach us for custom dates:",
      ...(ctx.phone ? [`📞 ${ctx.phone}`] : []),
    ].join("\n");
  }

  // 2. Office / Address / Location / Contact
  if (/\b(office|address|location|branch|where|contact|phone|whatsapp|email|website|reach|call|support)\b/i.test(q)) {
    return [
      "Here is how to reach Raudah Travels & Tours (FlyRaudah):",
      "",
      contactBlock,
      "",
      "Our team is always happy to assist with Hajj, Umrah, visas, and flight bookings!",
    ].join("\n");
  }

  // 3. Payment / Paystack / Bank / Installments
  if (/\b(payments?|pay|paying|paystack|banks?|transfers?|installments?|refunds?|accounts?)\b/i.test(q)) {
    return [
      "Payment with FlyRaudah is fast and secure:",
      "",
      "• Once you submit a registration here and our staff approves it, we send a secure Paystack payment button directly in this chat (supports Card, Bank Transfer & USSD).",
      "• Your payment is confirmed automatically and your receipt is sent straight to your chat.",
      "• For bank transfers, installments, or office payments, please reach our accounts team:",
      ...(ctx.phone ? [`📞 ${ctx.phone}`] : []),
    ].join("\n");
  }

  // 4. Visa / Passport / Requirements / Documents
  if (/\b(visa|passport|requirements?|documents?|need|needed|process|how to register|how does it work)\b/i.test(q)) {
    return [
      "To register for Hajj or Umrah with FlyRaudah, you only need:",
      "",
      "1. A valid international passport (at least 6 months validity).",
      "2. Contact phone number (email is optional).",
      "3. Choice of package (or let our staff advise you).",
      "",
      "Just send a clear photo of the passport data page right here — we auto-extract the details, auto-crop the passport photo, and handle visa processing once your booking is confirmed!",
    ].join("\n");
  }

  // 5. Group / Bulk / Agent enquiries
  if (/\b(group|family|bulk|agent|commission|multiple)\b/i.test(q)) {
    return [
      "Yes! We support both family/group bookings and travel agents:",
      "",
      "• Register a group of 2–20 pilgrims together using /bulk (e.g. /bulk 4).",
      "• Register as many individual pilgrims as you need — just tap 'Register another pilgrim' or send /new anytime.",
      `• For agent onboarding and commissions, visit ${ctx.website} or contact us at ${ctx.phone || ctx.email || ctx.website}.`,
    ].join("\n");
  }

  // 6. General company introduction
  const pkgSummary = ctx.packages.length
    ? `\n\nActive packages:\n${ctx.packages.slice(0, 4).map((p) => `• ${p.name} — ${formatNaira(p.price)}`).join("\n")}`
    : "";

  return [
    "Assalamu Alaikum! Welcome to Raudah Travels & Tours (FlyRaudah) — Nigeria's trusted Hajj, Umrah, and travel agency.",
    "",
    "We handle Hajj & Umrah packages, visa processing, flights, accommodation in Makkah & Madinah, and fast pilgrim registration right here in chat." + pkgSummary,
    "",
    contactBlock,
  ].join("\n");
}

async function tryAiReply(question: string, ctx: LiveCompanyContext): Promise<string | null> {
  const [regCfg, legacyRows] = await Promise.all([
    getRegistrationConfig().catch(() => null),
    db.query.siteSettingsTable
      .findMany({ where: inArray(siteSettingsTable.key, ["gemini_api_key", "mistral_api_key"]) })
      .catch(() => []),
  ]);
  const legacy = Object.fromEntries(legacyRows.map((r) => [r.key, r.value]));
  const geminiKey = cleanKey(regCfg?.geminiKey) || cleanKey(legacy.gemini_api_key);
  const mistralKey = cleanKey(regCfg?.mistralKey) || cleanKey(legacy.mistral_api_key);
  const systemPrompt = buildContextPrompt(ctx);

  if (geminiKey) {
    try {
      const model = regCfg?.geminiModel || "gemini-2.5-flash";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
          signal: AbortSignal.timeout(12000),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: question }] }],
            generationConfig: { temperature: 0.3, maxOutputTokens: 450 },
          }),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim();
        if (text) return text;
      }
    } catch {
      // fall through to Mistral or live-data fallback
    }
  }

  if (mistralKey) {
    try {
      const client = new Mistral({ apiKey: mistralKey, timeoutMs: 12000 });
      const res = await client.chat.complete({
        model: regCfg?.mistralModel || "mistral-small-latest",
        temperature: 0.3,
        maxTokens: 450,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: question },
        ],
      });
      const raw = res.choices?.[0]?.message?.content ?? "";
      const text = (
        typeof raw === "string"
          ? raw
          : Array.isArray(raw)
            ? raw.map((part: any) => (typeof part?.text === "string" ? part.text : "")).join("")
            : ""
      ).trim();
      if (text) return text;
    } catch {
      // fall through to live-data fallback
    }
  }

  return null;
}

/**
 * Answers a company / travel question like a live FlyRaudah customer service agent.
 * Uses Gemini/Mistral grounded in live Neon DB data when available, and gracefully
 * falls back to accurate live-DB responses if AI credits are unavailable.
 */
export async function answerCompanyQuestion(rawQuestion: string): Promise<string> {
  const cleaned = rawQuestion.trim().replace(/^\/?ask\s*/i, "").trim();
  const ctx = await loadCompanyContext();
  if (!cleaned) {
    return [
      "What would you like to ask about Raudah Travels & Tours (FlyRaudah)?",
      "",
      "You can ask me anything like:",
      "• What Umrah or Hajj packages are available?",
      "• How much do packages cost?",
      "• Where is your office located?",
      "• How do payments and visas work?",
    ].join("\n");
  }

  const aiReply = await tryAiReply(cleaned, ctx);
  return aiReply || buildFallbackReply(cleaned, ctx);
}
