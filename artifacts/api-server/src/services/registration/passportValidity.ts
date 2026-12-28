export function addMonthsIso(isoDate: string, months: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;
  const lastDay = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(d, lastDay);
  return new Date(Date.UTC(targetYear, targetMonth, clampedDay))
    .toISOString()
    .slice(0, 10);
}

export function passportValidity(
  expiry: unknown,
  today: string,
  departure?: string | null,
) {
  if (!expiry) return null; // existing missing-data / OCR review path
  const valid = (d: unknown): d is string =>
    typeof d === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(d) &&
    !isNaN(Date.parse(d)) &&
    new Date(d).toISOString().slice(0, 10) === d;
  if (!valid(expiry))
    return {
      blocked: true,
      message:
        "We could not verify the passport expiry date. Upload a clearer photo or ask staff for help.",
    };
  if (expiry <= today)
    return {
      blocked: true,
      message:
        "This passport has expired or expires today. Please upload a renewed passport before booking.",
    };
  if (expiry <= addMonthsIso(today, 3))
    return {
      blocked: true,
      message:
        "This passport expires within three months. Please renew it before booking.",
    };
  const limit = addMonthsIso(
    valid(departure) && departure > today ? departure : today,
    6,
  );
  if (expiry <= limit)
    return {
      blocked: false,
      message:
        "Your passport needs a staff check. For automatic approval it must be valid beyond " +
        limit +
        " (six months from travel or today).",
    };
  return null;
}
