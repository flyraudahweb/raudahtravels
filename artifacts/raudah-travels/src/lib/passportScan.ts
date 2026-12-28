// Keep the uploaded document available even when extraction is unavailable.
export async function readPassport(imageBase64: string, mimeType: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch("/api/passport/extract", {
      method: "POST", credentials: "include", signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageBase64, mimeType }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    const required = ["firstName", "lastName", "documentNumber", "dateOfBirth"];
    if (data?.isAcceptableQuality !== true ||
        !required.every(k => typeof data[k] === "string" && data[k].trim())) return null;
    for (const key of ["dateOfExpiry","dateOfIssue","nationality","sex","issuingAuthority","authority","issuingState"]) {
      if (typeof data[key] !== "string") delete data[key];
    }
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Apply only fields that have not been edited while the upload, scan or crop was pending.
export function protectEdits<T extends object>(patch: T, before: object, now: object): T {
  const next = { ...patch };
  for (const key of Object.keys(next)) {
    const field = key === "passportImageDataUrl" ? "passportCopyUrl" : key;
    if (Reflect.get(before, field) !== Reflect.get(now, field)) Reflect.deleteProperty(next, key);
  }
  return next;
}
