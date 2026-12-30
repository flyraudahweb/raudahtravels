import { preparePackageTemplate } from "./packageTemplates";
import { sendSchedulePreview } from "./schedulePreview";
import { receiptMediaUrl } from "../payments/receiptPdf";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  getRegistrationConfig,
  isTwilioWhatsAppConfigured,
  normalizeWhatsAppDigits,
} from "../registration/config";
import { downloadImage, UnsupportedMediaError } from "./media";
import type { ChannelAdapter, NormalizedInboundMessage, OutboundReply } from "./ChannelAdapter";

const TWILIO_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_INBOUND_MEDIA = 5;
const DEFAULT_WHATSAPP_MAX_LEN = 1550;

export async function isTwilioConfigured(): Promise<boolean> {
  const config = await getRegistrationConfig();
  return isTwilioWhatsAppConfigured(config);
}

/**
 * Official Twilio HMAC-SHA1 webhook signature:
 * concatenate `url` + sorted `key + value` pairs (UTF-16 code-unit order),
 * HMAC-SHA1 with Auth Token, base64 encode.
 */
export function computeTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, unknown>,
): string {
  let data = url;
  const keys = Object.keys(params).sort();
  for (const key of keys) {
    const value = params[key];
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined) {
          data += key + String(item ?? "");
        }
      }
    } else {
      data += key + String(value ?? "");
    }
  }
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

/**
 * Renders an OutboundReply into clean plain text for Twilio WhatsApp
 * (and for Meta fallback when interactive button constraints are exceeded).
 */
export function formatTwilioBody(reply: OutboundReply): string {
  const sections: string[] = [];
  const mainText = (reply.text ?? "").trimEnd();
  if (mainText) sections.push(mainText);

  const buttons = reply.buttons ?? [];
  if (buttons.length > 0) {
    const actionButtons = buttons.filter((b) => !b.url);
    const urlButtons = buttons.filter((b) => Boolean(b.url));

    if (actionButtons.length > 0 && !reply.suppressButtonMenu) {
      const numbered = actionButtons.map((b, idx) => `${idx + 1}. ${b.label}`).join("\n");
      sections.push(`Reply with a number:\n${numbered}`);
    }

    if (urlButtons.length > 0) {
      const links = urlButtons.map((b) => `👉 ${b.label}:\n${b.url}`).join("\n\n");
      sections.push(links);
    }
  }

  return sections.join("\n\n");
}

/**
 * Splits long outbound messages cleanly on paragraph, line, or word boundaries
 * so Twilio WhatsApp's 1,600-char limit (and Meta/Telegram's 4,096-char limit)
 * are never exceeded mid-word.
 */
export function splitWhatsAppMessage(text: string, maxLen = DEFAULT_WHATSAPP_MAX_LEN): string[] {
  const limit = Math.max(1, Math.floor(maxLen));
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > limit) {
    const slice = remaining.slice(0, limit);
    let splitAt = slice.lastIndexOf("\n\n");
    let consume = 2;

    if (splitAt < Math.floor(limit * 0.3)) {
      const nlIdx = slice.lastIndexOf("\n");
      if (nlIdx >= Math.floor(limit * 0.2)) {
        splitAt = nlIdx;
        consume = 1;
      } else {
        const spaceIdx = slice.lastIndexOf(" ");
        if (spaceIdx >= Math.floor(limit * 0.2)) {
          splitAt = spaceIdx;
          consume = 1;
        } else if (nlIdx > 0) {
          splitAt = nlIdx;
          consume = 1;
        } else if (spaceIdx > 0) {
          splitAt = spaceIdx;
          consume = 1;
        } else {
          splitAt = limit;
          consume = 0;
        }
      }
    }

    const chunk = remaining.slice(0, splitAt).trimEnd();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(splitAt + consume).trimStart();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function parseRetryAfterMs(header: string | null, fallbackMs: number): number {
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(5000, Math.max(0, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.min(5000, Math.max(0, dateMs - Date.now()));
  }
  return fallbackMs;
}

function parseFormBodyFallback(rawBody?: Buffer): Record<string, unknown> {
  if (!rawBody) return {};
  const params: Record<string, unknown> = {};
  const parsed = new URLSearchParams(rawBody.toString("utf8"));
  for (const [key, value] of parsed.entries()) {
    const existing = params[key];
    if (existing === undefined) {
      params[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      params[key] = [existing, value];
    }
  }
  return params;
}

function isAllowedTwilioRedirectUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "api.twilio.com" ||
    host.endsWith(".twilio.com") ||
    host.endsWith(".twiliocdn.com")
  ) {
    return true;
  }
  if (/^s3[a-z0-9.-]*\.amazonaws\.com$/i.test(host)) {
    const lowerPath = url.pathname.toLowerCase();
    return lowerPath.includes("/media.twiliocdn.com/") || lowerPath.includes("/twilio");
  }
  return false;
}

class TwilioSendError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string | number,
  ) {
    super(message);
    this.name = "TwilioSendError";
  }
}

