import { Router } from "express";
import { db } from "@workspace/db";
import {
  bookingsTable, paymentsTable, notificationsTable,
  packagesTable, profilesTable, agentsTable, commissionsTable,
  supportTicketsTable, visaApplicationsTable, bookingAmendmentRequestsTable,
  agentWalletsTable, flightBookingsTable, hotelBookingsTable,
} from "@workspace/db";
import { randomUUID } from "crypto";
import { getAuth } from "@clerk/express";
import { eq, and, ne, sql, desc, inArray } from "drizzle-orm";
import { z } from "zod";

import { activeBookingProfile as getProfileByClerkId, hasStaffGrant } from "../lib/bookingAccess";

const amendmentFieldValueSchema = z.union([
  z.string().trim().min(1).max(2000),
  z.object({
    old: z.string().max(2000).optional(),
    new: z.string().trim().min(1).max(2000),
  }).strict(),
]);

const amendmentRequestSchema = z.object({
  bookingId: z.string().trim().min(1).max(128),
  requestedChanges: z.object({
    phone: amendmentFieldValueSchema.optional(),
    address: amendmentFieldValueSchema.optional(),
    emergencyContactName: amendmentFieldValueSchema.optional(),
    emergencyContactPhone: amendmentFieldValueSchema.optional(),
    emergencyContactRelationship: amendmentFieldValueSchema.optional(),
    specialRequests: amendmentFieldValueSchema.optional(),
    departureCity: amendmentFieldValueSchema.optional(),
  }).strict().refine((changes) => Object.keys(changes).length > 0, {
    message: "At least one editable field change is required",
  }),
});

