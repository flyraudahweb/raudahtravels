import { Router, type Request, type Response, type NextFunction } from "express";
import { getAuth } from "@clerk/express";
import { db, profilesTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  getRegistrationConfig,
  resolveWhatsAppProvider,
  getPublicWhatsAppDigits,
  getPublicTelegramUsername,
} from "../services/registration/config";
import {
  resolvePortalActor,
  createPortalLinkCode,
  listUserChannelLinks,
  unlinkUserChannelById,
} from "../services/registration/ChannelIdentityService";
import type { AiChannel } from "../services/registration/ConversationService";

const router = Router();

interface PublicChannelRegistrationInfo {
  enabled: boolean;
  whatsappEnabled: boolean;
  whatsappProvider: "twilio" | "meta" | null;
  whatsappNumber: string;
  whatsappSandbox: boolean;
  whatsappStartText: string;
  whatsappUrl: string | null;
  telegramEnabled: boolean;
  telegramBotUsername: string;
  telegramUrl: string | null;
}

const TWILIO_SANDBOX_NUMBER = "14155238886";
const TWILIO_SANDBOX_JOIN_TEXT =
  (process.env.TWILIO_WHATSAPP_SANDBOX_JOIN || "Join total-lead").trim() || "Join total-lead";

const DISABLED_CHANNELS: PublicChannelRegistrationInfo = {
  enabled: false,
  whatsappEnabled: false,
  whatsappProvider: null,
  whatsappNumber: "",
  whatsappSandbox: false,
  whatsappStartText: "Hi",
  whatsappUrl: null,
  telegramEnabled: false,
  telegramBotUsername: "",
  telegramUrl: null,
};

async function buildPublicChannelInfo(): Promise<PublicChannelRegistrationInfo> {
  try {
    const config = await getRegistrationConfig();
    const whatsappProvider = resolveWhatsAppProvider(config);
    const whatsappNumber = getPublicWhatsAppDigits(config);
    const telegramBotUsername = getPublicTelegramUsername(config);
    const whatsappEnabled = Boolean(config.enabled && whatsappProvider && whatsappNumber);
    const telegramEnabled = Boolean(
      config.enabled && config.telegramBotToken && config.telegramWebhookSecret && telegramBotUsername,
    );
    const whatsappSandbox = Boolean(
      whatsappEnabled && whatsappProvider === "twilio" && whatsappNumber === TWILIO_SANDBOX_NUMBER,
    );
    const configuredStartText = (config.whatsappStartMessage || "").trim();
    const whatsappStartText = configuredStartText || (whatsappSandbox ? TWILIO_SANDBOX_JOIN_TEXT : "Hi");

    return {
      enabled: config.enabled,
      whatsappEnabled,
      whatsappProvider,
      whatsappNumber,
      whatsappSandbox,
      whatsappStartText,
      whatsappUrl: whatsappEnabled
        ? `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(whatsappStartText)}`
        : null,
      telegramEnabled,
      telegramBotUsername,
      telegramUrl: telegramEnabled ? `https://t.me/${telegramBotUsername}` : null,
    };
  } catch {
    return DISABLED_CHANNELS;
  }
}

async function requireActiveProfile(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId: clerkUserId } = getAuth(req);
    if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

    const profile = await db.query.profilesTable.findFirst({
      where: eq(profilesTable.clerkUserId, clerkUserId),
    });
    if (!profile) return res.status(404).json({ error: "Profile not found" });
    if (profile.accountStatus !== "active") {
      return res.status(403).json({ error: "Account is not active" });
    }

    (req as any).portalProfile = profile;
    return next();
  } catch {
    return res.status(503).json({ error: "Account service temporarily unavailable" });
  }
}

/* ── GET /public/channel-registration — public channel discovery ─────────── */

router.get("/public/channel-registration", async (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=30");
  const info = await buildPublicChannelInfo();
  return res.json(info);
});

/* ── GET /channel-links — current actor role, channels, and linked chats ─── */

router.get("/channel-links", requireActiveProfile as any, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const profile = (req as any).portalProfile as typeof profilesTable.$inferSelect;
    const [actor, channels, links] = await Promise.all([
      resolvePortalActor(profile.id),
      buildPublicChannelInfo(),
      listUserChannelLinks(profile.id),
    ]);

    return res.json({
      role: actor.actorRole,
      profileName: actor.profileName || profile.fullName,
      canDirectBook: actor.canDirectBook,
      agentName: actor.agentName ?? null,
      agentCode: actor.agentCode ?? null,
      channels,
      links: links.map((link) => ({
        id: link.id,
        channel: link.channel,
        channelUserId: link.channelUserId,
        displayLabel: link.displayLabel ?? null,
        linkedVia: link.linkedVia,
        createdAt:
          link.createdAt instanceof Date ? link.createdAt.toISOString() : String(link.createdAt),
      })),
    });
  } catch {
    return res.status(500).json({ error: "Failed to load channel links" });
  }
});

/* ── POST /channel-links/code — generate 1-tap portal link code ──────────── */

router.post("/channel-links/code", requireActiveProfile as any, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const profile = (req as any).portalProfile as typeof profilesTable.$inferSelect;
    const rawChannel = req.body?.channel;
    let channel: AiChannel | undefined;
    if (rawChannel !== undefined && rawChannel !== null && rawChannel !== "") {
      if (rawChannel !== "whatsapp" && rawChannel !== "telegram") {
        return res.status(400).json({ error: "Channel must be 'whatsapp' or 'telegram'" });
      }
      channel = rawChannel;
    }

    const [{ code, expiresAt }, channels] = await Promise.all([
      createPortalLinkCode(profile.id, channel),
      buildPublicChannelInfo(),
    ]);

    const whatsappUrl =
      channels.whatsappEnabled && channels.whatsappNumber
        ? `https://wa.me/${channels.whatsappNumber}?text=${encodeURIComponent(code)}`
        : null;
    const telegramUrl =
      channels.telegramEnabled && channels.telegramBotUsername
        ? `https://t.me/${channels.telegramBotUsername}?start=${encodeURIComponent(code)}`
        : null;

    return res.json({
      code,
      expiresAt: expiresAt.toISOString(),
      whatsappUrl,
      telegramUrl,
    });
  } catch {
    return res.status(500).json({ error: "Failed to generate link code" });
  }
});

/* ── DELETE /channel-links/:id — unlink a connected chat ─────────────────── */

router.delete("/channel-links/:id", requireActiveProfile as any, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const profile = (req as any).portalProfile as typeof profilesTable.$inferSelect;
    const removed = await unlinkUserChannelById(profile.id, req.params.id);
    if (!removed) {
      return res.status(404).json({ error: "Channel link not found" });
    }
    return res.json({ unlinked: true });
  } catch {
    return res.status(500).json({ error: "Failed to unlink channel" });
  }
});

export default router;
