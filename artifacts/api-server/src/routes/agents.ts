import { accountPhone, rolloutStart } from "../lib/accountPhone";
import { agentCommission, commissionRateError } from "../services/commissions/rates";
import { availableFlight, unavailableDeparture } from "../services/registration/departure";
import { assistedPrice, detectPilgrimTypeFromDob } from "../services/registration/pricing";
import { changeAgentStatus } from "../services/agentStatus";
import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";
import { Router } from "express";
import { db } from "@workspace/db";
import {
  agentsTable, commissionsTable, profilesTable, bookingsTable,
  visaApplicationsTable, packagesTable, agentWalletsTable,
  walletTransactionsTable, agentApplicationsTable, agentPackageDiscountsTable,
  paymentsTable, userActivityTable,
} from "@workspace/db";
import { getAuth } from "@clerk/express";
import { eq, and, ne, sql, desc, isNull } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { ownsPrivateDocument, storedDocumentData } from "../lib/privateDocuments";
import {
  getSpecialRequestAddons,
  parseBookingSpecialRequestSnapshots,
  resolveSelectedSpecialRequests,
  specialRequestAddonIdsSchema,
} from "../services/specialRequests";
import { resolveBookingRoom } from "../services/roomUpgradePricing";


const router = Router();

const getProfileByClerkId = activeBookingProfile;

function parsePagination(
  rawLimit: string | undefined,
  rawOffset: string | undefined,
  defaultLimit: number,
) {
  const parsedLimit = Number.parseInt(rawLimit ?? "", 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 200)
    : Math.min(defaultLimit, 200);
  const parsedOffset = Number.parseInt(rawOffset ?? "", 10);
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;
  return { limit, offset };
}

const updateAgentProfileSchema = z
  .object({
    businessName: z.string().trim().min(1, "businessName cannot be empty").max(200).optional(),
    contactPerson: z.string().trim().min(1, "contactPerson cannot be empty").max(200).optional(),
    email: z.string().trim().email("Invalid email address").max(255).optional(),
    phone: z.string().trim().min(1, "phone cannot be empty").max(50).optional(),
  })
  .refine(
    (data) =>
      data.businessName !== undefined ||
      data.contactPerson !== undefined ||
      data.email !== undefined ||
      data.phone !== undefined,
    { message: "At least one profile field is required" },
  );

function toAgentResponse(a: typeof agentsTable.$inferSelect) {
  return {
    id: a.id,
    userId: a.userId,
    businessName: a.businessName,
    contactPerson: a.contactPerson,
    email: a.email,
    phone: a.phone,
    agentCode: a.agentCode,
    commissionRate: Number(a.commissionRate),
    commissionType: a.commissionType,
    walletBalance: 0,
    isVerified: a.status === "active",
    status: a.status,
    createdAt: a.createdAt,
    user: null,
  };
}

/** Returns the agent record if the logged-in user is an active agent, else sends an error response. */
async function ensureActiveAgent(req: any, res: any): Promise<typeof agentsTable.$inferSelect | null> {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) { res.status(401).json({ error: "Unauthorized" }); return null; }
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) { res.status(404).json({ error: "Profile not found" }); return null; }
  if (profile.accountStatus !== "active") {
    res.status(403).json({ error: "Account is not active." });
    return null;
  }
  const agent = await db.query.agentsTable.findFirst({ where: eq(agentsTable.userId, profile.id) });
  if (!agent) { res.status(404).json({ error: "Agent profile not found" }); return null; }
  if (agent.status === "suspended") {
    res.status(403).json({ error: "Your agent account has been suspended. Please contact support." });
    return null;
  }
  if (agent.status === "blocked") {
    res.status(403).json({ error: "Your agent account has been blocked. Please contact support." });
    return null;
  }
  if (agent.status !== "active") {
    res.status(403).json({ error: "Agent account is awaiting approval." });
    return null;
  }
  return agent;
}

// ── Public: Submit agent application (no auth required) ──────────────────────

// SECURITY FIX #10: Rate limit public agent applications (max 3/min per IP, bounded memory)
const MAX_AGENT_APPLY_RATE_ENTRIES = 5000;
const agentApplyRateMap = new Map<string, { count: number; resetAt: number }>();
function rateLimitApply(ip: string): boolean {
  const now = Date.now();
  const entry = agentApplyRateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    if (agentApplyRateMap.size >= MAX_AGENT_APPLY_RATE_ENTRIES) {
      for (const [key, val] of agentApplyRateMap) {
        if (now > val.resetAt) agentApplyRateMap.delete(key);
      }
      if (agentApplyRateMap.size >= MAX_AGENT_APPLY_RATE_ENTRIES) {
        const oldestKey = agentApplyRateMap.keys().next().value;
        if (oldestKey !== undefined) agentApplyRateMap.delete(oldestKey);
      }
    }
    agentApplyRateMap.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 3) return false;
  entry.count++;
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of agentApplyRateMap) {
    if (now > val.resetAt) agentApplyRateMap.delete(key);
  }
}, 5 * 60 * 1000).unref();

router.post("/agents/public-apply", async (req, res) => {
  const clientIp = req.ip ?? req.socket.remoteAddress ?? "unknown";
  if (!rateLimitApply(clientIp)) {
    return res.status(429).json({ error: "Too many requests. Please try again later." });
  }

  const { businessName, contactPerson, email, phone, bio, experienceYears, address, city, state } = req.body;
  if (!businessName || !contactPerson || !email || !phone) {
    return res.status(400).json({ error: "businessName, contactPerson, email and phone are required" });
  }
  const existing = await db.query.agentApplicationsTable.findFirst({
    where: eq(agentApplicationsTable.email, email),
  });
  if (existing) {
    return res.status(409).json({ error: "An application with this email already exists" });
  }
  const [application] = await db.insert(agentApplicationsTable).values({
    id: randomUUID(),
    businessName,
    contactPerson,
    email,
    phone,
    bio: bio || null,
    experienceYears: experienceYears || 0,
    address: address || null,
    city: city || null,
    state: state || null,
  }).returning();
  return res.status(201).json({
    id: application.id,
    status: application.status,
    message: "Application submitted successfully. We will review and contact you.",
  });
});



// ── Agent profile ─────────────────────────────────────────────────────────────

router.get("/agents/profile", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const agent = await db.query.agentsTable.findFirst({
    where: eq(agentsTable.userId, profile.id),
  });
  if (!agent) return res.status(404).json({ error: "Agent profile not found" });

  const wallet = await db.query.agentWalletsTable.findFirst({ where: eq(agentWalletsTable.agentId, agent.id) });
  return res.json({ ...toAgentResponse(agent), walletBalance: Number(wallet?.balance || 0) });
});

