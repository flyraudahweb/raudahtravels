-- 0032_channel_desk_and_dept_collab.sql
-- Adds Live Conversations / Human Takeover / Assistance desk columns to ai_registration_sessions
-- and Cross-Department Passport Workflow Status columns to bookings.
-- 100% idempotent and additive.

ALTER TABLE "ai_registration_sessions"
  ADD COLUMN IF NOT EXISTS "needs_assistance" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "assistance_reason" text,
  ADD COLUMN IF NOT EXISTS "assistance_requested_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "human_takeover" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "assigned_staff_id" text REFERENCES "profiles"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "last_staff_reply_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "last_read_by_staff_at" timestamptz;

CREATE INDEX IF NOT EXISTS "ai_sessions_assistance_idx"
  ON "ai_registration_sessions" ("needs_assistance", "human_takeover", "last_message_at" DESC);

ALTER TABLE "bookings"
  ADD COLUMN IF NOT EXISTS "passport_status" text,
  ADD COLUMN IF NOT EXISTS "passport_status_notes" text,
  ADD COLUMN IF NOT EXISTS "passport_status_updated_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "passport_status_updated_by" text REFERENCES "profiles"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "bookings_passport_status_idx"
  ON "bookings" ("passport_status");