async function sendWithRetry(
  endpoint: string,
  authHeader: string,
  form: URLSearchParams,
  tracker?: import("./deliveryStatus").DeliveryTracker,
  attempt = 1,
): Promise<void> {
  if (tracker) form.set("StatusCallback", tracker.url);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      redirect: "error",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
  } catch {
    if (attempt >= 3) {
      throw new Error("Twilio send failed: network error");
    }
    await new Promise((r) => setTimeout(r, Math.min(5000, 1000 * 2 ** (attempt - 1))));
    return sendWithRetry(endpoint, authHeader, form, tracker, attempt + 1);
  }

  if (res.ok) {
    if (tracker) {
      const data = await res.json().catch(() => null) as { sid?: unknown } | null;
      tracker.accepted(typeof data?.sid === "string" ? data.sid : "");
    }
    return;
  }

  const retryable = res.status === 429 || res.status >= 500;
  if (!retryable || attempt >= 3) {
    let twilioCode: string | number | undefined;
    try {
      const errBody = (await res.json()) as { code?: unknown; message?: unknown } | null;
      if (errBody) {
        if (typeof errBody.code === "number" && Number.isInteger(errBody.code)) {
          twilioCode = errBody.code;
        } else if (typeof errBody.code === "string" && /^\d{1,10}$/.test(errBody.code.trim())) {
          twilioCode = errBody.code.trim();
        }
      }
    } catch {
      // Ignore non-JSON error responses
    }
    const suffix = twilioCode !== undefined ? ` (code ${twilioCode})` : "";
    throw new TwilioSendError(
      `Twilio send failed: HTTP ${res.status}${suffix}`,
      res.status,
      twilioCode,
    );
  }

  const delayMs = parseRetryAfterMs(
    res.headers.get("retry-after"),
    Math.min(5000, 1000 * 2 ** (attempt - 1)),
  );
  await new Promise((r) => setTimeout(r, delayMs));
  return sendWithRetry(endpoint, authHeader, form, tracker, attempt + 1);
}