router.put("/agents/profile", async (req, res) => {
  const activeAgent = await ensureActiveAgent(req, res);
  if (!activeAgent) return;

  const parsed = updateAgentProfileSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid profile payload" });
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (parsed.data.businessName !== undefined) updates.businessName = parsed.data.businessName;
  if (parsed.data.contactPerson !== undefined) updates.contactPerson = parsed.data.contactPerson;
  if (parsed.data.email !== undefined) updates.email = parsed.data.email;
  if (parsed.data.phone !== undefined) updates.phone = parsed.data.phone;

  const [agent] = await db.update(agentsTable)
    .set(updates)
    .where(eq(agentsTable.id, activeAgent.id))
    .returning();
  if (!agent) return res.status(404).json({ error: "Agent profile not found" });
  return res.json(toAgentResponse(agent));
});

// ── Agent wallet ──────────────────────────────────────────────────────────────

router.get("/agents/wallet", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const agent = await ensureActiveAgent(req, res);
  if (!agent) return;

  const wallet = await db.query.agentWalletsTable.findFirst({ where: eq(agentWalletsTable.agentId, agent.id) });
  const transactions = await db.query.walletTransactionsTable.findMany({
    where: eq(walletTransactionsTable.agentId, agent.id),
    orderBy: [desc(walletTransactionsTable.createdAt)],
    limit: 50,
  });

  return res.json({
    balance: Number(wallet?.balance || 0),
    transactions: transactions.map(t => ({ ...t, amount: Number(t.amount) })),
  });
});

// ── Agent package discounts (what admin has set for this agent) ───────────────

router.get("/agents/package-discounts", async (req, res) => {
  const agent = await ensureActiveAgent(req, res);
  if (!agent) return;

  const discounts = await db.query.agentPackageDiscountsTable.findMany({
    where: eq(agentPackageDiscountsTable.agentId, agent.id),
  });

  return res.json({
    discounts: discounts.map(d => ({ ...d, discountValue: Number(d.discountValue) })),
    commissionRate: Number(agent.commissionRate),
    commissionType: agent.commissionType,
  });
});

// ── Agents list (admin) ───────────────────────────────────────────────────────

router.get("/agents", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const callerProfile = await getProfileByClerkId(clerkUserId);
  if (!callerProfile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(callerProfile, "agents"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { status, limit, offset } = req.query as Record<string, string>;
  const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 200);
  const VALID_AGENT_STATUSES = ["active", "suspended", "blocked", "pending"];
  if (status && !VALID_AGENT_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid agent status filter" });
  }
  const conditions = [];
  if (status) conditions.push(eq(agentsTable.status, status as any));

  const agents = await db.query.agentsTable.findMany({
    where: conditions.length ? and(...conditions) : undefined,
    limit: safeLimit,
    offset: safeOffset,
  });

  const wallets = await db.query.agentWalletsTable.findMany();
  const walletMap = Object.fromEntries(wallets.map(w => [w.agentId, Number(w.balance)]));

  const totalAll = await db.select({ count: sql<number>`count(*)` }).from(agentsTable);
  const totalActive = await db.select({ count: sql<number>`count(*)` }).from(agentsTable).where(eq(agentsTable.status, "active"));
  const totalSuspended = await db.select({ count: sql<number>`count(*)` }).from(agentsTable).where(eq(agentsTable.status, "suspended"));
  const totalBlocked = await db.select({ count: sql<number>`count(*)` }).from(agentsTable).where(eq(agentsTable.status, "blocked"));
  const totalPending = await db.select({ count: sql<number>`count(*)` }).from(agentsTable).where(eq(agentsTable.status, "pending"));

  return res.json({
    agents: agents.map(a => ({ ...toAgentResponse(a), walletBalance: walletMap[a.id] || 0 })),
    total: Number(totalAll[0].count),
    counts: {
      active: Number(totalActive[0].count),
      suspended: Number(totalSuspended[0].count),
      blocked: Number(totalBlocked[0].count),
      pending: Number(totalPending[0].count),
    },
  });
});

// ── Apply as agent (auth required, for signed-in users) ──────────────────────

router.post("/agents/apply", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });
  if (profile.role !== "user") {
    return res.status(403).json({ error: "Only customer accounts can apply to become an agent" });
  }

  const existingAgent = await db.query.agentsTable.findFirst({
    where: eq(agentsTable.userId, profile.id),
  });
  if (existingAgent) {
    return res.status(409).json({ error: "An agent application or account already exists for this user" });
  }

  const { businessName, contactPerson, email, phone } = req.body;
  let agent: typeof agentsTable.$inferSelect;
  try {
    const [inserted] = await db.insert(agentsTable).values({
      id: randomUUID(),
      userId: profile.id,
      businessName: businessName ?? "Pending",
      contactPerson,
      email,
      phone,
      status: "pending",
    }).returning();
    agent = inserted;
  } catch (err: any) {
    const pgCode = err?.cause?.code ?? err?.code;
    if (pgCode === "23505") {
      return res.status(409).json({ error: "An agent application or account already exists for this user" });
    }
    throw err;
  }

  // Log activity
  await db.insert(userActivityTable).values({
    id: randomUUID(),
    userId: profile.id,
    eventType: "agent_application_submitted",
    metadata: { businessName: businessName ?? "Pending", contactPerson, email },
  });

  return res.status(201).json(toAgentResponse(agent));
});

// ── Approve/Reject agent (admin) ──────────────────────────────────────────────

