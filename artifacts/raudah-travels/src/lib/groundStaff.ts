import { roomGuidance, roomConflict, type RoomProposal } from "../../../api-server/src/services/groundRoom";
export { roomGuidance, roomConflict, type RoomProposal };
type Service = { id: string; name: string; category: string };
export type GroundTask = "arrival" | "visa" | "ticket";
export type GroundCheck = { version: string; done: boolean; by: string | null; at: string | null; room?: RoomProposal | null; flagged?: boolean };
type RoomDetails = {
  name: string; reference: string | null; tag: number | null;
  room: string | null; upgradeStatus?: "paid" | "review" | null; addons: Service[]; request: string;
};

export type GroundRecord = RoomDetails & {
  checks: Record<GroundTask, GroundCheck>;
  visaStatus: string | null; expiry: string | null; visaAvailable: boolean; ticketAvailable: boolean;
  id: string; kind: string | null; count: number; lead: RoomDetails | null;
  packageId: string; packageName: string; category: string; type: string;
  departure: string; returnDate: string; city: string | null; route: string | null; airline: string | null;
};

export function packageTier(row: GroundRecord) {
  if (/\bluxury\b/i.test(row.packageName + " " + row.category)) return "Luxury";
  if (/\beconomy\b/i.test(row.packageName)) return "Economy";
  if (/\bpremium\b/i.test(row.packageName)) return "Premium";
  return row.category.charAt(0).toUpperCase() + row.category.slice(1);
}

export function needsTask(row: GroundRecord, task: GroundTask) {
  if (task === "visa") return row.visaAvailable || !!row.visaStatus && !["pending", "awaiting_payment"].includes(row.visaStatus)
    || !["ticket_only", "accommodation_only", "accommodation_ticket"].includes(row.type);
  if (task === "ticket") return row.ticketAvailable || !["visa_only", "accommodation_only", "visa_accommodation"].includes(row.type);
  return true;
}

export function checkRoom(rule: ReturnType<typeof roomGuidance>, people: number, mixed: boolean) {
  const conflict = roomConflict(rule, people, mixed);
  if (conflict) return conflict;
  if (rule.review) return "Hold placement. Verify the room and any requests with the booking team.";
  return "Within the recorded occupancy limit. Confirm the room type and guest list before check-in.";
}

export function matchesSearch(row: GroundRecord, query: string) {
  const text = [row.name, row.reference, row.tag, row.packageName, row.category, row.city, row.route, row.airline,
    row.room, row.request, row.lead?.name, row.lead?.reference, row.lead?.tag, row.lead?.request,
    ...row.addons.map(item => item.name), ...(row.lead?.addons.map(item => item.name) ?? []),
  ].join(" ").toLowerCase();
  return query.trim().toLowerCase().replace(/^#/, "").split(/\s+/).every(word => text.includes(word));
}
