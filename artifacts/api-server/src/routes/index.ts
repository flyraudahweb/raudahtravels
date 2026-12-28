import packageFollowups from "./packageFollowups";
import { Router, type IRouter } from "express";
import { getAuth } from "@clerk/express";
import { db } from "@workspace/db";
import { siteSettingsTable, contactMessagesTable, bankAccountsTable, bookingFormFieldsTable } from "@workspace/db";
import { eq, and, desc, inArray } from "drizzle-orm";
import { randomUUID } from "crypto";
import healthRouter from "./health";
import documentLibraryRouter from "./documentLibrary";
import authRouter from "./auth";
import packagesRouter from "./packages";
import bookingsRouter from "./bookings";
import paymentsRouter from "./payments";
import notificationsRouter from "./notifications";
import supportRouter from "./support";
import agentsRouter from "./agents";
import commissionPaymentsRouter from "./commissionPayments";
import documentsRouter from "./documents";
import dashboardRouter from "./dashboard";
import adminRouter from "./admin";
import ehajjRouter from "./ehajj";
import aiRouter from "./ai";
import backupRouter from "./backup";
import uploadRouter from "./upload";
import whatsappRouter from "./whatsapp";
import telegramRouter from "./telegram";
import aiRegistrationRouter from "./ai-registration";
import channelLinksRouter from "./channel-links";
import { getPackagePaystackKeys, packagePaystackMode, packageSalesModeAllowed } from "../services/payments/packagePaystack";
import { normalizeSpecialRequestAddons, SPECIAL_REQUEST_ADDONS_SETTING_KEY } from "../services/specialRequests";
import { roomPrices } from "../services/roomUpgradePricing";

const router: IRouter = Router();

// Older clients still request this route. Keep the test alert off until usage is metered.
router.get("/account/storage-notice", (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Sign in required" });

  return res.json({ notice: null });
});

function getWebhookUrl(): string {
  const appUrl = process.env.APP_URL ?? "";
  return appUrl ? `${appUrl.replace(/\/+$/, "")}/api/payments/paystack/webhook` : "";
}

router.get("/config", async (_req, res) => {
  const { enabled, publicKey, secretKey } = await getPackagePaystackKeys();
  const mode = packagePaystackMode(secretKey);
  const paystackPublicKey = typeof publicKey === "string" && /^pk_(test|live)_[A-Za-z0-9]+$/.test(publicKey) ? publicKey : "";
  const paystackEnabled = enabled && packageSalesModeAllowed(mode);
  return res.json({ paystackPublicKey, webhookUrl: getWebhookUrl(), paystackEnabled });
});

router.get("/public/settings", async (_req, res) => {
  try {
    const PUBLIC_KEYS = new Set([
      "contact_info", "social_links", "trust_badges", "landing_video_url", "landing_hero",
      "leadership_team", "landing_stats", "about_stats",
      "child_infant_pricing", SPECIAL_REQUEST_ADDONS_SETTING_KEY,
    ]);
    const rows = await db.query.siteSettingsTable.findMany({ where: inArray(siteSettingsTable.key, [...PUBLIC_KEYS]) });
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      if (PUBLIC_KEYS.has(row.key)) result[row.key] = row.value;
    }
    result[SPECIAL_REQUEST_ADDONS_SETTING_KEY] = normalizeSpecialRequestAddons(
      result[SPECIAL_REQUEST_ADDONS_SETTING_KEY],
    ).map(item => item.id === "two_person_room" ? { ...item, roomPrices: roomPrices } : item);
    return res.json(result);
  } catch (err) {
    console.error("Public settings error:", err);
    return res.status(500).json({ error: "Failed to load settings" });
  }
});

// Public bank accounts (active only, no auth required — needed for payment instructions)
router.get("/bank-accounts", async (_req, res) => {
  try {
    const accounts = await db.query.bankAccountsTable.findMany({
      where: eq(bankAccountsTable.isActive, true),
      orderBy: bankAccountsTable.createdAt,
    });
    return res.json({ accounts });
  } catch {
    return res.json({ accounts: [] });
  }
});

// Public booking form fields (for user booking wizard)
router.get("/public/booking-form-fields", async (req, res) => {
  try {
    const { appliesTo } = req.query as Record<string, string>;
    const conditions: any[] = [];
    if (appliesTo) conditions.push(eq(bookingFormFieldsTable.appliesTo, appliesTo));

    const fields = await db.query.bookingFormFieldsTable.findMany({
      where: conditions.length ? and(...conditions) : undefined,
      orderBy: bookingFormFieldsTable.sortOrder,
    });
    return res.json({ fields });
  } catch {
    return res.status(500).json({ error: "Failed to load form fields" });
  }
});

// SECURITY FIX #9: Simple in-memory rate limiter for public endpoints
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
function rateLimit(ip: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxRequests) return false;
  entry.count++;
  return true;
}
// Clean up stale entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of rateLimitMap) {
    if (now > val.resetAt) rateLimitMap.delete(key);
  }
}, 5 * 60 * 1000).unref();

router.post("/contact", async (req, res) => {
  try {
    const clientIp = req.ip ?? req.socket.remoteAddress ?? "unknown";
    if (!rateLimit(clientIp, 5, 60_000)) {
      return res.status(429).json({ error: "Too many requests. Please try again later." });
    }

    const { name, email, phone, subject, message } = req.body ?? {};
    if (!name || !message) return res.status(400).json({ error: "Name and message are required" });
    const cap = (value: unknown, max: number) => String(value).trim().slice(0, max);
    if (email && !/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(String(email).trim()))
      return res.status(400).json({ error: "Enter a valid email address" });
    await db.insert(contactMessagesTable).values({
      id: randomUUID(),
      name: cap(name, 120),
      email: email ? cap(email, 320) : null,
      phone: phone ? cap(phone, 40) : null,
      subject: subject ? cap(subject, 200) : "General Enquiry",
      message: cap(message, 5000),
      status: "unread",
    });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ error: "Failed to save message" });
  }
});

router.use(healthRouter);
router.use(authRouter);
router.use(packagesRouter);
router.use(bookingsRouter);
router.use(paymentsRouter);
router.use(notificationsRouter);
router.post("/package-followups/callback", (req,res,next) => {
  if (!rateLimit("callback:" + (req.ip ?? req.socket.remoteAddress), 5, 3600000)) return res.sendStatus(429);
  return next();
});
router.use("/package-followups", packageFollowups);
router.use(supportRouter);
router.use(aiRouter);
router.use(agentsRouter);
router.use(commissionPaymentsRouter);
router.use(documentsRouter);
router.use(documentLibraryRouter);
router.use(dashboardRouter);
router.use(uploadRouter);
router.use(whatsappRouter);
router.use(telegramRouter);
router.use(aiRegistrationRouter);
router.use(channelLinksRouter);
router.use(ehajjRouter);
router.use(adminRouter);
router.use(backupRouter);

export default router;