const router = Router();
router.use(["/dashboard", "/my-visa"], (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

router.get("/dashboard/summary", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const myBookings = await db.query.bookingsTable.findMany({
    where: and(eq(bookingsTable.userId, profile.id), eq(bookingsTable.isArchived, false)),
  });

  const myPayments = await db.query.paymentsTable.findMany({
    where: and(eq(paymentsTable.userId, profile.id), eq(paymentsTable.isArchived, false)),
    orderBy: [desc(paymentsTable.createdAt)],
    limit: 5,
  });

  const myNotifications = await db.query.notificationsTable.findMany({
    where: and(eq(notificationsTable.userId, profile.id), eq(notificationsTable.isRead, false)),
  });

  const totalAmountPaid = myBookings.reduce((s, b) => s + Number(b.amountPaid), 0);
  const totalAmountDue = myBookings
    .filter((b) => b.status !== "cancelled")
    .reduce((s, b) => s + Math.max(0, Number(b.totalPrice) - Number(b.amountPaid)), 0);

  const upcomingRows = myBookings.filter((b) => b.status === "confirmed").slice(0, 3);
  const upcomingPkgIds = [...new Set(upcomingRows.map((b) => b.packageId).filter(Boolean))];
  const upcomingPkgs = upcomingPkgIds.length
    ? await db.query.packagesTable.findMany({
        where: inArray(packagesTable.id, upcomingPkgIds),
      })
    : [];
  const upcomingPkgMap = new Map(upcomingPkgs.map((p) => [p.id, p]));

  return res.json({
    totalBookings: myBookings.length,
    confirmedBookings: myBookings.filter((b) => b.status === "confirmed").length,
    pendingBookings: myBookings.filter((b) => b.status === "pending").length,
    totalAmountPaid,
    totalAmountDue,
    upcomingDepartures: upcomingRows.map((b) => {
      const pkg = b.packageId ? upcomingPkgMap.get(b.packageId) : undefined;
      return {
        ...b,
        totalPrice: Number(b.totalPrice),
        amountPaid: Number(b.amountPaid),
        package: pkg ? { id: pkg.id, name: pkg.name, departureDate: pkg.departureDate } : null,
        user: null,
      };
    }),
    recentPayments: myPayments.map((p) => ({ ...p, amount: Number(p.amount), booking: null })),
    unreadNotifications: myNotifications.length,
  });
});

router.get("/dashboard/admin-overview", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const callerProfile = await getProfileByClerkId(clerkUserId);
  if (!callerProfile) return res.status(404).json({ error: "Profile not found" });
  if (!await hasStaffGrant(callerProfile, "overview")) {
    return res.status(403).json({ error: "Admin access required" });
  }

  const allBookings = await db.query.bookingsTable.findMany({ where: eq(bookingsTable.isArchived, false) });
  const allPayments = await db.query.paymentsTable.findMany({ where: eq(paymentsTable.isArchived, false) });
  const allPackages = await db.query.packagesTable.findMany();
  const allAgents = await db.query.agentsTable.findMany();
  const allTickets = await db.query.supportTicketsTable.findMany();

  const totalRevenue = allPayments.filter((p) => p.status === "verified").reduce((s, p) => s + Number(p.amount), 0);
  const pendingPayments = allPayments.filter((p) => p.status === "pending").length;

  const revenueByMonth: { month: string; revenue: number }[] = [];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const label = months[d.getMonth()];
    const revenue = allPayments
      .filter((p) => {
        const pd = new Date(p.createdAt);
        return pd.getMonth() === d.getMonth() && pd.getFullYear() === d.getFullYear() && p.status === "verified";
      })
      .reduce((s, p) => s + Number(p.amount), 0);
    revenueByMonth.push({ month: label, revenue });
  }

  // Expected revenue (confirmed/completed bookings by totalPrice)
  const expectedRevenue = allBookings.filter((b) => ["confirmed", "completed"].includes(b.status)).reduce((s, b) => s + Number(b.totalPrice), 0);

  // Real Hajj vs Umrah split
  const pkgTypeMap = Object.fromEntries(allPackages.map(p => [p.id, p.type]));
  const hajjBookings = allBookings.filter(b => pkgTypeMap[b.packageId] === "hajj").length;
  const umrahBookings = allBookings.filter(b => pkgTypeMap[b.packageId] === "umrah").length;

  // Package breakdown for donut
  const packageBreakdown = allPackages.map(pkg => ({
    name: pkg.name,
    type: pkg.type,
    bookings: allBookings.filter(b => b.packageId === pkg.id).length,
    revenue: allBookings.filter(b => b.packageId === pkg.id && ["confirmed","completed"].includes(b.status)).reduce((s, b) => s + Number(b.totalPrice), 0),
    capacity: pkg.capacity,
  })).filter(p => p.bookings > 0).sort((a, b) => b.bookings - a.bookings);

  return res.json({
    totalRevenue,
    expectedRevenue,
    totalPilgrims: (await db.query.profilesTable.findMany({ where: eq(profilesTable.role, "user") })).length,
    activePackages: allPackages.filter((p) => p.isActive).length,
    pendingPayments,
    totalAgents: allAgents.length,
    pendingAgentApplications: allAgents.filter((a) => a.status === "pending").length,
    openSupportTickets: allTickets.filter((t) => t.status === "open").length,
    revenueByMonth,
    totalBookings: allBookings.length,
    hajjVsUmrah: {
      hajj: hajjBookings,
      umrah: umrahBookings,
      hajjPercent: allBookings.length > 0 ? Math.round((hajjBookings / allBookings.length) * 100) : 0,
      umrahPercent: allBookings.length > 0 ? Math.round((umrahBookings / allBookings.length) * 100) : 0,
    },
    packageBreakdown,
    bookingsByStatus: {
      pending: allBookings.filter((b) => b.status === "pending").length,
      confirmed: allBookings.filter((b) => b.status === "confirmed").length,
      cancelled: allBookings.filter((b) => b.status === "cancelled").length,
      completed: allBookings.filter((b) => b.status === "completed").length,
    },
  });
});

