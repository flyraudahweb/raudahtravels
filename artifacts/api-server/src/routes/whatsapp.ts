import { applyTwilioStatus } from "../services/channels/deliveryStatus";
import { timingSafeEqual } from "node:crypto";
import { Router, urlencoded, type IRouter, type Request, type Response } from "express";
import { getRegistrationConfig, resolveWhatsAppProvider } from "../services/registration/config";
import { WhatsAppAdapter } from "../services/channels/WhatsAppAdapter";
import { TwilioWhatsAppAdapter } from "../services/channels/TwilioWhatsAppAdapter";
import { enqueueInbound } from "../services/channels/ChannelQueue";
import { allowChannelMessage } from "../services/channels/channelRateLimit";

const router: IRouter = Router();
const formParser = urlencoded({
  extended: false,
  limit: "1mb",
  verify: (req, _res, buf) => {
    (req as any).rawBody = buf;
  },
});

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

/** Meta's one-time webhook verification handshake. */
router.get("/whatsapp/webhook", async (req, res) => {
  let verifyToken = "";
  try {
    ({ whatsappVerifyToken: verifyToken } = await getRegistrationConfig());
  } catch {
    req.log?.error("Failed to load WhatsApp verify token");
    return res.status(503).json({ error: "Please retry webhook verification" });
  }

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (
    mode === "subscribe" &&
    typeof token === "string" &&
    verifyToken &&
    timingSafeStringEqual(token, verifyToken)
  ) {
    return res.status(200).type("text/plain").send(String(challenge ?? ""));
  }
  return res.sendStatus(403);
});

async function handleWhatsAppWebhook(req: Request, res: Response, forceTwilio: boolean) {
  let config;
  try {
    config = await getRegistrationConfig();
  } catch {
    req.log?.error("Failed to load WhatsApp webhook configuration");
    return res.status(503).json({ error: "Please retry webhook delivery" });
  }

  const resolvedProvider = resolveWhatsAppProvider(config);
  const hasTwilioHeader = Boolean(req.headers["x-twilio-signature"]);
  const isFormEncoded = Boolean(req.is("application/x-www-form-urlencoded"));
  const isTwilioPayload = forceTwilio || hasTwilioHeader || isFormEncoded;

  if (!config.enabled || !resolvedProvider) {
    if (isTwilioPayload) {
      return res.status(200).type("text/xml").send("<Response/>");
    }
    return res.sendStatus(200);
  }

  // Enforce active provider match so dual-configured credentials cannot poison
  // the queue with payloads/media references from the inactive provider.
  if (resolvedProvider === "twilio" && !isTwilioPayload) {
    return res.sendStatus(200);
  }
  if (resolvedProvider === "meta" && isTwilioPayload) {
    return res.status(200).type("text/xml").send("<Response/>");
  }

  const useTwilio = resolvedProvider === "twilio";

  let verified = false;
  try {
    if (useTwilio) {
      const baseUrl = (process.env.APP_URL || `${req.protocol}://${req.get("host") ?? ""}`).replace(/\/+$/, "");
      const webhookUrl = `${baseUrl}${req.originalUrl}`;
      verified = await TwilioWhatsAppAdapter.verifyWebhook({
        headers: req.headers as Record<string, unknown>,
        rawBody: (req as any).rawBody as Buffer | undefined,
        body: req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : undefined,
        url: webhookUrl,
      });
    } else {
      const rawBody = (req as any).rawBody as Buffer | undefined;
      verified = await WhatsAppAdapter.verifyWebhook({
        headers: req.headers as Record<string, unknown>,
        rawBody,
      });
    }
  } catch {
    req.log?.error("Failed to verify WhatsApp webhook");
    return res.status(503).json({ error: "Please retry webhook delivery" });
  }

  if (!verified) {
    return res.status(401).json({ error: "Invalid signature" });
  }

  if (!allowChannelMessage("whatsapp-ip", req.ip ?? "unknown", 1500)) {
    if (useTwilio) {
      return res.status(429).type("text/xml").send("<Response/>");
    }
    return res.sendStatus(429);
  }

  try {
    const messages = useTwilio
      ? TwilioWhatsAppAdapter.parseInbound(req.body)
      : WhatsAppAdapter.parseInbound(req.body);
    if (messages.length > 100) return res.status(413).json({ error: "Too many messages" });
    if (messages.length > 0) {
      await enqueueInbound(messages);
    }
    if (useTwilio) {
      return res.status(200).type("text/xml").send("<Response/>");
    }
    return res.status(200).json({ received: true });
  } catch {
    req.log?.error("Failed to persist channel webhook");
    return res.status(503).json({ error: "Please retry webhook delivery" });
  }
}

// Keep status webhooks separate from inbound chat, including when intake is paused.
router.post("/whatsapp/twilio/status", formParser, async (req,res) => {
  const base = process.env.APP_URL?.replace(/\/+$/, "");
  if (!base || !req.is("application/x-www-form-urlencoded") || typeof req.query.id !== "string")
    return res.sendStatus(400);
  try {
    const config = await getRegistrationConfig();
    if (!config.twilioAccountSid || req.body?.AccountSid !== config.twilioAccountSid ||
        !await TwilioWhatsAppAdapter.verifyWebhook({
          headers:req.headers, body:req.body, url:base + req.originalUrl,
        })) return res.sendStatus(401);
    await applyTwilioStatus(req.query.id, req.body);
    return res.sendStatus(204);
  } catch {
    return res.sendStatus(503);
  }
});

router.post("/whatsapp/webhook", formParser, (req, res) => handleWhatsAppWebhook(req, res, false));
router.post("/whatsapp/twilio/webhook", formParser, (req, res) => handleWhatsAppWebhook(req, res, true));

export default router;
