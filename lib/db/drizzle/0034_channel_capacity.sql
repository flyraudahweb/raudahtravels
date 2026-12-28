-- Additive only. On busy installations create these indexes CONCURRENTLY
-- outside the migration transaction before running the idempotent migrator.
CREATE INDEX IF NOT EXISTS ai_jobs_head_idx ON ai_registration_jobs
  (channel, channel_user_id, direction, sequence) WHERE status IN ('pending','failed');
CREATE INDEX IF NOT EXISTS ai_jobs_priority_idx ON ai_registration_jobs
  ((COALESCE(dedupe_key, '') LIKE 'broadcast:%'), sequence) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS ai_jobs_failure_idx ON ai_registration_jobs
  (channel, channel_user_id, created_at DESC) WHERE status = 'failed';
CREATE INDEX IF NOT EXISTS ai_sessions_latest_idx ON ai_registration_sessions
  (channel, channel_user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ai_sessions_wait_idx ON ai_registration_sessions
  (assistance_reason, assistance_requested_at) WHERE needs_assistance = true;
CREATE INDEX IF NOT EXISTS ai_messages_recent_idx ON ai_registration_messages
  (session_id, created_at DESC);