router.put("/agents/:id/approve", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const callerProfile = await getProfileByClerkId(clerkUserId);
  if (!callerProfile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(callerProfile, "agents"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { status, commissionRate } = req.body;
  if (!["active", "suspended", "blocked"].includes(status)) return res.status(400).json({ error: "Invalid agent status" });
  const result = await changeAgentStatus(req.params.id, status, commissionRate ?? undefined);
  if ("error" in result) return res.status(result.code!).json({ error: result.error });
  const { agent } = result;

  return res.json(toAgentResponse(agent));
});

// ── Commissions ───────────────────────────────────────────────────────────────

router.get("/agents/commissions", async (req, res) => {
  const agent = await ensureActiveAgent(req, res);
  if (!agent) return;

  const { status, limit } = req.query as Record<string, string>;
  const { limit: safeLimit } = parsePagination(limit, undefined, 20);
  const VALID_COMMISSION_STATUSES = ["pending", "paid", "cancelled"];
  if (status && status !== "all" && !VALID_COMMISSION_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid commission status filter" });
  }
  const conditions = [eq(commissionsTable.agentId, agent.id)];
  if (status && status !== "all") conditions.push(eq(commissionsTable.status, status as any));

  const [commissions, [totals]] = await Promise.all([
    db.query.commissionsTable.findMany({
      where: and(...conditions),
      orderBy: [desc(commissionsTable.createdAt)],
      limit: safeLimit,
    }),
    db
      .select({
        totalEarned: sql<string>`COALESCE(SUM(CASE WHEN ${commissionsTable.status} <> 'cancelled' THEN ${commissionsTable.amount}::numeric ELSE 0 END), 0)`,
        pendingAmount: sql<string>`COALESCE(SUM(CASE WHEN ${commissionsTable.status} = 'pending' THEN ${commissionsTable.amount}::numeric ELSE 0 END), 0)`,
      })
      .from(commissionsTable)
      .where(eq(commissionsTable.agentId, agent.id)),
  ]);

  return res.json({
    commissions: commissions.map((c) => ({ ...c, amount: Number(c.amount), booking: null })),
    totalEarned: Number(totals?.totalEarned ?? 0),
    pendingAmount: Number(totals?.pendingAmount ?? 0),
  });
});

// ── Agent — Client list (all bookings by this agent) ─────────────────────────

router.get("/agent/clients", async (req, res) => {
  const agent = await ensureActiveAgent(req, res);
  if (!agent) return;

  const { search = "", packageId = "", status = "", limit, offset } = req.query as Record<string, string>;
  const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 200);
  const VALID_BOOKING_STATUSES = ["pending", "confirmed", "cancelled", "completed"];
  if (status && status !== "all" && !VALID_BOOKING_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid booking status filter" });
  }
  const conditions: ReturnType<typeof eq>[] = [
    eq(bookingsTable.agentId, agent.id),
    eq(bookingsTable.isArchived, false),
  ];
  if (status && status !== "all") conditions.push(eq(bookingsTable.status, status as any));
  if (packageId && packageId !== "all") conditions.push(eq(bookingsTable.packageId, packageId));

  // Apply text search at DB level for accurate pagination
  if (search.trim()) {
    const q = `%${search.trim().toLowerCase()}%`;
    conditions.push(
      sql`(
        LOWER(COALESCE(${bookingsTable.fullName}, '')) LIKE ${q}
        OR LOWER(COALESCE(${bookingsTable.passportNumber}, '')) LIKE ${q}
        OR LOWER(COALESCE(${bookingsTable.reference}, '')) LIKE ${q}
        OR LOWER(COALESCE(${bookingsTable.phone}, '')) LIKE ${q}
      )`
    );
  }

  const where = and(...conditions);

  // Get total count for pagination BEFORE applying limit/offset
  const [{ count: totalCount }] = await db.select({ count: sql<number>`count(*)::int` })
    .from(bookingsTable).where(where);

  const bookings = await db.select().from(bookingsTable)
    .where(where)
    .orderBy(desc(bookingsTable.createdAt))
    .limit(safeLimit)
    .offset(safeOffset);

  const bookingIds = bookings.map(b => b.id);
  const packageIds = [...new Set(bookings.map(b => b.packageId).filter(Boolean))] as string[];

  const [visas, packages] = await Promise.all([
    bookingIds.length
      ? db.select().from(visaApplicationsTable)
          .where(sql`${visaApplicationsTable.bookingId} = ANY(ARRAY[${sql.join(bookingIds.map(id => sql`${id}`), sql`, `)}]::text[])`)
      : Promise.resolve([]),
    packageIds.length
      ? db.select().from(packagesTable)
          .where(sql`${packagesTable.id} = ANY(ARRAY[${sql.join(packageIds.map(id => sql`${id}`), sql`, `)}]::text[])`)
      : Promise.resolve([]),
  ]);

  const visaMap = Object.fromEntries(visas.map(v => [v.bookingId, v]));
  const pkgMap = Object.fromEntries(packages.map(p => [p.id, p]));

  const result = bookings.map(b => ({
    id: b.id,
    reference: b.reference,
    status: b.status,
    fullName: b.fullName || [b.civility, b.firstName, b.lastName].filter(Boolean).join(" ") || "—",
    civility: b.civility,
    firstName: b.firstName,
    lastName: b.lastName,
    passportNumber: b.passportNumber,
    passportExpiry: b.passportExpiry,
    passportIssueDate: b.passportIssueDate,
    dateOfBirth: b.dateOfBirth,
    gender: b.gender,
    nationality: b.nationality,
    phone: b.phone,
    email: b.email,
    totalPrice: Number(b.totalPrice),
    amountPaid: Number(b.amountPaid),
    roomPreference: b.roomPreference,
    roomSurcharge: Number(b.roomSurcharge || 0),
    specialRequests: b.specialRequests,
    specialRequestAddons: parseBookingSpecialRequestSnapshots(b.specialRequestAddons),
    specialRequestTotal: Number(b.specialRequestTotal || 0),
    packageId: b.packageId,
    packageName: b.packageId ? pkgMap[b.packageId]?.name : undefined,
    packageType: b.packageId ? pkgMap[b.packageId]?.type : undefined,
    visa: visaMap[b.id]
      ? {
          id: visaMap[b.id].id,
          status: visaMap[b.id].status,
          visaNumber: visaMap[b.id].visaNumber,
          visaDocumentUrl: visaMap[b.id].visaDocumentUrl,
          ticketDocumentUrl: visaMap[b.id].ticketDocumentUrl,
        }
      : null,
    ticketDocumentUrl: b.ticketDocumentUrl,
    createdAt: b.createdAt,
  }));

  return res.json({ clients: result, total: totalCount ?? result.length });
});

// ── Agent — Register a client ─────────────────────────────────────────────────

