// Admin-facing prose only. Keep real URLs, configuration fields and API
// identifiers intact so copied integration details continue to work.
export function providerDisplay(
  text: string | null | undefined,
  useInitials = false,
): string {
  return (text || "").replace(
    /https?:\/\/[^\s]+|\b(?:Duffel|Nuitee|Bilalsadasub|Bilalsada|Travelport)\b/gi,
    (value) => {
      const name = value.toLowerCase();
      if (value === "Duffel") return "Api Provider";
      if (useInitials && name === "nuitee") return "N";
      if (useInitials && (name === "bilalsadasub" || name === "bilalsada"))
        return "B";
      if (name === "travelport") return "Travelport";
      return value;
    },
  );
}

export function supplierDisplayName(
  supplier: string | null | undefined,
  useInitials = false,
): string {
  switch ((supplier || "").toLowerCase()) {
    case "duffel":
      return "Api Provider";
    case "nuitee":
      return useInitials ? "N" : "Nuitee";
    case "bilalsadasub":
      return useInitials ? "B" : "Bilalsadasub";
    case "travelport":
      return "Travelport";
    default:
      return supplier || "Unknown";
  }
}
