// Split before normalizing so two office numbers can never become one link.
function contactNumbers(raw: unknown, fallback: string) {
  const entries = typeof raw === "string" ? raw.split(/[,;\n]/) : [];
  const numbers = new Map<string, string>();
  for (const entry of entries) {
    const number = entry.replace(/[\s().-]/g, "");
    const local = /^0[789]\d{9}$/.test(number);
    const digits = local ? "234" + number.slice(1) : number.replace(/^(\+|00)/, "");
    if (!/^[1-9]\d{7,14}$/.test(digits)) continue;
    if (digits.startsWith("234") && !/^234[789]\d{9}$/.test(digits)) continue;
    if (!numbers.has(digits)) numbers.set(digits, local ? number : "+" + digits);
  }
  if (!numbers.size) numbers.set("234" + fallback.slice(1), fallback);
  return Array.from(numbers, ([digits, display]) => ({ digits, display }));
}

export function publicContact(info?: { phone?: string; whatsapp?: string; address?: string }) {
  return {
    phones: contactNumbers(info?.phone, "08034803504"),
    chats: contactNumbers(info?.whatsapp, "08035378973"),
    email: "contact@flyraudah.com.ng",
    address: info?.address || "Raudah Building, Nitel Training Center, Zungeru Road, Kano",
  };
}
