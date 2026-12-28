import { sql } from "drizzle-orm";
import type { DbExecutor } from "./channelNotifications";

export function holdCountdown(expiry: Date, now = Date.now()) {
  const minutes = Math.ceil((expiry.getTime() - now) / 60000);
  if (!(minutes > 0)) return "";
  const hours = Math.floor(minutes / 60);
  return [hours && hours + (hours === 1 ? " hour" : " hours"), minutes % 60 && minutes % 60 + " min"].filter(Boolean).join(" ");
}

export function holdNotice(expiry?: Date | null) {
  const left = expiry && holdCountdown(expiry);
  if (!left || !expiry) return [];
  const deadline = expiry.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" });
  return [`• Payment Hold: Pay by ${deadline} WAT (${left} left) to keep your place.`];
}

export async function inventoryLine(executor: DbExecutor, packageId?: string | null, dateId?: string | null) {
  if (!packageId) return "";
  // current_bookings already includes held seats. Never subtract them twice.
  const result = await executor.execute(sql`
    SELECT p.capacity - p.current_bookings AS available, d.capacity AS date_capacity,
      CASE WHEN d.capacity > 0 THEN d.capacity - (
        SELECT coalesce(sum(b.pilgrim_count), 0) FROM bookings b WHERE b.package_date_id = d.id AND b.status <> 'cancelled'
          AND NOT b.is_archived
      ) END AS date_available
    FROM packages p LEFT JOIN package_dates d ON d.id = ${dateId ?? null}
    WHERE p.id = ${packageId} AND p.status = 'active' AND p.is_active AND p.capacity > 0
      AND p.current_bookings BETWEEN 0 AND p.capacity
      AND (${dateId ?? null}::text IS NULL OR (d.status = 'open' AND (d.package_id IS NULL OR d.package_id = p.id)
        AND d.outbound >= (now() AT TIME ZONE 'Africa/Lagos')::date))
  `);
  const row = result.rows[0] as {available:number; date_available:string|null; date_capacity:number|null} | undefined;
  if (!row || (row.date_capacity != null && row.date_available == null)) return "";
  const places = Math.min(row.available, Number(row.date_available ?? row.available));
  if (!Number.isInteger(places) || places < 0) return "";
  return `• Additional places left for this ${row.date_available == null ? "package" : "departure"}: ${places}`;
}
