import { sendSchedulePreview } from "./schedulePreview";
import { timingSafeEqual } from "node:crypto";
import { getRegistrationConfig } from "../registration/config";
import { downloadImage, MAX_MEDIA_BYTES, UnsupportedMediaError } from "./media";
import { telegramStyles } from "./messageStyle";
import { splitWhatsAppMessage } from "./TwilioWhatsAppAdapter";
import type { ChannelAdapter, NormalizedInboundMessage, OutboundReply } from "./ChannelAdapter";

const TELEGRAM_TEXT_MAX_LEN = 4000;

export async function isTelegramConfigured(): Promise<boolean> {
  const config = await getRegistrationConfig();
  return Boolean(config.telegramBotToken && config.telegramWebhookSecret);
}

/**
 * Best-effort acknowledgement of a Telegram inline keyboard button tap so the
 * client loading spinner clears immediately. Swallows errors so it never fails a turn.
 */
export async function answerCallbackQuery(callbackQueryId: string): Promise<void> {
  if (!callbackQueryId) return;
  try {
    const { telegramBotToken } = await getRegistrationConfig();
    if (!telegramBotToken) return;
    await fetch(`https://api.telegram.org/bot${telegramBotToken}/answerCallbackQuery`, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId }),
    });
  } catch {
    // Best-effort — never fail message processing on callback acknowledgement.
  }
}

interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type?: string };
    from?: { username?: string; first_name?: string; last_name?: string };
    text?: string;
    photo?: TelegramPhotoSize[];
    document?: { file_id: string; mime_type?: string };
  };
  callback_query?: {
    id?: string;
    data?: string;
    message?: { chat: { id: number; type?: string } };
    from?: { username?: string; first_name?: string; last_name?: string };
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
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

export const TelegramAdapter: ChannelAdapter = {
  channel: "telegram",

  async verifyWebhook(req) {
    const { telegramWebhookSecret: WEBHOOK_SECRET } = await getRegistrationConfig();
    if (!WEBHOOK_SECRET) return false;
    const header =
      req.headers["x-telegram-bot-api-secret-token"] ??
      req.headers["X-Telegram-Bot-Api-Secret-Token"];
    const provided = Array.isArray(header) ? header[0] : header;
    if (!provided || typeof provided !== "string") return false;
    return timingSafeStringEqual(provided, WEBHOOK_SECRET);
  },

  parseInbound(body) {
    const update = body as TelegramUpdate;
    if (!update || !Number.isSafeInteger(update.update_id)) return [];
    const out: NormalizedInboundMessage[] = [];

    if (update.message) {
      const msg = update.message;
      if (msg.chat.type && msg.chat.type !== "private") return [];
      const chatId = String(msg.chat.id);
      const channelMessageId = String(update.update_id);
      const displayName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || undefined;
      const base = {
        channel: "telegram" as const,
        channelUserId: chatId,
        channelMessageId,
        displayName,
        telegramUsername: msg.from?.username,
      };

      if (msg.photo?.length) {
        // Always pick the largest size — Telegram sends multiple resolutions.
        const largest = msg.photo.reduce((a, b) => (a.width * a.height >= b.width * b.height ? a : b));
        out.push({ ...base, type: "image", text: largest.file_id, mediaMimeType: "image/jpeg" });
      } else if (msg.document) {
        out.push({ ...base, type: "document", text: msg.document.file_id, mediaMimeType: msg.document.mime_type });
      } else if (msg.text) {
        out.push({ ...base, type: "text", text: msg.text });
      }
    } else if (update.callback_query?.message) {
      if (update.callback_query.message.chat.type && update.callback_query.message.chat.type !== "private") return [];
      const chatId = String(update.callback_query.message.chat.id);
      const displayName =
        [update.callback_query.from?.first_name, update.callback_query.from?.last_name]
          .filter(Boolean)
          .join(" ") || undefined;
      out.push({
        channel: "telegram",
        channelUserId: chatId,
        channelMessageId: String(update.update_id),
        type: "button",
        text: update.callback_query.data,
        displayName,
        telegramUsername: update.callback_query.from?.username,
        ...(update.callback_query.id ? { callbackQueryId: update.callback_query.id } : {}),
      });
    }

    return out;
  },

  async fetchMedia({ mediaId }) {
    const { telegramBotToken: BOT_TOKEN } = await getRegistrationConfig();
    if (!BOT_TOKEN) {
      throw new Error("Telegram is not configured");
    }
    const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
    const fileRes = await fetch(`${API_BASE}/getFile?file_id=${encodeURIComponent(mediaId)}`, {
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    if (!fileRes.ok) {
      if (fileRes.status === 400 || fileRes.status === 404 || fileRes.status === 410) {
        throw new UnsupportedMediaError(`Telegram file unavailable or too large: HTTP ${fileRes.status}`);
      }
      throw new Error(`Telegram getFile failed: HTTP ${fileRes.status}`);
    }
    const fileJson = (await fileRes.json()) as { result?: { file_path?: string; file_size?: number } };
    if (typeof fileJson.result?.file_size === "number" && fileJson.result.file_size > MAX_MEDIA_BYTES) {
      throw new UnsupportedMediaError("Image exceeds 8 MB");
    }
    const filePath = fileJson.result?.file_path;
    if (!filePath || filePath.includes("..") || filePath.startsWith("/") || /^[a-z]+:/i.test(filePath)) {
      throw new UnsupportedMediaError("Telegram file path unavailable");
    }

    const downloadRes = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`, {
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
    if (!downloadRes.ok) {
      if (downloadRes.status === 400 || downloadRes.status === 404 || downloadRes.status === 410) {
        throw new UnsupportedMediaError(`Telegram file expired or unavailable: HTTP ${downloadRes.status}`);
      }
      throw new Error(`Telegram file download failed: HTTP ${downloadRes.status}`);
    }
    return downloadImage(downloadRes);
  },

  async sendReply(channelUserId, reply: OutboundReply) {
    if (reply.travelMedia) {
      const media = await fetch(reply.travelMedia.link, {
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      });
      if (!media.ok) throw new Error("File unavailable");
      const blob = await media.blob();
      const form = new FormData();
      form.set("chat_id", channelUserId);
      form.set("document", blob, reply.travelMedia.filename);
      const caption = reply.text?.trim().slice(0, 1024);
      if (caption) form.set("caption", caption);
      await sendWithRetry(form);
      return;
    }
    const chunks = splitWhatsAppMessage(reply.text, TELEGRAM_TEXT_MAX_LEN);
    if (chunks.length === 0) return;

    for (let i = 0; i < chunks.length; i++) {
      const body: Record<string, unknown> = {
        chat_id: channelUserId,
        text: chunks[i],
      };
      const entities = telegramStyles(chunks[i]);
      if (entities.length) body.entities = entities;
      if (i === chunks.length - 1 && reply.buttons?.length) {
        body.reply_markup = {
          inline_keyboard: reply.buttons.map((b) => [
            b.url ? { text: b.label, url: b.url } : { text: b.label, callback_data: b.id },
          ]),
        };
      }
      if (i === 0) {
        await sendSchedulePreview(reply, chunks[i], photo => sendWithRetry(photo
          ? { chat_id: channelUserId, photo, caption: chunks[i], caption_entities: body.entities, reply_markup: body.reply_markup }
          : body));
      } else await sendWithRetry(body);
    }
  },
};

async function sendWithRetry(body: Record<string, unknown> | FormData, attempt = 1): Promise<void> {
  const { telegramBotToken: BOT_TOKEN } = await getRegistrationConfig();
  if (!BOT_TOKEN) {
    throw new Error("Telegram is not configured");
  }
  const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
  const isForm = body instanceof FormData;
  const method = isForm ? "sendDocument" : body.photo ? "sendPhoto" : "sendMessage";

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(isForm ? 30000 : 15000),
      redirect: "error",
      ...(isForm
        ? { body }
        : {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
  } catch {
    if (attempt >= 3) {
      throw new Error("Telegram send failed: network error");
    }
    await new Promise((r) => setTimeout(r, Math.min(5000, 1000 * 2 ** (attempt - 1))));
    return sendWithRetry(body, attempt + 1);
  }

  if (res.ok) {
    if (isForm) {
      let jsonOk = true;
      try {
        const parsed = (await res.json()) as { ok?: boolean } | null;
        if (parsed && parsed.ok === false) jsonOk = false;
      } catch {
        // Non-JSON 200 response
      }
      if (!jsonOk) throw new Error("Telegram attachment failed");
    }
    return;
  }

  const retryable = res.status === 429 || res.status >= 500;
  if (!retryable || attempt >= 3) {
    let description = "";
    try {
      const errBody = (await res.json()) as { description?: unknown } | null;
      if (typeof errBody?.description === "string") {
        description = errBody.description
          .replace(/https?:\/\/\S+/gi, "[url]")
          .replace(/\bbot\d+:[A-Za-z0-9_-]+/gi, "bot[redacted]")
          .replace(/[\r\n\t]+/g, " ")
          .replace(/\s{2,}/g, " ")
          .trim()
          .slice(0, 120);
      }
    } catch {
      // Ignore non-JSON error responses
    }
    const detailSuffix = description ? ` (${description})` : "";
    throw new Error(`Telegram send failed: HTTP ${res.status}${detailSuffix}`);
  }

  const delayMs = parseRetryAfterMs(
    res.headers.get("retry-after"),
    Math.min(5000, 1000 * 2 ** (attempt - 1)),
  );
  await new Promise((r) => setTimeout(r, delayMs));
  return sendWithRetry(body, attempt + 1);
}
