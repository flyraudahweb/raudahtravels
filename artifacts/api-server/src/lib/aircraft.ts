// Shared by the public schedule picker and the channel sender. Never construct
// asset paths from a supplier label or user-controlled message.
export function aircraft(airline?: string | null) {
  switch (airline?.toLowerCase().replace(/[^a-z0-9]/g, "")) {
    case "egyptair": case "egyptairlines": case "ms": return "egyptair";
    case "ethiopian": case "ethiopianair": case "ethiopianairlines": case "ethopian": case "ethopianairlines": case "et": return "ethiopian";
    case "saudia": case "saudiairlines": case "saudiarabianairlines": case "saudiaairlines": case "sv": return "saudia";
    case "flyadel": case "flyadeal": case "adeal": case "f3": return "flyadeal";
    default: return "aircraft";
  }
}
