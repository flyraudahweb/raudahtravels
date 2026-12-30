import { sql } from "drizzle-orm";

// Both the queue and the idle probe use alias j. Include delayed retries in
// the probe so an unblocked sender wakes up even after a worker restart.
export const unblockedChannelJob = sql`j.status = 'pending'
AND NOT EXISTS (
  SELECT 1 FROM ai_registration_jobs earlier
  WHERE earlier.channel = j.channel
    AND earlier.channel_user_id = j.channel_user_id
    AND earlier.direction = j.direction
    AND earlier.sequence < j.sequence
    AND (
      (
        j.direction = 'inbound'
        AND (
          earlier.status = 'pending'
          OR (
            earlier.status = 'failed'
            AND NOT (
              COALESCE(earlier.payload->>'type', '') IN ('image', 'document')
              AND COALESCE(j.payload->>'type', '') IN ('text', 'button')
              AND btrim(COALESCE(j.payload->>'text', '')) ~* '^[/@]?(cancel|human|support|help_human|booking_help|payment_help|stop|stop[_-]reminders)$'
            )
          )
        )
      )
      OR (
        j.direction = 'outbound'
        AND earlier.status = 'pending'
        AND NOT (
          COALESCE(earlier.dedupe_key, '') LIKE 'broadcast:%'
          AND COALESCE(j.dedupe_key, '') NOT LIKE 'broadcast:%'
        )
      )
    )
)`;
