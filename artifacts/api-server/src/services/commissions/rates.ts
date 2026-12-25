// A fixed rate is in naira. Only a percentage is divided by 100.
export function commissionRateError(type: unknown, rate: unknown): string | undefined {
  if (type !== "percentage" && type !== "fixed") return "Choose a fixed naira amount or a percentage.";
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 ||
      rate >= 10_000_000_000 || Math.round(rate * 100) / 100 !== rate)
    return "Enter a non-negative commission with at most two decimal places.";
  if (type === "percentage" && rate > 100)
    return "A percentage cannot exceed 100%. Choose Fixed (₦) for a cash commission.";
  return undefined;
}

export function agentCommission(price: number, type: string | null, rate: number): number {
  const error = commissionRateError(type, rate);
  if (error) throw new Error(error);
  const base = Math.round(price * 100);
  if (!Number.isSafeInteger(base) || base < 0) throw new Error("Invalid commission base.");
  const units = Math.round(rate * 100);
  const kobo = type === "percentage"
    ? Number((BigInt(base) * BigInt(units) + 5000n) / 10000n)
    : Math.min(base, units);
  return kobo / 100;
}
