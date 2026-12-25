// Nigeria uses UTC+1 all year. Use UTC calendar arithmetic after shifting to Lagos.
const hour = 3600000;
export function analyticsPeriod(period: string, month?: string, year?: string, now = new Date()) {
  if (!["week","month","quarter","year"].includes(period)) return null;
  const local = new Date(now.getTime() + hour);
  const custom = month !== undefined || year !== undefined;
  if (custom && (period !== "month" || !/^(0?[1-9]|1[0-2])$/.test(month ?? "") || !/^(19|20|21)\d{2}$/.test(year ?? ""))) return null;
  const y = custom ? Number(year) : local.getUTCFullYear();
  const m = custom ? Number(month) - 1 : local.getUTCMonth();
  const weekly = period === "week";
  const daily = weekly || period === "month";
  const startMonth = period === "quarter" ? 3 * Math.floor(m / 3) : period === "year" ? 0 : m;
  const day = weekly ? local.getUTCDate() - (local.getUTCDay() + 6) % 7 : 1;
  const count = weekly ? 7 : daily ? new Date(Date.UTC(y,m+1,0)).getUTCDate() : period === "quarter" ? 3 : 12;
  const bounds = Array.from({ length: count + 1 }, (_, i) =>
    new Date(Date.UTC(y, startMonth + (daily ? 0 : i), day + (daily ? i : 0)) - hour));
  const label = (date: Date) => date.toLocaleDateString("en-GB", {
    timeZone: "Africa/Lagos", ...(weekly ? {weekday:"short"} : daily ? {day:"numeric"} : {month:"short"}),
  });
  return { start: bounds[0], end: bounds[count], buckets: bounds.slice(0,-1).map((start,i) =>
    ({ start, end: bounds[i+1], label: label(start) })) };
}
