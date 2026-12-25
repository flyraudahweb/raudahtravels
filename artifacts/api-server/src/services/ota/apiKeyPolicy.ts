export function searchKeyScope(
  method: string,
  path: string,
): string | undefined {
  path = path.replace(/\/+$/, "") || "/";
  if (method === "HEAD") method = "GET";
  if (
    method === "GET" &&
    ["/config", "/exchange-rates", "/capabilities"].includes(path)
  )
    return "config:read";
  if (
    (method === "GET" &&
      (path === "/places" ||
        /^\/flights\/offers\/(?:off_|nfa_|tp_|bilal_)[A-Za-z0-9._-]+$/.test(
          path,
        ))) ||
    (method === "POST" && path === "/flights/search")
  )
    return "flights:read";
  if (
    method === "POST" &&
    (path === "/hotels/search" ||
      /^\/hotels\/rates\/(?:srr_|nst_|tps_)[A-Za-z0-9_-]+$/.test(path))
  )
    return "hotels:read";
  return undefined;
}
