type Service = { id: string; name: string; category: string };
export type GroundTask = "arrival" | "visa" | "ticket";
export type GroundCheck = { version: string; done: boolean; by: string | null; at: string | null };
type RoomDetails = {
  name: string; reference: string | null; tag: number | null;
  room: string | null; addons: Service[]; request: string;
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

const capacities = new Map([["single", 1], ["double", 2], ["twin", 2], ["triple", 3], ["quad", 4]]);
const rooms = ["", "Single", "Double", "Triple", "Quad"];
const twoPerson = (item: Service) => item.id === "two_person_room" || /\b(?:2|two)[ -]person room\b/i.test(item.name);

export function roomGuidance(row: GroundRecord) {
  const services = [...row.addons, ...(row.lead?.addons ?? [])];
  const hasRoom = !["visa_only", "ticket_only", "visa_ticket"].includes(row.type);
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
  const review = separate || written || (upgraded && selected !== 2 && selected !== undefined);
  const label = !hasRoom ? "No room included"
    : luxury ? "Luxury · Keep separate"
    : dependent ? "Check with group lead"
    : privacyRequested ? "Check privacy request"
    : premium ? "Premium · Check before sharing"
    : customRoom ? "Check room upgrade"
    : maximum ? rooms[maximum] + " · " + maximum + " max" : "Room details needed";
  return {
    hasRoom, label, maximum, separate, review, upgraded,
    attention: hasRoom && (review || upgraded || maximum === 2),
    hasRequests: written || services.length > 0,
    transport: services.some(item => item.category === "transport" || item.id === "vip_transport"),
    priority: hasRoom && separate ? 0 : hasRoom && (upgraded || written || maximum === 2) ? 1 : services.length ? 2 : 3,
  };
}

export function roomConflict(rule: ReturnType<typeof roomGuidance>, people: number, mixed: boolean) {
  if (!rule.hasRoom) return "No room is included in this package.";
  if (!Number.isSafeInteger(people) || people < 1) return "Enter the total number of people in the room.";
  if (mixed && rule.separate) return "Stop. Do not mix this pilgrim with another booking.";
  if (rule.maximum && people > rule.maximum) return "Stop. This exceeds the recorded limit of " + rule.maximum + ".";
  if (mixed && people < 2) return "Include everyone sharing the room in the total.";
  return "";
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
