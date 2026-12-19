// Shared by checkout and the browser. Keep this module free of server dependencies.
export const roomPrices = Object.freeze({ luxury: 1_000_000, economy: 800_000 });
export const roomUpgrade = {
  id: "two_person_room",
  name: "2-Person Room Upgrade",
  description: "Upgrade from the standard 4-person shared room to a 2-person room.",
  price: 500_000,
  enabled: true,
  category: "accommodation",
} as const;
export const speedTrain = {
  id: "speed_train",
  name: "Speed Train",
  description: "Travel by high-speed train between Makkah and Madinah.",
  price: 200_000,
  enabled: true,
  category: "transport",
} as const;

export function packageIncludesRoom(type = "") {
  return !["visa_only", "ticket_only", "visa_ticket"].includes(type);
}

export function roomPreference(ids: readonly string[] = []) {
  return ids.includes(roomUpgrade.id) ? "Double" : "Quad";
}

// Never accept a room label as proof that the upgrade was purchased.
export function resolveBookingRoom(
  preference: unknown, requested: readonly string[] = [], resolved: readonly { id: string }[], packageType?: string,
) {
  const assigned = roomPreference(resolved.map(item => item.id));
  const label = String(preference ?? "").trim().toLowerCase();
  if (label && (label === "quadruple" ? "quad" : label) !== assigned.toLowerCase()) return null;
  if (requested.some(id => !resolved.some(item => item.id === id))) return null;
  // Undefined omits accommodation on ticket/visa packages. Null rejects a conflicting selection.
  if (!packageIncludesRoom(packageType)) return assigned === "Double" ? null : undefined;
  return assigned;
}

// Both tiers are stored as "standard", so use the package name from the database.
export function roomUpgradePrice(packageName = "") {
  if (/\bluxury\b/i.test(packageName)) return roomPrices.luxury;
  if (/\beconomy\b/i.test(packageName)) return roomPrices.economy;
  return roomUpgrade.price;
}

type Addon = {
  id: string; name: string; description: string; price: number; enabled: boolean;
  category: "accommodation" | "transport" | "other";
};

// Apply to the live catalogue only. Existing booking snapshots retain the service sold.
export function packageAddons(items: Addon[], packageName = ""): Addon[] {
  const room = items.find(item => item.id === roomUpgrade.id);
  const train = items.find(item => item.id === speedTrain.id)
    ?? items.find(item => item.id === "vip_transport");
  return [
    { ...roomUpgrade, price: roomUpgradePrice(packageName), enabled: room?.enabled ?? true },
    { ...speedTrain, price: train?.price ?? speedTrain.price, enabled: train?.enabled ?? true },
    ...items.filter(item => item.category === "other" &&
      ![roomUpgrade.id, speedTrain.id, "vip_transport"].includes(item.id)),
  ];
}