export const TwilioWhatsAppAdapter: ChannelAdapter = {
  channel: "whatsapp",

  async verifyWebhook(req) {
    const { twilioAuthToken } = await getRegistrationConfig();
    const signatureHeader = req.headers["x-twilio-signature"] ?? req.headers["X-Twilio-Signature"];
    const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
    if (!twilioAuthToken || !signature || typeof signature !== "string" || !req.url) {
      return false;
    }

    const params =
      req.body && typeof req.body === "object"
        ? req.body
        : parseFormBodyFallback(req.rawBody);

    const expected = computeTwilioSignature(twilioAuthToken, req.url, params);
    const expectedBuf = Buffer.from(expected, "utf8");
    const providedBuf = Buffer.from(signature, "utf8");
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  },

  parseInbound(body) {
    if (!body || typeof body !== "object") return [];
    const payload = body as Record<string, unknown>;

    const messageSid = asString(payload.MessageSid).trim();
    const fromRaw = asString(payload.From).trim();
    const bodyText = asString(payload.Body);
    const profileName = asString(payload.ProfileName).trim();
    const numMediaRaw = Number(payload.NumMedia ?? 0);
    const numMedia = Number.isFinite(numMediaRaw) && numMediaRaw > 0 ? Math.floor(numMediaRaw) : 0;
    const buttonPayload = asString(payload.ButtonPayload).trim();
    const listId = asString(payload.ListId).trim();
    const messageStatus = asString(payload.MessageStatus).trim();

    // Ignore Twilio delivery status callbacks (no user message payload).
    if (messageStatus && !bodyText.trim() && numMedia === 0 && !buttonPayload && !listId) {
      return [];
    }

    const channelUserId = normalizeWhatsAppDigits(fromRaw);
    if (!messageSid || !channelUserId) return [];

    const base = {
      channel: "whatsapp" as const,
      channelUserId,
      phone: channelUserId,
      displayName: profileName || undefined,
    };

    const out: NormalizedInboundMessage[] = [];
    if (numMedia > 0) {
      const count = Math.min(numMedia, MAX_INBOUND_MEDIA);
      for (let i = 0; i < count; i++) {
        const mediaUrl = asString(payload[`MediaUrl${i}`]).trim();
        const rawMime = asString(payload[`MediaContentType${i}`]).trim();
        const mime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
        if (!mediaUrl) continue;
        out.push({
          ...base,
          channelMessageId: i === 0 ? messageSid : `${messageSid}:${i}`,
          type: mime.startsWith("image/") ? "image" : "document",
          text: mediaUrl,
          mediaMimeType: mime || undefined,
        });
      }
    } else if (buttonPayload || listId) {
      out.push({
        ...base,
        channelMessageId: messageSid,
        type: "button",
        text: buttonPayload || listId,
      });
    } else if (bodyText.trim()) {
      out.push({
        ...base,
        channelMessageId: messageSid,
        type: "text",
        text: bodyText,
      });
    }

    return out;
  },

  async fetchMedia({ mediaId }) {
    let parsed: URL;
    try {
      parsed = new URL(mediaId);
    } catch {
      throw new Error("Invalid Twilio media URL");
    }
    if (
      !mediaId.startsWith("https://") ||
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "api.twilio.com" ||
      parsed.port !== "" ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("Disallowed Twilio media URL");
    }

    const { twilioAccountSid: sid, twilioAuthToken: token } = await getRegistrationConfig();
    if (!sid || !token) {
      throw new Error("Twilio WhatsApp is not configured");
    }

    if (!parsed.pathname.startsWith(`/2010-04-01/Accounts/${sid}/Messages/`)) {
      throw new Error("Disallowed Twilio media URL");
    }

    const authHeader = `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`;
    const maxHops = 3;
    let currentUrl = parsed.toString();
    let res: Response | undefined;

    for (let hop = 0; hop <= maxHops; hop++) {
      // Forward Twilio Basic credentials on hop 0 only; never send credentials on CDN/S3 hops.
      res = await fetch(
        currentUrl,
        hop === 0
          ? {
              headers: { Authorization: authHeader },
              signal: AbortSignal.timeout(15000),
              redirect: "manual",
            }
          : {
              signal: AbortSignal.timeout(15000),
              redirect: "manual",
            },
      );

      if (!TWILIO_REDIRECT_STATUSES.has(res.status)) {
        break;
      }

      await res.body?.cancel().catch(() => undefined);
      if (hop === maxHops) {
        throw new Error("Too many Twilio media redirects");
      }

      const location = res.headers.get("location");
      if (!location || !location.startsWith("https://")) {
        throw new Error("Disallowed Twilio media redirect");
      }
      let redirectUrl: URL;
      try {
        redirectUrl = new URL(location);
      } catch {
        throw new Error("Invalid Twilio media redirect URL");
      }
      if (!isAllowedTwilioRedirectUrl(redirectUrl)) {
        throw new Error("Disallowed Twilio media redirect host");
      }
      currentUrl = redirectUrl.toString();
    }

    if (!res || !res.ok) {
      const status = res?.status ?? 0;
      if (status === 400 || status === 404 || status === 410) {
        throw new UnsupportedMediaError(`Twilio media expired or unavailable: HTTP ${status}`);
      }
      throw new Error(`Twilio media download failed: HTTP ${status}`);
    }
    return downloadImage(res);
  },

  async sendReply(channelUserId, reply: OutboundReply, tracker) {
    const config = await getRegistrationConfig();
    if (!isTwilioWhatsAppConfigured(config)) {
      throw new Error("Twilio WhatsApp is not configured");
    }

    const fromDigits = normalizeWhatsAppDigits(config.twilioWhatsAppNumber);
    const toDigits = normalizeWhatsAppDigits(channelUserId);
    if (!fromDigits || !toDigits) {
      throw new Error("Invalid WhatsApp phone number");
    }

    const from = `whatsapp:+${fromDigits}`;
    const to = `whatsapp:+${toDigits}`;
    const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.twilioAccountSid)}/Messages.json`;
    const authHeader = `Basic ${Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken}`).toString("base64")}`;

    const send = (form: URLSearchParams) => sendWithRetry(endpoint, authHeader, form, tracker);
    const journeySid = process.env.TWILIO_JOURNEY_CONTENT_SID?.trim();
    if (reply.journeyUpdate && journeySid) {
      reply = {
        ...reply,
        twilioContent: {
          contentSid: journeySid,
          variables: { "1": reply.journeyUpdate.reference, "2": reply.journeyUpdate.summary },
        },
      };
    }
    if (reply.requiresPackageTemplate) {
      reply = { ...reply };
      await preparePackageTemplate(config, reply);
    }
    if(reply.travelMedia){
      await send(new URLSearchParams({From:from,To:to,MediaUrl:reply.travelMedia.link}));
      return;
    }
    if (reply.paystackReceiptId) {
      try {
        await send(new URLSearchParams({
          From: from, To: to, MediaUrl: receiptMediaUrl(reply.paystackReceiptId),
        }));
        return;
      } catch (err) {
        const isWindowClosed =
          err instanceof TwilioSendError && String(err.code ?? "") === "63016";
        if (isWindowClosed || reply.requiresPackageTemplate || !reply.text?.trim()) {
          throw err;
        }
        // Fall through to plain-text receipt delivery inside the 24h window when PDF media fails.
      }
    }
    let sentWithContentSid = false;
    if (reply.twilioContent?.contentSid) {
      const form = new URLSearchParams({
        From: from,
        To: to,
        ContentSid: reply.twilioContent.contentSid,
        ContentVariables: JSON.stringify(reply.twilioContent.variables ?? {}),
      });
      try {
        await send(form);
        sentWithContentSid = true;
      } catch (err) {
        if (reply.requiresPackageTemplate || reply.holdReminder || !(err instanceof TwilioSendError && err.status === 400 && reply.text?.trim())) {
          throw err;
        }
      }
    } else if (reply.template && config.twilioReviewContentSid) {
      const variables = Object.fromEntries(
        reply.template.parameters.map((value, idx) => [String(idx + 1), value]),
      );
      const form = new URLSearchParams({
        From: from,
        To: to,
        ContentSid: config.twilioReviewContentSid,
        ContentVariables: JSON.stringify(variables),
      });
      try {
        await send(form);
        sentWithContentSid = true;
      } catch (err) {
        if (!(err instanceof TwilioSendError && err.status === 400 && reply.text?.trim())) {
          throw err;
        }
      }
    }

    if (sentWithContentSid) return;

    const formatted = formatTwilioBody(reply) || (reply.template?.parameters.join(" ") ?? "");
    const chunks = splitWhatsAppMessage(formatted, DEFAULT_WHATSAPP_MAX_LEN);
    for (const [index, chunk] of chunks.entries()) {
      const form = new URLSearchParams({
        From: from,
        To: to,
        Body: chunk,
      });
      if (index === 0) {
        await sendSchedulePreview(reply, chunk, async photo => {
          if (photo) form.set("MediaUrl", photo);
          else form.delete("MediaUrl");
          await send(form);
        });
      } else await send(form);
    }
  },
};