router.get("/dashboard/agent-overview", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const agent = await db.query.agentsTable.findFirst({
    where: and(eq(agentsTable.userId, profile.id), eq(agentsTable.status, "active")),
  });
  if (profile.role !== "agent" || !agent) return res.status(403).json({ error: "Active agency access required." });

  const [myBookings, agentCommissions, walletRecord] = await Promise.all([
    db.query.bookingsTable.findMany({
      where: agent ? and(eq(bookingsTable.agentId, agent.id), eq(bookingsTable.isArchived, false)) : and(eq(bookingsTable.userId, profile.id), eq(bookingsTable.isArchived, false)),
      orderBy: [desc(bookingsTable.createdAt)],
    }),
    agent
      ? db.query.commissionsTable.findMany({ where: eq(commissionsTable.agentId, agent.id) })
      : Promise.resolve([] as any[]),
    agent
      ? db.query.agentWalletsTable.findFirst({ where: eq(agentWalletsTable.agentId, agent.id) })
      : Promise.resolve(null),
  ]);

  const packageIds = [...new Set(myBookings.slice(0, 5).map(b => b.packageId).filter(Boolean))];
  const packages = packageIds.length
    ? await db.select().from(packagesTable).where(sql`id = ANY(ARRAY[${sql.join(packageIds.map(id => sql`${id}`), sql`, `)}]::text[])`)
    : [];
  const pkgMap = Object.fromEntries(packages.map(p => [p.id, p]));

  return res.json({
    walletBalance: Number(walletRecord?.balance || 0),
    totalCommissionsEarned: agentCommissions.filter((c) => c.status !== "cancelled").reduce((s, c) => s + Number(c.amount), 0),
    pendingCommissions: agentCommissions.filter((c) => c.status === "pending").reduce((s, c) => s + Number(c.amount), 0),
    totalClients: myBookings.length,
    activeBookings: myBookings.filter((b) => b.status === "confirmed").length,
    recentBookings: myBookings.slice(0, 5).map((b) => ({
      ...b,
      totalPrice: Number(b.totalPrice),
      amountPaid: Number(b.amountPaid),
      package: b.packageId && pkgMap[b.packageId]
        ? { id: pkgMap[b.packageId].id, name: pkgMap[b.packageId].name, departureDate: pkgMap[b.packageId].departureDate }
        : null,
      user: null,
    })),
  });
});

router.get("/dashboard/activity", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const callerProfile = await getProfileByClerkId(clerkUserId);
  if (!callerProfile) return res.status(404).json({ error: "Profile not found" });
  if (!await hasStaffGrant(callerProfile, "activity_log")) {
    return res.status(403).json({ error: "Admin access required" });
  }

  const { limit = "20" } = req.query as Record<string, string>;
  const parsedLimit = Number.parseInt(limit ?? "20", 10);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 20;
  const recentBookings = await db.query.bookingsTable.findMany({ where: eq(bookingsTable.isArchived, false), limit: 5, orderBy: desc(bookingsTable.createdAt) });
  const recentPayments = await db.query.paymentsTable.findMany({ where: and(eq(paymentsTable.isArchived, false), eq(paymentsTable.status, "verified")), limit: 5, orderBy: desc(paymentsTable.createdAt) });

  const activities = [
    ...recentBookings.map((b) => ({
      id: b.id,
      type: "booking_created" as const,
      description: `New booking created`,
      userId: b.userId,
      userName: null,
      createdAt: b.createdAt,
    })),
    ...recentPayments.map((p) => ({
      id: p.id,
      type: "payment_received" as const,
      description: `Payment of ₦${Number(p.amount).toLocaleString()} received`,
      userId: p.userId,
      userName: null,
      createdAt: p.createdAt,
    })),
  ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, safeLimit);

  return res.json({ activities });
});

// ── Pilgrim Visa ──────────────────────────────────────────────────────────────

router.get("/my-visa", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const rows = await db
    .select({
      visa: {
        id: visaApplicationsTable.id, bookingId: visaApplicationsTable.bookingId,
        pilgrimName: visaApplicationsTable.pilgrimName, status: visaApplicationsTable.status,
        visaNumber: visaApplicationsTable.visaNumber, visaExpiry: visaApplicationsTable.visaExpiry,
        visaDocumentUrl: visaApplicationsTable.visaDocumentUrl, ticketDocumentUrl: visaApplicationsTable.ticketDocumentUrl,
        rejectionReason: visaApplicationsTable.rejectionReason, createdAt: visaApplicationsTable.createdAt,
        updatedAt: visaApplicationsTable.updatedAt, submittedAt: visaApplicationsTable.submittedAt,
        processedAt: visaApplicationsTable.processedAt,
      },
      bookingTicket: bookingsTable.ticketDocumentUrl,
      bookingRef: bookingsTable.reference,
      packageName: packagesTable.name,
      packageType: packagesTable.type,
    })
    .from(visaApplicationsTable)
    .innerJoin(bookingsTable, and(
      eq(visaApplicationsTable.bookingId, bookingsTable.id),
      eq(bookingsTable.userId, profile.id),
      eq(bookingsTable.isArchived, false),
      ne(bookingsTable.status, "cancelled"),
    ))
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .orderBy(desc(visaApplicationsTable.createdAt));

  return res.json({
    visas: rows.map(r => ({ ...r.visa, ticketDocumentUrl: r.visa.ticketDocumentUrl || r.bookingTicket, bookingRef: r.bookingRef, packageName: r.packageName, packageType: r.packageType })),
  });
});

