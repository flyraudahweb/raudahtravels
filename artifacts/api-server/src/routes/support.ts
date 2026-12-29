import { Router } from "express";
import { db } from "@workspace/db";
import { supportTicketsTable, supportMessagesTable, profilesTable, staffSupportSpecialtiesTable } from "@workspace/db";
import { getAuth } from "@clerk/express";
import { eq, and, sql, desc, or, ilike } from "drizzle-orm";
import { randomUUID } from "crypto";
import { createNotification } from "../utils/notify.js";
import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";

const router = Router();

const getProfileByClerkId = activeBookingProfile;

const VALID_TICKET_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
const VALID_TICKET_PRIORITIES = ["low", "medium", "high", "urgent"] as const;

function parsePagination(
  rawLimit: string | undefined,
  rawOffset: string | undefined,
  defaultLimit = 30,
) {
  const parsedLimit = Number.parseInt(rawLimit ?? "", 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 100)
    : defaultLimit;
  const parsedOffset = Number.parseInt(rawOffset ?? "", 10);
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;
  return { limit, offset };
}

// SECURITY FIX #15: Sanitize ilike search input to prevent wildcard injection
function sanitizeLikeInput(input: string): string {
  return input.replace(/%/g, "\\%").replace(/_/g, "\\_");
}

router.get("/support/tickets", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const {
    status,
    category,
    search,
    limit,
    offset,
  } = req.query as Record<string, string>;

  if (status && status !== "all" && !(VALID_TICKET_STATUSES as readonly string[]).includes(status)) {
    return res.status(400).json({ error: "Invalid ticket status filter" });
  }
  const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 30);

  const isAdmin = await hasStaffGrant(profile, "support_tickets");

  const conditions: ReturnType<typeof eq>[] = [];
  if (!isAdmin) conditions.push(eq(supportTicketsTable.userId, profile.id));
  if (status && status !== "all") conditions.push(eq(supportTicketsTable.status, status as any));
  if (category && category !== "all") conditions.push(eq(supportTicketsTable.category, category));
  if (search) {
    const sanitized = sanitizeLikeInput(search);
    conditions.push(
      or(
        ilike(supportTicketsTable.subject, `%${sanitized}%`),
        ilike(profilesTable.fullName, `%${sanitized}%`),
        ilike(profilesTable.email, `%${sanitized}%`),
      ) as any,
    );
  }

  const where = conditions.length ? and(...(conditions as any[])) : undefined;

  const [rows, totalRows] = await Promise.all([
    db.select({
      ticket: supportTicketsTable,
      userName: profilesTable.fullName,
      userEmail: profilesTable.email,
      userPhone: profilesTable.phone,
    })
      .from(supportTicketsTable)
      .leftJoin(profilesTable, eq(supportTicketsTable.userId, profilesTable.id))
      .where(where)
      .orderBy(desc(supportTicketsTable.updatedAt))
      .limit(safeLimit)
      .offset(safeOffset),
    db.select({ count: sql<number>`count(*)::int` })
      .from(supportTicketsTable)
      .leftJoin(profilesTable, eq(supportTicketsTable.userId, profilesTable.id))
      .where(where),
  ]);

  const tickets = rows.map(r => ({
    ...r.ticket,
    userName: r.userName,
    userEmail: r.userEmail,
    userPhone: r.userPhone,
  }));

  return res.json({ tickets, total: totalRows[0]?.count ?? 0 });
});

router.post("/support/tickets", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const { subject, message, priority = "medium", category } = req.body ?? {};
  if (typeof subject !== "string" || !subject.trim() || subject.trim().length > 255) {
    return res.status(400).json({ error: "subject is required and must be at most 255 characters" });
  }
  if (typeof priority !== "string" || !(VALID_TICKET_PRIORITIES as readonly string[]).includes(priority)) {
    return res.status(400).json({ error: `Invalid priority. Allowed: ${VALID_TICKET_PRIORITIES.join(", ")}` });
  }
  if (message !== undefined && message !== null && (typeof message !== "string" || message.trim().length > 5000)) {
    return res.status(400).json({ error: "message must be a string of at most 5000 characters" });
  }
  if (category !== undefined && category !== null && (typeof category !== "string" || category.trim().length > 100)) {
    return res.status(400).json({ error: "category must be a string of at most 100 characters" });
  }

  const cleanSubject = subject.trim();
  const cleanMessage = typeof message === "string" ? message.trim() : "";
  const cleanCategory = typeof category === "string" && category.trim() ? category.trim() : null;

  let assignedTo: string | undefined;
  if (cleanCategory) {
    const specialtyRow = await db.query.staffSupportSpecialtiesTable.findFirst({
      where: eq(staffSupportSpecialtiesTable.category, cleanCategory),
    });
    if (specialtyRow) assignedTo = specialtyRow.userId;
  }

  const ticketId = randomUUID();
  const [ticket] = await db.insert(supportTicketsTable).values({
    id: ticketId,
    userId: profile.id,
    subject: cleanSubject,
    status: "open",
    priority: priority as (typeof VALID_TICKET_PRIORITIES)[number],
    category: cleanCategory,
    assignedTo: assignedTo || null,
  }).returning();

  if (cleanMessage) {
    await db.insert(supportMessagesTable).values({
      id: randomUUID(), ticketId, senderId: profile.id, message: cleanMessage, isAdmin: false,
    });
  }

  // Notify assigned staff if any
  if (assignedTo) {
    setImmediate(() => createNotification(
      assignedTo!,
      "New Support Ticket",
      `New ${priority} priority ticket: "${cleanSubject}"`,
      "support",
    ));
  }

  return res.status(201).json(ticket);
});

