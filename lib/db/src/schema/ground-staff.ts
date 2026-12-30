import { boolean, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { bookingsTable } from "./bookings";
import { profilesTable } from "./profiles";

export const groundChecksTable = pgTable("ground_staff_checks", {
  bookingId: text("booking_id").notNull().references(() => bookingsTable.id, { onDelete: "cascade" }),
  task: text("task", { enum: ["arrival", "visa", "ticket"] }).notNull(),
  done: boolean("done").notNull(),
  roomReview: jsonb("room_review"),
  revision: text("revision").notNull(),
  fingerprint: text("fingerprint").notNull(),
  actorId: text("actor_id").references(() => profilesTable.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [primaryKey({ columns: [table.bookingId, table.task] })]);
