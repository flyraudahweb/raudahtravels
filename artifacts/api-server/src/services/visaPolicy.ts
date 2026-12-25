import type { bookingsTable } from "@workspace/db";

type Booking = Pick<typeof bookingsTable.$inferSelect, "status" | "isArchived" | "amountPaid" | "totalPrice">;
export const visaApprovalSources = ["pending", "submitted", "processing"];
export function paidForVisa(b: Booking) {
  return !b.isArchived && b.status === "confirmed" && Number(b.amountPaid) >= Number(b.totalPrice);
}

// Check while holding the booking lock. Only payment confirmation releases awaiting_payment.
export function canChangeVisa(b: Booking, from: string, to: string) {
  if (b.isArchived || !["pending", "confirmed"].includes(b.status)) return false;
  if (from === to) return true;
  if (!paidForVisa(b) || !visaApprovalSources.includes(from)) return false;
  return ["pending", "submitted", "processing", "approved", "rejected"].includes(to);
}
