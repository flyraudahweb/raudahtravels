import { sendSchedulePreview } from "./schedulePreview";
import { receiptMediaUrl } from "../payments/receiptPdf";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  getRegistrationConfig,
  normalizeWhatsAppDigits,
  resolveWhatsAppProvider,
} from "../registration/config";
import { downloadImage, UnsupportedMediaError } from "./media";
import {
  TwilioWhatsAppAdapter,
  formatTwilioBody,
  splitWhatsAppMessage,
} from "./TwilioWhatsAppAdapter";
import type { ChannelAdapter, NormalizedInboundMessage, OutboundReply } from "./ChannelAdapter";

const META_TEXT_MAX_LEN = 4000;
const META_INTERACTIVE_BODY_MAX_LEN = 1000;
const META_MAX_BUTTONS = 3;
const META_BUTTON_TITLE_MAX_LEN = 20;

export async function isWhatsAppConfigured(): Promise<boolean> {
  const config = await getRegistrationConfig();
  return resolveWhatsAppProvider(config) !== null;
}

export async function getActiveWhatsAppAdapter(): Promise<ChannelAdapter> {
  const config = await getRegistrationConfig();
  return resolveWhatsAppProvider(config) === "twilio" ? TwilioWhatsAppAdapter : WhatsAppAdapter;
}

interface WhatsAppWebhookBody {
  entry?: Array<{
    changes?: Array<{
      value?: {
        contacts?: Array<{ wa_id: string; profile?: { name?: string } }>;
        messages?: Array<{
          id: string;
          from: string;
          type: string;
          text?: { body: string };
          image?: { id: string; mime_type: string };
          document?: { id: string; mime_type: string };
          button?: { payload?: string; text?: string };
          interactive?: {
            button_reply?: { id: string; title: string };
            list_reply?: { id: string; title: string };
          };
        }>;
      };
    }>;
  }>;
}

function formatMetaButtons(buttons: NonNullable<OutboundReply["buttons"]>) {
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  const formatted: Array<{ type: "reply"; reply: { id: string; title: string } }> = [];

  for (const b of buttons) {
    const id = b.id.trim().slice(0, 256);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    let title = b.label.trim().replace(/\s+/g, " ").slice(0, META_BUTTON_TITLE_MAX_LEN).trim();
    if (!title) title = id.slice(0, META_BUTTON_TITLE_MAX_LEN);
    if (seenTitles.has(title.toLowerCase())) {
      const suffix = ` ${formatted.length + 1}`;
      title = `${title.slice(0, META_BUTTON_TITLE_MAX_LEN - suffix.length).trimEnd()}${suffix}`;
    }
    seenTitles.add(title.toLowerCase());
    formatted.push({ type: "reply", reply: { id, title } });
  }

  return formatted;
}

function isAllowedMetaMediaUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (
    host.endsWith(".fbsbx.com") ||
    host.endsWith(".facebook.com") ||
    host.endsWith(".fbcdn.net") ||
    host.endsWith(".whatsapp.net")
  );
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

