-- 0031_ai_channel_links.sql
-- Multi-role (staff, agent, user) channel identity links and short-lived portal linking codes.
-- 100% idempotent and additive.

CREATE TABLE IF NOT EXISTS "ai_channel_links" (
  "id" text PRIMARY KEY DEFAULT gen_random_uuid(),
  "channel" "ai_channel" NOT NULL,
  "channel_user_id" text NOT NULL,
  "profile_id" text NOT NULL REFERENCES "profiles"("id") ON DELETE CASCADE,
  "agent_id" text REFERENCES "agents"("id") ON DELETE SET NULL,
  "role" text NOT NULL DEFAULT 'user',
  "linked_via" text NOT NULL DEFAULT 'portal_code',
  "display_label" text,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "updated_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "ai_channel_links_channel_user_unique" UNIQUE ("channel", "channel_user_id")
);

CREATE INDEX IF NOT EXISTS "ai_channel_links_profile_idx"
  ON "ai_channel_links" ("profile_id");

CREATE TABLE IF NOT EXISTS "ai_channel_link_codes" (
  "id" text PRIMARY KEY DEFAULT gen_random_uuid(),
  "code_hash" text NOT NULL UNIQUE,
  "profile_id" text NOT NULL REFERENCES "profiles"("id") ON DELETE CASCADE,
  "agent_id" text REFERENCES "agents"("id") ON DELETE SET NULL,
  "channel" "ai_channel",
  "expires_at" timestamptz NOT NULL,
  "used_at" timestamptz,
  "created_at" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "ai_channel_link_codes_profile_expires_idx"
  ON "ai_channel_link_codes" ("profile_id", "expires_at");
