import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { profilesTable } from "./profiles";
import { packagesTable } from "./packages";

export const packageFollowupsTable = pgTable(
  "package_followups",
  {
    id: text("id").primaryKey(),
    profileId: text("profile_id").references(() => profilesTable.id, {
      onDelete: "cascade",
    }),
    packageId: text("package_id").references(() => packagesTable.id, {
      onDelete: "cascade",
    }),
    phone: text("phone").notNull(),
    step: smallint("step").notNull(),
    consentAt: timestamp("consent_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    activityAt: timestamp("activity_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    ownerId: text("owner_id").references(() => profilesTable.id, {
      onDelete: "set null",
    }),
    note: text("note").notNull().default(""),
    outcome: text("outcome"),
    revision: integer("revision").notNull().default(0),
  },
  (f) => [
    check("package_followups_step_check", sql`${f.step} BETWEEN 0 AND 5`),
    check(
      "package_followups_outcome_check",
      sql`${f.outcome} IN ('resolved','declined','completed')`,
    ),
    check(
      "package_followups_check",
      sql`(${f.step}=0) = (${f.packageId} IS NULL)`,
    ),
    uniqueIndex("package_followups_member")
      .on(f.profileId, sql`coalesce(${f.packageId},'')`)
      .where(sql`${f.profileId} IS NOT NULL`),
    uniqueIndex("package_followups_guest")
      .on(f.phone, sql`coalesce(${f.packageId},'')`)
      .where(sql`${f.profileId} IS NULL`),
    index("package_followups_due")
      .on(f.dueAt, f.id)
      .where(sql`${f.outcome} IS NULL`),
    index("package_followups_retention").on(f.activityAt),
  ],
);
