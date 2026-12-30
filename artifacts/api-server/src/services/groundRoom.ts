// Same placement rules in the roster and in the transaction that saves the handoff.
import { packageIncludesRoom } from "./roomUpgradePricing";

type Service = { id: string; name: string; category?: string };
type Occupant = {
  room: string | null; request: string; addons: Service[];
  upgradeStatus?: "paid" | "review" | null;
};
type RoomRecord = Occupant & {
  packageName: string; category: string; type: string; kind: string | null;
  lead: Occupant | null; checks: { arrival: { flagged?: boolean } };
};
export type RoomProposal = { people: number; mixed: boolean; verified: boolean };

const capacities = new Map([["single", 1], ["double", 2], ["twin", 2], ["triple", 3], ["quad", 4]]);
const rooms = ["", "Single", "Double", "Triple", "Quad"];
export const twoPerson = (item: Service) => item.id === "two_person_room" || /\b(?:2|two)[ -]person room\b/i.test(item.name);

export function roomGuidance(row: RoomRecord) {
  const services = [...row.addons, ...(row.lead?.addons ?? [])];
  const hasRoom = packageIncludesRoom(row.type);
  const flagged = !!row.checks.arrival.flagged;
  const paymentReview = row.upgradeStatus === "review" || row.lead?.upgradeStatus === "review";
  const luxury = /\bluxury\b/i.test([row.packageName, row.category, row.room, row.lead?.room, ...services.map(s => s.name)].join(" "));
  const premium = row.category === "premium" || /\bpremium\b/i.test(row.packageName);
  const upgraded = services.some(twoPerson);
  const own = capacities.get(row.room?.trim().toLowerCase() ?? "");
  const lead = capacities.get(row.lead?.room?.trim().toLowerCase() ?? "");
  const selected = own && lead ? Math.min(own, lead) : own ?? lead;
  const maximum = upgraded ? Math.min(selected ?? 2, 2) : selected;
  const customRoom = services.some(item => item.category === "accommodation" && !twoPerson(item));
  const dependent = row.kind === "child" || row.kind === "infant" || !!row.lead;
  const written = !!(row.request || row.lead?.request);
  const privacyRequested = /\b(luxury|private room|single room|no sharing|do not (share|mix))\b/i.test([row.request, row.lead?.request].join(" "));
  const separate = luxury || premium || privacyRequested || maximum === 1 || dependent || customRoom || !maximum;
  const review = flagged || paymentReview || separate || written || (upgraded && selected !== 2 && selected !== undefined);
  const label = !hasRoom ? "No room included"
    : luxury ? "Luxury · Keep separate"
    : dependent ? "Check with group lead"
    : privacyRequested ? "Check privacy request"
    : premium ? "Premium · Check before sharing"
    : customRoom ? "Check room upgrade"
    : maximum ? rooms[maximum] + " · " + maximum + " max" : "Room details needed";
  return {
    hasRoom, label, maximum, separate, review, upgraded, paymentReview,
    attention: hasRoom && (review || upgraded || maximum === 2),
    hasRequests: written || services.length > 0,
    transport: services.some(item => item.category === "transport" || item.id === "vip_transport"),
    priority: flagged ? -2 : paymentReview ? -1 : hasRoom && separate ? 0 : hasRoom && (upgraded || written || maximum === 2) ? 1 : services.length ? 2 : 3,
  };
}

export function roomConflict(rule: ReturnType<typeof roomGuidance>, people: number, mixed: boolean) {
  if (!rule.hasRoom) return "No room is included in this package.";
  if (!Number.isSafeInteger(people) || people < 1) return "Enter the total number of people in the room.";
  if (mixed && rule.separate) return "Stop. Do not mix this pilgrim with another booking.";
  if (rule.maximum && people > rule.maximum) return "Stop. This exceeds the recorded limit of " + rule.maximum + ".";
  if (rule.paymentReview) return "Hold placement. Ask the booking team to verify the room upgrade payment.";
  if (mixed && people < 2) return "Include everyone sharing the room in the total.";
  return "";
}