export const WhatsAppAdapter: ChannelAdapter = {
  channel: "whatsapp",

  async verifyWebhook(req) {
    const { whatsappAppSecret: APP_SECRET } = await getRegistrationConfig();
    if (!APP_SECRET || !req.rawBody) return false;
    const signatureHeader = req.headers["x-hub-signature-256"] ?? req.headers["X-Hub-Signature-256"];
    const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
    if (!signature || typeof signature !== "string") return false;

    const expected = createHmac("sha256", APP_SECRET).update(req.rawBody).digest("hex");
    if (!/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
    const provided = signature.slice(7);

    const expectedBuf = Buffer.from(expected, "hex");
    const providedBuf = Buffer.from(provided, "hex");
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  },

  parseInbound(body) {
    if (!body || typeof body !== "object") return [];
    const payload = body as WhatsAppWebhookBody;
    const out: NormalizedInboundMessage[] = [];

    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        if (!value?.messages) continue;

        for (const msg of value.messages) {
          const contact =
            value.contacts?.find((c) => c.wa_id === msg.from) ?? value.contacts?.[0];
          const channelUserId = normalizeWhatsAppDigits(msg.from) || msg.from;
          const base = {
            channel: "whatsapp" as const,
            channelUserId,
            channelMessageId: msg.id,
            phone: channelUserId,
            displayName: contact?.profile?.name,
          };

          if (msg.type === "text" && msg.text) {
            out.push({ ...base, type: "text", text: msg.text.body });
          } else if (msg.type === "image" && msg.image) {
            out.push({ ...base, type: "image", mediaMimeType: msg.image.mime_type, text: msg.image.id });
          } else if (msg.type === "document" && msg.document) {
            out.push({ ...base, type: "document", mediaMimeType: msg.document.mime_type, text: msg.document.id });
          } else if (msg.type === "interactive" && msg.interactive?.button_reply) {
            out.push({ ...base, type: "button", text: msg.interactive.button_reply.id });
          } else if (msg.type === "interactive" && msg.interactive?.list_reply) {
            out.push({ ...base, type: "button", text: msg.interactive.list_reply.id });
          } else if (msg.type === "button" && (msg.button?.payload || msg.button?.text)) {
            out.push({ ...base, type: "button", text: msg.button.payload || msg.button.text });
          }
        }
      }
    }
    return out;
  },

  async fetchMedia({ mediaId }) {
    if (!mediaId) throw new Error("Missing WhatsApp media id");
    const { whatsappAccessToken: ACCESS_TOKEN, whatsappApiVersion: API_VERSION } = await getRegistrationConfig();
    if (!ACCESS_TOKEN) throw new Error("Meta WhatsApp is not configured");
    const GRAPH_BASE = `https://graph.facebook.com/${API_VERSION}`;
    const metaRes = await fetch(`${GRAPH_BASE}/${encodeURIComponent(mediaId)}`, {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    if (!metaRes.ok) {
      if (metaRes.status === 400 || metaRes.status === 404 || metaRes.status === 410) {
        throw new UnsupportedMediaError(`WhatsApp media expired or unavailable: HTTP ${metaRes.status}`);
      }
      throw new Error(`WhatsApp media lookup failed: HTTP ${metaRes.status}`);
    }
    const meta = (await metaRes.json()) as { url?: string; mime_type?: string };

    if (typeof meta.url !== "string" || !meta.url.startsWith("https://")) {
      throw new Error("Invalid WhatsApp media download URL");
    }
    let mediaUrl: URL;
    try {
      mediaUrl = new URL(meta.url);
    } catch {
      throw new Error("Invalid WhatsApp media download URL");
    }
    if (!isAllowedMetaMediaUrl(mediaUrl)) {
      throw new Error("Disallowed WhatsApp media download URL");
    }

    const fileRes = await fetch(mediaUrl.toString(), {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    if (!fileRes.ok) {
      if (fileRes.status === 400 || fileRes.status === 404 || fileRes.status === 410) {
        throw new UnsupportedMediaError(`WhatsApp media expired or unavailable: HTTP ${fileRes.status}`);
      }
      throw new Error(`WhatsApp media download failed: HTTP ${fileRes.status}`);
    }
    return downloadImage(fileRes);
  },

  async sendReply(channelUserId, reply: OutboundReply) {
    const journeyTemplate = process.env.WHATSAPP_JOURNEY_TEMPLATE?.trim();
    if (reply.journeyUpdate && journeyTemplate) {
      reply = { ...reply, template: { name: journeyTemplate, language: process.env.WHATSAPP_TEMPLATE_LANGUAGE || "en",
        parameters: [reply.journeyUpdate.reference, reply.journeyUpdate.summary] } };
    }
    if (reply.requiresPackageTemplate) {
      reply = { ...reply };
      // Never send free-form media or text outside the 24h customer-service window.
      delete reply.paystackReceiptId;
      delete reply.journeyUpdate;
      if (!reply.template?.name) {
        const notice = reply.packageNotice;
        const envTemplateName = notice
          ? process.env[`WHATSAPP_PACKAGE_TEMPLATE_${notice.kind.toUpperCase()}`]?.trim()
          : undefined;
        if (notice && envTemplateName) {
          const { packageTemplates } = await import("./packageTemplates");
          const needsSecond = packageTemplates[notice.kind].includes("{{2}}");
          if (needsSecond && !notice.value) {
            throw new Error("Missing booking notice value");
          }
          const { whatsappTemplateLanguage } = await getRegistrationConfig();
          reply.template = {
            name: envTemplateName,
            language: whatsappTemplateLanguage || "en",
            parameters: needsSecond ? [notice.reference, notice.value!] : [notice.reference],
          };
        } else {
          throw new Error("Approved WhatsApp utility template unavailable");
        }
      }
    }
    if(reply.travelMedia){
      const {link,filename}=reply.travelMedia;
      await sendWithRetry({messaging_product:"whatsapp",to:channelUserId,...(filename.endsWith(".pdf")
        ? {type:"document",document:{link,filename}} : {type:"image",image:{link}})});
      return;
    }
    if (reply.paystackReceiptId) {
      await sendWithRetry({
        messaging_product: "whatsapp", to: channelUserId, type: "document",
        document: { link: receiptMediaUrl(reply.paystackReceiptId), filename: "FlyRaudah-Receipt.pdf" },
      });
      return;
    }
    if (reply.template?.name) {
      await sendWithRetry({
        messaging_product: "whatsapp",
        to: channelUserId,
        type: "template",
        template: {
          name: reply.template.name,
          language: { code: reply.template.language },
          components: [
            {
              type: "body",
              parameters: reply.template.parameters.map((text) => ({ type: "text", text })),
            },
          ],
        },
      });
      return;
    }

    if (
      reply.buttons?.length &&
      reply.buttons.length <= META_MAX_BUTTONS &&
      reply.text.length <= META_INTERACTIVE_BODY_MAX_LEN &&
      reply.buttons.every((b) => !b.url)
    ) {
      const metaButtons = formatMetaButtons(reply.buttons);
      if (metaButtons.length > 0 && metaButtons.length <= META_MAX_BUTTONS) {
        await sendSchedulePreview(reply, reply.text, photo => sendWithRetry({
          messaging_product: "whatsapp",
          to: channelUserId,
          type: "interactive",
          interactive: {
            type: "button",
            ...(photo && { header: { type: "image", image: { link: photo } } }),
            body: { text: reply.text },
            action: { buttons: metaButtons },
          },
        }));
        return;
      }
    }

    const textBody = reply.buttons?.length ? formatTwilioBody(reply) : reply.text;
    const chunks = splitWhatsAppMessage(textBody, META_TEXT_MAX_LEN);
    for (const [index, chunk] of chunks.entries()) {
      const send = (photo?: string) => sendWithRetry({
        messaging_product: "whatsapp", to: channelUserId,
        ...(photo ? { type: "image", image: { link: photo, caption: chunk } }
          : { type: "text", text: { body: chunk } }),
      });
      if (index === 0) await sendSchedulePreview(reply, chunk, send);
      else await send();
    }
  },
};

async function sendWithRetry(body: Record<string, unknown>, attempt = 1): Promise<void> {
  const {
    whatsappAccessToken: ACCESS_TOKEN,
    whatsappPhoneNumberId: PHONE_NUMBER_ID,
    whatsappApiVersion: API_VERSION,
  } = await getRegistrationConfig();
  if (!ACCESS_TOKEN || !PHONE_NUMBER_ID) {
    throw new Error("Meta WhatsApp is not configured");
  }
  const GRAPH_BASE = `https://graph.facebook.com/${API_VERSION}`;

  let res: Response;
  try {
    res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(PHONE_NUMBER_ID)}/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      redirect: "error",
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    if (attempt >= 3) {
      throw new Error("WhatsApp send failed: network error");
    }
    await new Promise((r) => setTimeout(r, Math.min(5000, 1000 * 2 ** (attempt - 1))));
    return sendWithRetry(body, attempt + 1);
  }

  if (res.ok) return;

  const retryable = res.status === 429 || res.status >= 500;
  if (!retryable || attempt >= 3) {
    let metaCode: number | undefined;
    try {
      const errBody = (await res.json()) as { error?: { code?: unknown } } | null;
      const rawCode = errBody?.error?.code;
      if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
        metaCode = rawCode;
      } else if (typeof rawCode === "string" && /^\d{1,10}$/.test(rawCode.trim())) {
        metaCode = Number(rawCode.trim());
      }
    } catch {
      // Ignore non-JSON error responses
    }
    const codeSuffix =
      metaCode !== undefined
        ? ` (code ${metaCode})${metaCode === 131047 ? " (24h window closed)" : ""}`
        : "";
    throw new Error(`WhatsApp send failed: HTTP ${res.status}${codeSuffix}`);
  }

  const delayMs = parseRetryAfterMs(
    res.headers.get("retry-after"),
    Math.min(5000, 1000 * 2 ** (attempt - 1)),
  );
  await new Promise((r) => setTimeout(r, delayMs));
  return sendWithRetry(body, attempt + 1);
}