router.get("/support/tickets/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const ticket = await db.query.supportTicketsTable.findFirst({
    where: eq(supportTicketsTable.id, req.params.id),
  });
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });

  const isAdmin = await hasStaffGrant(profile, "support_tickets");
  if (!isAdmin && ticket.userId !== profile.id) return res.status(403).json({ error: "Forbidden" });

  const [messages, userProfile] = await Promise.all([
    db.query.supportMessagesTable.findMany({
      where: eq(supportMessagesTable.ticketId, req.params.id),
      orderBy: supportMessagesTable.createdAt,
    }),
    db.query.profilesTable.findFirst({ where: eq(profilesTable.id, ticket.userId) }),
  ]);

  return res.json({
    ...ticket,
    messages,
    userName: userProfile?.fullName,
    userEmail: userProfile?.email,
    userPhone: userProfile?.phone,
    userRole: userProfile?.role,
  });
});

// SECURITY FIX #3: Only admins/staff can change status, priority, and assignedTo.
// Regular users can only close their own tickets.
router.put("/support/tickets/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const isAdmin = await hasStaffGrant(profile, "support_tickets");
  const { status, priority, assignedTo } = req.body ?? {};

  if (status !== undefined && (typeof status !== "string" || !(VALID_TICKET_STATUSES as readonly string[]).includes(status))) {
    return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_TICKET_STATUSES.join(", ")}` });
  }
  if (priority !== undefined && (typeof priority !== "string" || !(VALID_TICKET_PRIORITIES as readonly string[]).includes(priority))) {
    return res.status(400).json({ error: `Invalid priority. Allowed: ${VALID_TICKET_PRIORITIES.join(", ")}` });
  }
  if (assignedTo !== undefined && assignedTo !== null && typeof assignedTo !== "string") {
    return res.status(400).json({ error: "Invalid assignedTo value" });
  }

  // Non-admin users: can only close their own tickets
  if (!isAdmin) {
    const ticket = await db.query.supportTicketsTable.findFirst({
      where: eq(supportTicketsTable.id, req.params.id),
    });
    if (!ticket) return res.status(404).json({ error: "Ticket not found" });
    if (ticket.userId !== profile.id) return res.status(403).json({ error: "Forbidden" });

    // Users can only set status to "closed" — nothing else
    if (status && status !== "closed") {
      return res.status(403).json({ error: "You can only close your own tickets" });
    }
    if (priority !== undefined || assignedTo !== undefined) {
      return res.status(403).json({ error: "Only admins can change priority or assignment" });
    }

    const [updated] = await db.update(supportTicketsTable)
      .set({ status: "closed", updatedAt: new Date() })
      .where(eq(supportTicketsTable.id, req.params.id))
      .returning();
    return res.json(updated);
  }

  // Admin path — full control
  const updateData: any = { updatedAt: new Date() };
  if (status !== undefined) updateData.status = status;
  if (priority !== undefined) updateData.priority = priority;
  if (assignedTo !== undefined) updateData.assignedTo = assignedTo || null;

  const [ticket] = await db.update(supportTicketsTable)
    .set(updateData)
    .where(eq(supportTicketsTable.id, req.params.id))
    .returning();
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });

  // Notify ticket owner when ticket is resolved
  if (status === "resolved") {
    setImmediate(() => createNotification(
      ticket.userId,
      "Support Ticket Resolved",
      `Your ticket "${ticket.subject}" has been marked as resolved.`,
      "support",
    ));
  }

  return res.json(ticket);
});

// SECURITY FIX #14: Verify sender owns the ticket or is admin before allowing messages.
router.post("/support/tickets/:id/messages", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const isAdmin = await hasStaffGrant(profile, "support_tickets");

  // Verify the sender owns the ticket or is admin
  const ticket = await db.query.supportTicketsTable.findFirst({
    where: eq(supportTicketsTable.id, req.params.id),
  });
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });
  if (!isAdmin && ticket.userId !== profile.id) {
    return res.status(403).json({ error: "Forbidden" });
  }

  const { message } = req.body ?? {};
  if (typeof message !== "string" || !message.trim() || message.trim().length > 5000) {
    return res.status(400).json({ error: "message is required and must be at most 5000 characters" });
  }
  const cleanMessage = message.trim();

  const [msg] = await db.insert(supportMessagesTable).values({
    id: randomUUID(), ticketId: req.params.id, senderId: profile.id, message: cleanMessage, isAdmin,
  }).returning();

  // Update lastMessageAt and unread counter
  const updateData: any = { lastMessageAt: new Date(), updatedAt: new Date() };
  if (!isAdmin) {
    // User replied — increment admin unread count
    updateData.unreadCountAdmin = sql`${supportTicketsTable.unreadCountAdmin} + 1`;
  }
  const [updatedTicket] = await db.update(supportTicketsTable)
    .set(updateData)
    .where(eq(supportTicketsTable.id, req.params.id))
    .returning();

  // Cross-party notifications
  if (updatedTicket) {
    if (isAdmin) {
      // Admin replied → notify the pilgrim
      setImmediate(() => createNotification(
        updatedTicket.userId,
        "Support Reply",
        `An update has been posted on your ticket: "${updatedTicket.subject}"`,
        "support",
      ));
    } else if (updatedTicket.assignedTo) {
      // Pilgrim replied → notify assigned staff member
      setImmediate(() => createNotification(
        updatedTicket.assignedTo!,
        "Pilgrim Replied",
        `${profile.fullName ?? "A pilgrim"} replied on ticket: "${updatedTicket.subject}"`,
        "support",
      ));
    }
  }

  return res.status(201).json(msg);
});

export default router;
