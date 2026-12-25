import { sql } from "drizzle-orm";
import { check, numeric, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { agentsTable } from "./agents";
import { bookingsTable } from "./bookings";
import { profilesTable } from "./profiles";

export const walletApprovalsTable = pgTable("wallet_approvals", {
  id: text("id").primaryKey(),
  bookingId: text("booking_id").notNull().references(() => bookingsTable.id, { onDelete: "cascade" }),
  staffId: text("staff_id").notNull().references(() => profilesTable.id, { onDelete: "cascade" }),
  agentId: text("agent_id").notNull().references(() => agentsTable.id, { onDelete: "cascade" }),
  ownerId: text("owner_id").notNull().references(() => profilesTable.id, { onDelete: "cascade" }),
  snapshot: text("snapshot").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  spentAt: timestamp("spent_at", { withTimezone: true }),
}, t => [
  uniqueIndex("wallet_approvals_open").on(t.bookingId).where(sql`${t.revokedAt} IS NULL AND ${t.spentAt} IS NULL`),
  check("wallet_approval_valid", sql`${t.amount} > 0 AND ${t.expiresAt} > ${t.createdAt}
    AND ${t.expiresAt} <= ${t.createdAt} + interval '24 hours' AND (${t.spentAt} IS NULL OR ${t.revokedAt} IS NULL)`),
]);
