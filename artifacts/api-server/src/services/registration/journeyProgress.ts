import { flightReviewRequired } from "./packageFlights";
import { and, eq, desc } from "drizzle-orm";
import { aiRegistrationSessionsTable as sessions, aiRegistrationSubmissionsTable as submissions,
  bookingsTable as bookings, visaApplicationsTable as visas } from "@workspace/db";
import { enqueueOutboundJob, type DbExecutor } from "../payments/channelNotifications";

export async function journeyProgress(db: DbExecutor, bookingId: string, chat?: string) {
  // Only the original self-service conversation may receive customer tracking.
  const [row] = await db.select({
    chat: sessions.channelUserId, sessionId: sessions.id, snapshot: submissions.snapshot,
    ref: bookings.reference, status: bookings.status, paid: bookings.amountPaid, price: bookings.totalPrice,
    ticket: bookings.ticketDocumentUrl, visa: visas.status, visaFile: visas.visaDocumentUrl,
    ticketFile: visas.ticketDocumentUrl, reviewFlight: flightReviewRequired(),
  }).from(bookings)
    .innerJoin(sessions, eq(sessions.id, bookings.aiSessionId))
    .innerJoin(submissions, and(eq(submissions.bookingId, bookings.id), eq(submissions.sessionId, sessions.id)))
    .leftJoin(visas, eq(visas.bookingId, bookings.id))
    .where(and(eq(bookings.id, bookingId), eq(bookings.isArchived, false), eq(sessions.channel, "whatsapp"),
      eq(submissions.status, "approved"), chat ? eq(sessions.channelUserId, chat) : undefined))
    .orderBy(desc(visas.updatedAt), desc(visas.createdAt)).limit(1);
  if (!row) return null;
  const role = (row.snapshot as {actorRole?: string} | null)?.actorRole;
  if (role && role !== "user") return null;
  const paid = Number(row.paid) >= Number(row.price);
  const ticket = Boolean(row.ticket || row.ticketFile);
  const visaReady = row.visa === "approved" && Boolean(row.visaFile);
  const visa = row.visa === "approved" ? (visaReady ? "Approved · file ready" : "Approved · awaiting file")
    : row.visa === "rejected" ? "Rejected · contact Raudah"
    : row.visa === "submitted" ? "Submitted"
    : row.visa === "processing" ? "Processing" : "Awaiting submission";
  const next = row.visa === "rejected" ? "Contact Raudah for guidance on your application."
    : !paid && row.reviewFlight ? "Send /human to confirm your airline with Raudah before paying."
    : !paid ? "Complete payment to continue."
    : visaReady && ticket ? "Review your documents with Raudah before departure."
    : "We’ll update you here when your documents change.";
  const text = row.status === "cancelled" ? "Booking cancelled. Contact Raudah for assistance."
    : row.status === "completed" ? "Journey completed. Thank you for travelling with Raudah."
    : [
      paid ? "✓ Payment received" : "○ Payment outstanding",
      (row.visa === "approved" ? "✓" : row.visa === "rejected" ? "!" : "○") + " Visa · " + visa,
      ticket ? "✓ Ticket · file ready" : "○ Ticket · awaiting file",
      "", next,
    ].join("\n");
  return { text, visa, ticket, status: row.status, ref: row.ref, chat: row.chat, sessionId: row.sessionId };
}

export async function notifyJourney(db: DbExecutor, bookingId: string, change: "visa" | "ticket" | "status" = "visa") {
  const progress = await journeyProgress(db, bookingId);
  if (!progress) return false;
  const text = [`*Raudah · Travel update*  ${progress.ref || ""}`, "", progress.text,
    "", "Send /track for your latest progress."].join("\n");
  const summary = progress.text.split("\n\n")[0].replace(/\n/g, " | ");
  return enqueueOutboundJob("whatsapp", progress.chat, {
    delivery:{kind:"journey",bookingId},
    packageNotice: {reference: progress.ref || "Your booking",
      ...(change === "ticket" && progress.ticket ? {kind: "ticket" as const}
        : change === "visa" ? {kind: "visa" as const, value: progress.visa}
        : {kind: "status" as const, value: progress.status})},
    text, suppressButtonMenu: true, journeyUpdate: { reference: progress.ref || "Your booking", summary },
  },
    `journey:${bookingId}:${crypto.randomUUID()}`, progress.sessionId, db);
}
