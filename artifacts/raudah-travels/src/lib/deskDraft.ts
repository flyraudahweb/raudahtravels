// One in-memory draft per open desk. Never write traveller data to Web Storage.
let current: { key: string; value: string; expires: number } | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const ttl = 15 * 60 * 1000;
function clear() {
  clearTimeout(timer);
  current = undefined;
}
export const deskDraft = {
  clear,
  getItem(key: string) {
    if (current && current.expires <= Date.now()) clear();
    return current?.key === key ? current.value : null;
  },
  setItem(key: string, value: string) {
    clear();
    current = { key, value, expires: Date.now() + ttl };
    timer = setTimeout(clear, ttl);
  },
  removeItem(key: string) {
    if (current?.key === key) clear();
  },
};
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", clear);
  try {
    for (const key of Object.keys(localStorage)) {
      if (key === "admin_pilgrim_draft" || key.startsWith("admin_pilgrim_draft:")) localStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable. */ }
}