router.post("/agent/register-client", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });
  if (profile.accountStatus !== "active") {
    return res.status(403).json({ error: "Account is not active" });
  }
  const agent = await db.query.agentsTable.findFirst({ where: eq(agentsTable.userId, profile.id) });
  if (!agent) return res.status(403).json({ error: "Agent account required" });
  if (agent.status !== "active") return res.status(403).json({ error: "Agent account must be active to register clients" });

  const {
    packageId, packageDateId, civility, firstName, lastName,
    passportNumber, passportIssueDate, passportExpiry, passportIssuingAuthority,
    passportCopyUrl, profilePhotoUrl, visaNumber,
    dateOfBirth, placeOfBirth, gender, phone, email, nationality,
    ethnicGroup, maritalStatus, levelOfStudy, occupation,
    address, city, country, roomPreference, departureCity, specialRequests, specialRequestAddonIds,
    partner, underCover, observation,
    emergencyContactName, emergencyContactPhone, emergencyContactRelationship,
    fathersName, mothersName, mahramName, mahramRelationship, mahramPassport,
    paymentMethod, amountPaid, paymentReference, paymentProofUrl,
    checkoutId,
    pilgrimType, parentBookingId, batchId,
  } = req.body;

  if (!packageId) return res.status(400).json({ error: "packageId is required" });
  if (!firstName && !lastName) return res.status(400).json({ error: "At least a first or last name is required" });

  const VALID_PILGRIM_TYPES = ["adult", "child", "infant"] as const;
  const rawPilgrimType =
    pilgrimType === undefined || pilgrimType === null || pilgrimType === ""
      ? "adult"
      : pilgrimType;
  if (
    typeof rawPilgrimType !== "string" ||
    !(VALID_PILGRIM_TYPES as readonly string[]).includes(rawPilgrimType)
  ) {
    return res.status(400).json({
      error: `Invalid pilgrimType. Allowed: ${VALID_PILGRIM_TYPES.join(", ")}`,
    });
  }
  const resolvedPilgrimType = rawPilgrimType as (typeof VALID_PILGRIM_TYPES)[number];

  // Prevent adult -> child/infant (and child -> infant) fare spoofing when a valid ISO DOB is supplied
  const cleanedDob = typeof dateOfBirth === "string" ? dateOfBirth.trim() : "";
  if (cleanedDob && /^\d{4}-\d{2}-\d{2}$/.test(cleanedDob)) {
    const parsedDob = new Date(`${cleanedDob}T00:00:00Z`);
    const todayIso = new Date().toISOString().slice(0, 10);
    if (
      Number.isFinite(parsedDob.getTime()) &&
      parsedDob.toISOString().slice(0, 10) === cleanedDob &&
      cleanedDob <= todayIso
    ) {
      const dobType = detectPilgrimTypeFromDob(cleanedDob, todayIso);
      if (
        (dobType === "adult" && (resolvedPilgrimType === "child" || resolvedPilgrimType === "infant")) ||
        (dobType === "child" && resolvedPilgrimType === "infant")
      ) {
        return res.status(400).json({
          error: `Pilgrim type "${resolvedPilgrimType}" does not match date of birth (expected "${dobType}").`,
        });
      }
    }
  }

  const parsedSpecialRequestIds = specialRequestAddonIdsSchema.safeParse(specialRequestAddonIds);
  if (!parsedSpecialRequestIds.success) {
    return res.status(400).json({ error: "Invalid specialRequestAddonIds selection" });
  }
  const selectedSpecialRequestIds = parsedSpecialRequestIds.data;
  if (checkoutId !== undefined && !z.string().uuid().safeParse(checkoutId).success)
    return res.status(400).json({ error: "Invalid registration checkout" });
  if (paymentMethod === "wallet" && !checkoutId)
    return res.status(400).json({ error: "A registration checkout is required for wallet payments" });
  const checkoutKey = checkoutId
    ? createHash("sha256").update(JSON.stringify(["agent", agent.id, checkoutId.toLowerCase()])).digest("hex")
    : undefined;
  const fingerprint = checkoutKey
    ? createHash("sha256").update(JSON.stringify(Object.entries(req.body).sort(([a], [b]) => a.localeCompare(b)))).digest("hex")
    : undefined;
  const previous = checkoutKey ? await db.query.bookingsTable.findFirst({
    where: and(eq(bookingsTable.checkoutKey, checkoutKey), eq(bookingsTable.agentId, agent.id)),
  }) : undefined;
  const replay = async (saved: typeof bookingsTable.$inferSelect) => {
    if (
      saved.status === "cancelled" ||
      saved.isArchived ||
      (saved.customData as { checkoutFingerprint?: string } | null)?.checkoutFingerprint !== fingerprint
    )
      return res.status(409).json({ error: "This registration was saved already. Resume the payment from Agent Bookings." });
    const pkg = await db.query.packagesTable.findFirst({ where: eq(packagesTable.id, saved.packageId) });
    return res.status(201).json({
      ...(paymentMethod === "wallet" ? { walletDebited: true } : {}),
      id: saved.id,
      reference: saved.reference,
      status: saved.status,
      fullName: saved.fullName,
      packageName: pkg?.name,
      totalPrice: Number(saved.totalPrice),
      specialRequestAddons: parseBookingSpecialRequestSnapshots(saved.specialRequestAddons),
      specialRequestTotal: Number(saved.specialRequestTotal || 0),
    });
  };
  if (previous) return replay(previous);
  const clientPhone = accountPhone(phone);
  if (rolloutStart() !== null && !clientPhone) return res.status(400).json({ error: "Enter the pilgrim’s phone number with country code." });
  if (!(await Promise.all([
    ownsPrivateDocument(passportCopyUrl, "passports", profile.id),
    ownsPrivateDocument(profilePhotoUrl, "photos", profile.id),
  ])).every(Boolean)) return res.status(400).json({ error: "Upload traveller documents using your own private file upload." });

  // Validate paymentProofUrl: allow only actor-owned /api/files/receipts/... or valid image/PDF base64 data URLs
  let validatedPaymentProofUrl: string | null = null;
  if (paymentProofUrl !== undefined && paymentProofUrl !== null && paymentProofUrl !== "") {
    if (typeof paymentProofUrl !== "string") {
      return res.status(400).json({ error: "Invalid payment proof URL." });
    }
    const trimmedProof = paymentProofUrl.trim();
    if (trimmedProof) {
      if (trimmedProof.startsWith("data:")) {
        if (trimmedProof.length > 300_000) {
          return res.status(400).json({ error: "Payment proof file is too large. Please upload via the file uploader." });
        }
        if (!storedDocumentData(trimmedProof)) {
          return res.status(400).json({ error: "Invalid payment proof file. Upload a valid PDF or image receipt." });
        }
      } else if (!(await ownsPrivateDocument(trimmedProof, "receipts", profile.id))) {
        return res.status(400).json({ error: "Upload the payment proof using your own private file upload." });
      }
      validatedPaymentProofUrl = trimmedProof;
    }
  }

  const pkg = await db.query.packagesTable.findFirst({ where: eq(packagesTable.id, packageId) });
  if (!pkg) return res.status(404).json({ error: "Package not found" });
  if (!checkoutKey && (
    (pkg.status && pkg.status !== "active") ||
    !pkg.isActive ||
    (pkg.countdownEnabled && pkg.countdownExpiry && new Date(pkg.countdownExpiry) <= new Date())
  )) {
    return res.status(400).json({ error: "Package registration is closed" });
  }

  // Capacity check — prevent overbooking
  if (!checkoutKey && pkg.capacity && (pkg.currentBookings || 0) >= pkg.capacity) {
    return res.status(409).json({ error: "Package is fully booked — no more capacity available" });
  }

  const walkinUuid = randomUUID();
  const resolvedFullName = [civility, firstName, lastName].filter(Boolean).join(" ");

  const NON_WALLET_PAYMENT_METHODS = ["bank_transfer", "cash", "ussd", "online", "paystack"];
  if (
    paymentMethod !== undefined &&
    paymentMethod !== null &&
    paymentMethod !== "" &&
    paymentMethod !== "wallet" &&
    (typeof paymentMethod !== "string" || !NON_WALLET_PAYMENT_METHODS.includes(paymentMethod))
  ) {
    return res.status(400).json({
      error: `Invalid payment method. Must be wallet or one of: ${NON_WALLET_PAYMENT_METHODS.join(", ")}`,
    });
  }
  if (
    paymentMethod !== "wallet" &&
    typeof paymentReference === "string" &&
    /^WALLET-/i.test(paymentReference.trim())
  ) {
    return res.status(400).json({ error: "That reference is reserved for wallet payments" });
  }

  // SECURITY: Validate amountPaid early (actual clamping happens inside transaction after discount is resolved)
  const hasAmountPaid = amountPaid != null && String(amountPaid).trim() !== "";
  const rawPaid = hasAmountPaid ? Number(amountPaid) : 0;
  if (
    !Number.isFinite(rawPaid) ||
    rawPaid < 0 ||
    rawPaid > 999_999_999_999.99 ||
    (hasAmountPaid && !/^\d+(\.\d{1,2})?$/.test(String(amountPaid).trim()))
  ) {
    return res.status(400).json({
      error: "amountPaid must be a finite non-negative amount up to 999,999,999,999.99 with at most 2 decimal places",
    });
  }

  const nullify = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v) as string | undefined;
  if (rawPaid > 0 && (paymentMethod === "paystack" || paymentMethod === "online"))
    return res.status(400).json({ error: "Paystack payments must be collected in full after registration." });
  const bookingReference = `RDH-${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;

  class AgentRegistrationError extends Error {
    constructor(message: string, readonly status = 400) {
      super(message);
    }
  }

  type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
  async function lockedAgent(tx: Transaction) {
    const [current] = await tx.select({ agency: agentsTable }).from(agentsTable)
      .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
      .where(and(eq(agentsTable.id, agent!.id), eq(agentsTable.userId, profile!.id),
        eq(agentsTable.status, "active"), eq(profilesTable.accountStatus, "active"))).for("share");
    if (!current) throw new AgentRegistrationError("Your agency is unavailable. Refresh and check your access.", 403);
    return current.agency;
  }
  async function checkDeparture(tx: Transaction, pkg: typeof packagesTable.$inferSelect) {
    if (pkg.flightRequired && !packageDateId)
      throw new AgentRegistrationError("Choose a confirmed flight before booking.", 409);
    const flight = packageDateId ? await availableFlight(tx, packageId, pkg.type, packageDateId) : undefined;
    if (flight === false) throw new AgentRegistrationError(unavailableDeparture, 400);
    return flight?.city ?? nullify(departureCity);
  }
  async function validateParent(tx: Transaction) {
    if (!parentBookingId) return;
    const [parent] = await tx.select({ id: bookingsTable.id, flight: bookingsTable.packageDateId }).from(bookingsTable)
      .where(and(eq(bookingsTable.id, parentBookingId), eq(bookingsTable.agentId, agent!.id),
        eq(bookingsTable.packageId, packageId), isNull(bookingsTable.parentBookingId),
        eq(bookingsTable.isArchived, false), sql`${bookingsTable.status} <> 'cancelled'`))
      .for("update");
    if (!parent) throw new AgentRegistrationError("Select an active main booking for this agent and package", 400);
    if ((pilgrimType === "child" || pilgrimType === "infant") && parent.flight !== (packageDateId || null))
      throw new AgentRegistrationError("Select the main traveller's flight for this child.",409);
  }

  // ── Wallet Payment Flow (atomic, race-condition-proof) ─────────────────
  if (paymentMethod === "wallet") {
    let walletPaid = 0;
    let walletReplay = false;

    let booking: any;
    let finalWalletBalance = 0;

    try {
      await db.transaction(async (tx) => {
        await validateParent(tx);
        const agent = await lockedAgent(tx);
        // Serialize debits and retries for this wallet.
        const lockResult = await tx.execute(
          sql`SELECT * FROM agent_wallets WHERE agent_id = ${agent.id} FOR UPDATE`
        );
        const walletRow = (lockResult as any).rows?.[0] ?? (Array.isArray(lockResult) ? lockResult[0] : null);
        if (!walletRow) throw new AgentRegistrationError("Wallet not found. Please contact admin to set up your wallet.", 400);
        const currentBalance = Number((walletRow as any).balance);

        const saved = await tx.query.bookingsTable.findFirst({
          where: and(eq(bookingsTable.checkoutKey, checkoutKey!), eq(bookingsTable.agentId, agent.id)),
        });
        if (saved) { booking = saved; walletReplay = true; return; }

        const [pkg] = await tx.select().from(packagesTable)
          .where(eq(packagesTable.id, packageId)).for("update");
        if (!pkg || !pkg.isActive || pkg.status !== "active")
          throw new AgentRegistrationError("Package is not currently available", 400);
        if (pkg.countdownEnabled && pkg.countdownExpiry && new Date(pkg.countdownExpiry) <= new Date())
          throw new AgentRegistrationError("Package registration is closed", 400);
        if (pkg.capacity && pkg.currentBookings >= pkg.capacity)
          throw new AgentRegistrationError("Package is fully booked — no more capacity available", 409);
        const origin = await checkDeparture(tx, pkg);
        let price = await assistedPrice(tx, pkg.price, pkg.pricingOverrides, resolvedPilgrimType);
        const agentDiscount = await tx.query.agentPackageDiscountsTable.findFirst({
          where: and(
            eq(agentPackageDiscountsTable.agentId, agent.id),
            eq(agentPackageDiscountsTable.packageId, packageId),
          ),
        });
        const priceBeforeDiscount = price;
        if (agentDiscount) {
          const dv = Number(agentDiscount.discountValue);
          if (agentDiscount.discountType === "percentage") {
            price = Math.round((price - (price * dv / 100)) * 100) / 100;
          } else {
            price = Math.max(0, price - dv);
          }
        }
        const discountAmount = agentDiscount ? Math.round((priceBeforeDiscount - price) * 100) / 100 : 0;

        // Apply agent commission as price reduction
        // RULE: Package discount OVERRIDES commission. Commission only applies when no package discount.
        const commRate = Number(agent.commissionRate);
        let commissionAmount = 0;
        if (commRate > 0 && !agentDiscount) {
          const rateErr = commissionRateError(agent.commissionType, commRate);
          if (rateErr) throw new AgentRegistrationError(rateErr, 400);
          commissionAmount = agentCommission(price, agent.commissionType, commRate);
          price = Math.max(0, price - commissionAmount);
        }

        const specialRequestCatalog = await getSpecialRequestAddons(tx);
        const resolvedSpecialRequests = resolveSelectedSpecialRequests(
          specialRequestCatalog,
          selectedSpecialRequestIds,
          pkg.name,
        );
        const assignedRoom = resolveBookingRoom(roomPreference, selectedSpecialRequestIds, resolvedSpecialRequests.addons, pkg.type);
        if (assignedRoom === null) throw new AgentRegistrationError("Please review the room and transport options before booking.", 400);
        const specialRequestTotal = resolvedSpecialRequests.perPilgrimTotalNgn;
        price = Math.round((price + specialRequestTotal) * 100) / 100;
        if (!Number.isFinite(price) || price < 0 || !Number.isFinite(currentBalance))
          throw new AgentRegistrationError("Cannot verify the booking total or wallet balance.", 400);
        // Older clients omit the quote. Current web clients supply it for each traveller.
        if (req.body.expectedWalletAmount !== undefined && req.body.expectedWalletAmount !== price)
          throw new AgentRegistrationError("The package price changed. Refresh and review the new total before paying.", 400);
        walletPaid = price;

        // Check wallet balance against actual discounted price
        if (currentBalance < walletPaid) {
          throw new AgentRegistrationError(`Insufficient wallet balance. Available: ₦${currentBalance.toLocaleString()}, Required: ₦${walletPaid.toLocaleString()}`, 400);
        }

        // Create walk-in user
        const [walkInUser] = await tx.insert(profilesTable).values({
          id: randomUUID(),
          clerkUserId: `walkin-${walkinUuid}`,
          email: (email as string | undefined) || `walkin-${walkinUuid}@raudah.internal`,
          fullName: resolvedFullName || "Walk-in Client",
          phone: clientPhone,
          role: "user",
        }).returning();

        // Create booking
        [booking] = await tx.insert(bookingsTable).values({
          id: randomUUID(), reference: bookingReference, userId: walkInUser.id,
          checkoutKey, customData: { checkoutFingerprint: fingerprint },
          packageId, packageDateId: nullify(packageDateId), agentId: agent.id, status: "confirmed",
          totalPrice: String(price), amountPaid: String(walletPaid), pilgrimCount: 1,
          fullName: resolvedFullName || undefined,
          civility: nullify(civility), firstName: nullify(firstName), lastName: nullify(lastName),
          passportNumber: nullify(passportNumber), passportIssueDate: nullify(passportIssueDate),
          passportExpiry: nullify(passportExpiry), passportIssuingAuthority: nullify(passportIssuingAuthority),
          passportCopyUrl: nullify(passportCopyUrl), profilePhotoUrl: nullify(profilePhotoUrl),
          dateOfBirth: nullify(dateOfBirth), placeOfBirth: nullify(placeOfBirth),
          gender: nullify(gender), phone: nullify(phone), email: nullify(email),
          nationality: nullify(nationality) || "Nigerian", ethnicGroup: nullify(ethnicGroup),
          maritalStatus: nullify(maritalStatus), levelOfStudy: nullify(levelOfStudy),
          occupation: nullify(occupation), address: nullify(address), city: nullify(city),
          country: nullify(country), roomPreference: assignedRoom,
          departureCity: origin, specialRequests: nullify(specialRequests),
          specialRequestAddons: resolvedSpecialRequests.addons,
          specialRequestTotal: (resolvedSpecialRequests.perPilgrimTotalKobo / 100).toFixed(2),
          partner: nullify(partner), underCover: nullify(underCover), observation: nullify(observation),
          visaNumber: nullify(visaNumber),
          emergencyContactName: nullify(emergencyContactName),
          emergencyContactPhone: nullify(emergencyContactPhone),
          emergencyContactRelationship: nullify(emergencyContactRelationship),
          fathersName: nullify(fathersName), mothersName: nullify(mothersName),
          mahramName: nullify(mahramName), mahramRelationship: nullify(mahramRelationship),
          mahramPassport: nullify(mahramPassport),
          roomSurcharge: "0", pilgrimType: resolvedPilgrimType,
          parentBookingId: nullify(parentBookingId), batchId: nullify(batchId),
        }).returning();

        // Increment package capacity
        await tx.update(packagesTable)
          .set({ currentBookings: sql`${packagesTable.currentBookings} + 1` })
          .where(eq(packagesTable.id, packageId));

        // Generate idNumber and Visa Application for fully paid booking
        await tx.execute(sql`
          UPDATE bookings 
          SET id_number = nextval('bookings_id_number_seq') 
          WHERE id = ${booking.id} AND id_number IS NULL
        `);
        await tx.insert(visaApplicationsTable).values({
          id: randomUUID(),
          bookingId: booking.id,
          pilgrimName: booking.fullName ?? null,
          passportNumber: booking.passportNumber ?? null,
          status: "pending",
        });

        // Create verified payment record
        await tx.insert(paymentsTable).values({
          id: randomUUID(), bookingId: booking.id, userId: walkInUser.id,
          amount: String(walletPaid), method: "wallet", status: "verified",
          reference: `WALLET-${bookingReference}`,
          notes: `Paid from agent wallet (${agent.businessName})`,
        });

        // Debit wallet atomically
        const [updatedWallet] = await tx.update(agentWalletsTable)
          .set({ balance: sql`balance - ${walletPaid}`, updatedAt: new Date() })
          .where(eq(agentWalletsTable.agentId, agent.id))
          .returning();
        finalWalletBalance = Number(updatedWallet?.balance || 0);

        // Record wallet transaction
        await tx.insert(walletTransactionsTable).values({
          id: randomUUID(), agentId: agent.id,
          amount: String(-walletPaid), type: "booking_payment",
          reference: `BOOKING-${bookingReference}`,
          description: `Booking for ${resolvedFullName || "Client"} — ${pkg.name}`,
        });

        // Log activity for agent
        await tx.insert(userActivityTable).values({
          id: randomUUID(),
          userId: profile.id,
          eventType: "agent_client_registered",
          packageId,
          bookingId: booking.id,
          metadata: {
            clientName: resolvedFullName, packageName: pkg.name, reference: bookingReference,
            // Payment breakdown
            originalPrice: Number(pkg.price), roomSurcharge: 0,
            specialRequestAddons: resolvedSpecialRequests.addons,
            specialRequestTotal,
            discountAmount,
            discountType: agentDiscount?.discountType || null,
            discountValue: agentDiscount ? Number(agentDiscount.discountValue) : 0,
            commissionAmount, commissionType: agent.commissionType, commissionRate: commRate,
            totalPrice: price, amount: walletPaid, paymentMethod: "wallet",
            pilgrimType: resolvedPilgrimType,
          },
        });

        // Create commission record for this booking (commissionAmount calculated above)
        if (commissionAmount > 0) {
          await tx.insert(commissionsTable).values({
            id: randomUUID(),
            agentId: agent.id,
            bookingId: booking.id,
            amount: String(commissionAmount),
            status: "pending",
          });
        }
      });
    } catch (err: any) {
      if (err instanceof AgentRegistrationError) {
        return res.status(err.status).json({ error: err.message });
      }
      console.error("[agent-register-wallet] Unexpected error:", err);
      return res.status(500).json({ error: "Wallet payment failed" });
    }

    if (walletReplay) return replay(booking);
    return res.status(201).json({
      id: booking.id, reference: booking.reference, status: booking.status,
      fullName: booking.fullName, packageName: pkg.name,
      totalPrice: Number(booking.totalPrice),
      specialRequestAddons: parseBookingSpecialRequestSnapshots(booking.specialRequestAddons),
      specialRequestTotal: Number(booking.specialRequestTotal || 0),
      walletDebited: true, newWalletBalance: finalWalletBalance,
    });
  }

  // Reserve capacity in the same transaction for every payment method.
  let booking: any;

  try {
    await db.transaction(async (tx) => {
      await validateParent(tx);
      const agent = await lockedAgent(tx);
      const [pkg] = await tx.select().from(packagesTable)
        .where(eq(packagesTable.id, packageId)).for("update");
      if (checkoutKey) {
        const saved = await tx.query.bookingsTable.findFirst({
          where: and(eq(bookingsTable.checkoutKey, checkoutKey), eq(bookingsTable.agentId, agent.id)),
        });
        if (saved) { booking = saved; return; }
      }
      if (!pkg || !pkg.isActive || pkg.status !== "active")
        throw new AgentRegistrationError("Package is not currently available", 400);
      if (pkg.countdownEnabled && pkg.countdownExpiry && new Date(pkg.countdownExpiry) <= new Date())
        throw new AgentRegistrationError("Package registration is closed", 400);
      if (pkg.capacity && pkg.currentBookings >= pkg.capacity) {
        throw new AgentRegistrationError("Package is fully booked — no more capacity available", 409);
      }

      const origin = await checkDeparture(tx, pkg);
      // SECURITY: Calculate price inside transaction for atomicity with discount
      let price = await assistedPrice(tx, pkg.price, pkg.pricingOverrides, resolvedPilgrimType);
      const agentDiscount = await tx.query.agentPackageDiscountsTable.findFirst({
        where: and(
          eq(agentPackageDiscountsTable.agentId, agent.id),
          eq(agentPackageDiscountsTable.packageId, packageId),
        ),
      });
      const priceBeforeDiscount = price;
      if (agentDiscount) {
        const dv = Number(agentDiscount.discountValue);
        if (agentDiscount.discountType === "percentage") {
          price = Math.round((price - (price * dv / 100)) * 100) / 100;
        } else {
          price = Math.max(0, price - dv);
        }
      }
      const discountAmount = agentDiscount ? Math.round((priceBeforeDiscount - price) * 100) / 100 : 0;

      // Apply agent commission as price reduction
      // RULE: Package discount OVERRIDES commission. Commission only applies when no package discount.
      const commRate = Number(agent.commissionRate);
      let commissionAmount = 0;
      if (commRate > 0 && !agentDiscount) {
        const rateErr = commissionRateError(agent.commissionType, commRate);
        if (rateErr) throw new AgentRegistrationError(rateErr, 400);
        commissionAmount = agentCommission(price, agent.commissionType, commRate);
        price = Math.max(0, price - commissionAmount);
      }

      const specialRequestCatalog = await getSpecialRequestAddons(tx);
      const resolvedSpecialRequests = resolveSelectedSpecialRequests(
        specialRequestCatalog,
        selectedSpecialRequestIds,
        pkg.name,
      );
      const assignedRoom = resolveBookingRoom(roomPreference, selectedSpecialRequestIds, resolvedSpecialRequests.addons, pkg.type);
      if (assignedRoom === null) throw new AgentRegistrationError("Please review the room and transport options before booking.", 400);
      const specialRequestTotal = resolvedSpecialRequests.perPilgrimTotalNgn;
      price = Math.round((price + specialRequestTotal) * 100) / 100;
      const clampedPaid = Math.min(rawPaid, price);

      const [walkInUser] = await tx.insert(profilesTable).values({
        id: randomUUID(),
        clerkUserId: `walkin-${walkinUuid}`,
        email: (email as string | undefined) || `walkin-${walkinUuid}@raudah.internal`,
        fullName: resolvedFullName || "Walk-in Client",
          phone: clientPhone,
        role: "user",
      }).returning();

      [booking] = await tx.insert(bookingsTable).values({
        id: randomUUID(),
        reference: bookingReference,
        checkoutKey,
        customData: checkoutKey ? { checkoutFingerprint: fingerprint } : undefined,
        userId: walkInUser.id,
        packageId,
        packageDateId: nullify(packageDateId),
        agentId: agent.id,
        status: "pending",
        totalPrice: String(price),
        // Non-wallet payments (cash, bank_transfer, online) start with amountPaid=0.
        // The payment record is created as "pending" below and must be verified by admin.
        // Only wallet payments are auto-verified at registration time.
        amountPaid: "0",
        pilgrimCount: 1,
        fullName: resolvedFullName || undefined,
        civility: nullify(civility),
        firstName: nullify(firstName),
        lastName: nullify(lastName),
        passportNumber: nullify(passportNumber),
        passportIssueDate: nullify(passportIssueDate),
        passportExpiry: nullify(passportExpiry),
        passportIssuingAuthority: nullify(passportIssuingAuthority),
        passportCopyUrl: nullify(passportCopyUrl),
        profilePhotoUrl: nullify(profilePhotoUrl),
        dateOfBirth: nullify(dateOfBirth),
        placeOfBirth: nullify(placeOfBirth),
        gender: nullify(gender),
        phone: nullify(phone),
        email: nullify(email),
        nationality: nullify(nationality) || "Nigerian",
        ethnicGroup: nullify(ethnicGroup),
        maritalStatus: nullify(maritalStatus),
        levelOfStudy: nullify(levelOfStudy),
        occupation: nullify(occupation),
        address: nullify(address),
        city: nullify(city),
        country: nullify(country),
        roomPreference: assignedRoom,
        departureCity: origin,
        specialRequests: nullify(specialRequests),
        specialRequestAddons: resolvedSpecialRequests.addons,
        specialRequestTotal: (resolvedSpecialRequests.perPilgrimTotalKobo / 100).toFixed(2),
        partner: nullify(partner),
        underCover: nullify(underCover),
        observation: nullify(observation),
        visaNumber: nullify(visaNumber),
        emergencyContactName: nullify(emergencyContactName),
        emergencyContactPhone: nullify(emergencyContactPhone),
        emergencyContactRelationship: nullify(emergencyContactRelationship),
        fathersName: nullify(fathersName),
        mothersName: nullify(mothersName),
        mahramName: nullify(mahramName),
        mahramRelationship: nullify(mahramRelationship),
        mahramPassport: nullify(mahramPassport),
        roomSurcharge: "0",
        pilgrimType: resolvedPilgrimType,
        parentBookingId: nullify(parentBookingId),
        batchId: nullify(batchId),
      }).returning();

      await tx.update(packagesTable)
        .set({ currentBookings: sql`${packagesTable.currentBookings} + 1` })
        .where(eq(packagesTable.id, packageId));

      await tx.insert(visaApplicationsTable).values({
        id: randomUUID(),
        bookingId: booking.id,
        pilgrimName: booking.fullName ?? null,
        passportNumber: booking.passportNumber ?? null,
        status: "awaiting_payment",
      });

      if (clampedPaid > 0 && !["online", "paystack"].includes(paymentMethod ?? "")) {
        await tx.insert(paymentsTable).values({
          id: randomUUID(),
          bookingId: booking.id,
          userId: walkInUser.id,
          amount: String(clampedPaid),
          method: paymentMethod || "cash",
          status: "pending",
          reference: paymentReference || `INIT-${booking.reference}`,
          proofUrl: validatedPaymentProofUrl,
          notes: "Initial payment during agent registration",
        });
      }

      // Log activity for agent
      await tx.insert(userActivityTable).values({
        id: randomUUID(),
        userId: profile.id,
        eventType: "agent_client_registered",
        packageId,
        bookingId: booking.id,
        metadata: {
          clientName: resolvedFullName, packageName: pkg.name, reference: bookingReference,
          // Payment breakdown
          originalPrice: Number(pkg.price), roomSurcharge: 0,
          specialRequestAddons: resolvedSpecialRequests.addons,
          specialRequestTotal,
          discountAmount,
          discountType: agentDiscount?.discountType || null,
          discountValue: agentDiscount ? Number(agentDiscount.discountValue) : 0,
          commissionAmount, commissionType: agent.commissionType, commissionRate: commRate,
          totalPrice: price, amount: clampedPaid, paymentMethod: paymentMethod || "cash",
          pilgrimType: resolvedPilgrimType,
        },
      });

      // Create commission record for this booking (commissionAmount calculated above)
      if (commissionAmount > 0) {
        await tx.insert(commissionsTable).values({
          id: randomUUID(),
          agentId: agent.id,
          bookingId: booking.id,
          amount: String(commissionAmount),
          status: "pending",
        });
      }
    });
  } catch (err: any) {
    if (checkoutKey && (err.cause?.code ?? err.code) === "23505") {
      const saved = await db.query.bookingsTable.findFirst({
        where: and(eq(bookingsTable.checkoutKey, checkoutKey), eq(bookingsTable.agentId, agent.id)),
      });
      if (saved) return replay(saved);
    }
    if (err instanceof AgentRegistrationError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error("[agent-register-client] Unexpected error:", err);
    return res.status(500).json({ error: "Registration failed" });
  }

  if (checkoutKey) return replay(booking);
  return res.status(201).json({
    id: booking.id,
    reference: booking.reference,
    status: booking.status,
    fullName: booking.fullName,
    packageName: pkg.name,
    totalPrice: Number(booking.totalPrice),
    specialRequestAddons: parseBookingSpecialRequestSnapshots(booking.specialRequestAddons),
    specialRequestTotal: Number(booking.specialRequestTotal || 0),
  });
});

// ── Agent — Client Visas ──────────────────────────────────────────────────────

router.get("/agent/visas", async (req, res) => {
  const agent = await ensureActiveAgent(req, res);
  if (!agent) return;

  const { limit, offset } = req.query as Record<string, string>;
  const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 200);

  const [rows, [totalRow], groupedCounts] = await Promise.all([
    db
      .select({
        visa: visaApplicationsTable,
        bookingRef: bookingsTable.reference,
        fullName: bookingsTable.fullName,
        packageName: packagesTable.name,
      })
      .from(visaApplicationsTable)
      .innerJoin(bookingsTable, and(
        eq(visaApplicationsTable.bookingId, bookingsTable.id),
        eq(bookingsTable.agentId, agent.id),
        eq(bookingsTable.isArchived, false),
        ne(bookingsTable.status, "cancelled"),
      ))
      .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
      .orderBy(desc(visaApplicationsTable.createdAt))
      .limit(safeLimit)
      .offset(safeOffset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(visaApplicationsTable)
      .innerJoin(bookingsTable, and(
        eq(visaApplicationsTable.bookingId, bookingsTable.id),
        eq(bookingsTable.agentId, agent.id),
        eq(bookingsTable.isArchived, false),
        ne(bookingsTable.status, "cancelled"),
      )),
    db
      .select({
        status: visaApplicationsTable.status,
        count: sql<number>`count(*)::int`,
      })
      .from(visaApplicationsTable)
      .innerJoin(bookingsTable, and(
        eq(visaApplicationsTable.bookingId, bookingsTable.id),
        eq(bookingsTable.agentId, agent.id),
        eq(bookingsTable.isArchived, false),
        ne(bookingsTable.status, "cancelled"),
      ))
      .groupBy(visaApplicationsTable.status),
  ]);

  const statusCounts = { pending: 0, submitted: 0, approved: 0, rejected: 0 };
  for (const row of groupedCounts) {
    const k = String(row.status || "");
    if (k === "pending" || k === "submitted" || k === "approved" || k === "rejected") {
      statusCounts[k] = Number(row.count ?? 0);
    }
  }

  return res.json({
    visas: rows.map(r => ({ ...r.visa, bookingRef: r.bookingRef, fullName: r.fullName, packageName: r.packageName })),
    total: Number(totalRow?.count ?? 0),
    statusCounts,
  });
});

export default router;
