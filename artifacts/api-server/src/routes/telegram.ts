import { Router, type IRouter } from "express";
import { getRegistrationConfig } from "../services/registration/config";
import { TelegramAdapter } from "../services/channels/TelegramAdapter";
import { enqueueInbound } from "../services/channels/ChannelQueue";
import { allowChannelMessage } from "../services/channels/channelRateLimit";

const router: IRouter = Router();

router.post("/telegram/webhook", async (req, res) => {
  let enabled = false;
  let configured = false;
  try {
    const config = await getRegistrationConfig();
    enabled = config.enabled;
    configured = Boolean(config.telegramBotToken && config.telegramWebhookSecret);
  } catch {
    req.log?.error("Failed to load Telegram webhook configuration");
    return res.status(503).json({ error: "Please retry webhook delivery" });
  }

  if (!enabled || !configured) {
    return res.sendStatus(200);
  }

  let verified = false;
  try {
    verified = await TelegramAdapter.verifyWebhook({ headers: req.headers as Record<string, unknown> });
  } catch {
    req.log?.error("Failed to verify Telegram webhook");
    return res.status(503).json({ error: "Please retry webhook delivery" });
  }

  if (!verified) {
    return res.status(401).json({ error: "Invalid secret token" });
  }

  if (!allowChannelMessage("telegram-ip", req.ip ?? "unknown", 1500)) return res.sendStatus(429);
  try {
    const messages = TelegramAdapter.parseInbound(req.body);
    if (messages.length > 100) return res.status(413).json({ error: "Too many messages" });
    if (messages.length > 0) {
      await enqueueInbound(messages);
    }
    return res.status(200).json({ received: true });
  } catch {
    req.log?.error("Failed to persist channel webhook");
    return res.status(503).json({ error: "Please retry webhook delivery" });
  }
});

export default router;
