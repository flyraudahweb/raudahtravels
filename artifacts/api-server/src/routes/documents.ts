import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";
import { ownsPrivateDocument } from "../lib/privateDocuments";
import { Router } from "express";
import { db } from "@workspace/db";
import { agentsTable, bookingsTable, documentsTable } from "@workspace/db";
import { getAuth } from "@clerk/express";
import { desc, eq, and, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { z } from "zod";
import { ehajjDocumentPath, openEhajjDocument } from "../services/ehajjDocuments";

const router = Router();

router.use("/documents", (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});

const getProfileByClerkId = activeBookingProfile;

const CUSTOMER_UPLOADABLE_DOCUMENT_TYPES = [
  "passport",
  "vaccine_certificate",
  "payment_receipt",
] as const;

const VALID_DOCUMENT_TYPES = [
  "passport",
  "vaccine_certificate",
  "visa",
  "flight_ticket",
  "hotel_voucher",
  "booking_confirmation",
  "payment_receipt",
  "pre_departure_guide",
] as const;

const SAFE_PRIVATE_FILE_URL_REGEX = /^\/api\/files\/(documents|passports|receipts)\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,179}$/;

const createDocumentSchema = z.object({
  bookingId: z.string().trim().min(1).max(128).optional(),
  type: z.enum(CUSTOMER_UPLOADABLE_DOCUMENT_TYPES),
  url: z.string().trim().min(1).max(2048).regex(SAFE_PRIVATE_FILE_URL_REGEX, "Invalid document URL"),
  fileName: z.string().trim().min(1).max(255).optional(),
});

router.get("/documents", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const { bookingId, type, limit, offset } = req.query as Record<string, string>;
  if (type && type !== "all" && !(VALID_DOCUMENT_TYPES as readonly string[]).includes(type)) {
    return res.status(400).json({ error: "Invalid document type filter" });
  }
  const parsedLimit = Number.parseInt(limit ?? "", 10);
  const safeLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 200)
    : 100;
  const parsedOffset = Number.parseInt(offset ?? "", 10);
  const safeOffset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  const conditions = [eq(documentsTable.userId, profile.id)];
  if (bookingId) conditions.push(eq(documentsTable.bookingId, bookingId));
  if (type && type !== "all") conditions.push(eq(documentsTable.type, type as (typeof VALID_DOCUMENT_TYPES)[number]));

  const docs = await db.query.documentsTable.findMany({
    where: and(...conditions),
    orderBy: [desc(documentsTable.createdAt), desc(documentsTable.id)],
    limit: safeLimit,
    offset: safeOffset,
  });
  const total = await db.select({ count: sql<number>`count(*)` }).from(documentsTable).where(and(...conditions));
  return res.json({ documents: docs, total: Number(total[0].count) });
});

router.post("/documents", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const parsed = createDocumentSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid document submission", details: parsed.error.issues });
  }
  const { bookingId, type, url, fileName } = parsed.data;

  const folderMatch = SAFE_PRIVATE_FILE_URL_REGEX.exec(url);
  if (!folderMatch || !(await ownsPrivateDocument(url, folderMatch[1], profile.id))) {
    return res.status(400).json({ error: "Upload the document using your own private file upload." });
  }

  if (bookingId) {
    const booking = await db.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, bookingId),
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    let allowed = booking.userId === profile.id || (await hasStaffGrant(profile, "passports", "bookings"));
    if (!allowed && booking.agentId && profile.role === "agent") {
      const agent = await db.query.agentsTable.findFirst({
        where: and(eq(agentsTable.id, booking.agentId), eq(agentsTable.userId, profile.id), eq(agentsTable.status, "active")),
      });
      allowed = !!agent;
    }
    if (!allowed) return res.status(403).json({ error: "Forbidden" });
  }

  const [doc] = await db.insert(documentsTable).values({
    id: randomUUID(), userId: profile.id, bookingId: bookingId ?? null, type, url, status: "pending", fileName,
  }).returning();

  return res.status(201).json(doc);
});

router.get("/documents/:id/ehajj-download", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Sign in to download your document." });
  const profile = await getProfileByClerkId(userId);
  if (profile?.accountStatus !== "active") return res.status(403).json({ error: "Account access is unavailable." });
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) return res.status(404).json({ error: "Document not found." });
  const document = await db.query.documentsTable.findFirst({ where: and(
    eq(documentsTable.id, id.data),
    eq(documentsTable.userId, profile.id),
    eq(documentsTable.status, "approved"),
    eq(documentsTable.url, ehajjDocumentPath(id.data)),
  ) });
  if (!document?.bookingId) return res.status(404).json({ error: "Document not found." });
  const booking = await db.query.bookingsTable.findFirst({
    columns: { id: true },
    where: and(eq(bookingsTable.id, document.bookingId), eq(bookingsTable.userId, profile.id)),
  });
  if (!booking) return res.status(404).json({ error: "Document not found." });
  try {
    const pdf = await openEhajjDocument(document.id);
    res.attachment(document.type.replaceAll("_", "-") + ".pdf");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.type("application/pdf").send(pdf);
  } catch {
    return res.status(503).json({ error: "This document is temporarily unavailable. Please contact support." });
  }
});

// Users can view their own document records. Staff access to metadata uses the existing admin policy.
router.get("/documents/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const doc = await db.query.documentsTable.findFirst({ where: eq(documentsTable.id, req.params.id) });
  if (!doc) return res.status(404).json({ error: "Document not found" });

  const isAdmin = (await hasStaffGrant(profile, "passports"));
  if (!isAdmin && doc.userId !== profile.id) {
    return res.status(403).json({ error: "Forbidden" });
  }

  return res.json(doc);
});

export default router;