// ── Pilgrim Amendment Requests ────────────────────────────────────────────────

router.get("/dashboard/amendments", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const amendments = await db
    .select({
      amendment: bookingAmendmentRequestsTable,
      booking: {
        id: bookingsTable.id,
        reference: bookingsTable.reference,
        fullName: bookingsTable.fullName,
        status: bookingsTable.status,
      },
    })
    .from(bookingAmendmentRequestsTable)
    .leftJoin(bookingsTable, eq(bookingAmendmentRequestsTable.bookingId, bookingsTable.id))
    .where(and(eq(bookingAmendmentRequestsTable.userId, profile.id), eq(bookingsTable.isArchived, false)))
    .orderBy(desc(bookingAmendmentRequestsTable.createdAt));

  return res.json({
    amendments: amendments.map(r => ({ ...r.amendment, booking: r.booking })),
  });
});

router.post("/dashboard/amendments", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const parsed = amendmentRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid amendment request", details: parsed.error.issues });
  }
  const { bookingId, requestedChanges } = parsed.data;

  const booking = await db.query.bookingsTable.findFirst({
    where: and(
      eq(bookingsTable.id, bookingId),
      eq(bookingsTable.userId, profile.id),
      eq(bookingsTable.isArchived, false),
      inArray(bookingsTable.status, ["pending", "confirmed"]),
    ),
  });
  if (!booking) return res.status(404).json({ error: "Eligible booking not found" });

  const pending = await db.query.bookingAmendmentRequestsTable.findFirst({
    where: and(
      eq(bookingAmendmentRequestsTable.bookingId, bookingId),
      eq(bookingAmendmentRequestsTable.status, "pending"),
    ),
  });
  if (pending) {
    return res.status(409).json({ error: "You already have a pending amendment request for this booking" });
  }

  const [amendment] = await db.insert(bookingAmendmentRequestsTable).values({
    id: randomUUID(),
    bookingId,
    userId: profile.id,
    requestedChanges,
    status: "pending",
  }).returning();

  return res.status(201).json(amendment);
});

router.get("/dashboard/my-trips", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(userId);
  if (!profile || profile.accountStatus !== "active") return res.status(403).json({ error: "Access denied" });
  const [flights, hotels, packages] = await Promise.all([
    db.query.flightBookingsTable.findMany({ where: eq(flightBookingsTable.clerkUserId, userId), orderBy: desc(flightBookingsTable.createdAt), limit: 100 }),
    db.query.hotelBookingsTable.findMany({ where: eq(hotelBookingsTable.clerkUserId, userId), orderBy: desc(hotelBookingsTable.createdAt), limit: 100 }),
    db.query.bookingsTable.findMany({ where: and(eq(bookingsTable.userId, profile.id), eq(bookingsTable.isArchived, false)), with: { package: true }, orderBy: desc(bookingsTable.createdAt), limit: 100 }),
  ]);
  return res.json({ trips: [
    ...flights.map(f => ({ id: f.id, type: "flight", title: `${f.origin} → ${f.destination}`, status: f.bookingStatus, reference: f.pnr, legacy: true })),
    ...hotels.map(h => ({ id: h.id, type: "hotel", title: h.hotelName, status: h.bookingStatus, subtitle: `${h.checkIn} → ${h.checkOut}`, legacy: true })),
    ...packages.map((b: any) => ({ id: b.id, type: "package", title: b.package?.name || "Travel package", status: b.status, reference: b.reference, amountPaid: Number(b.amountPaid || 0), totalPrice: Number(b.totalPrice || 0) })),
  ] });
});
export default router;
