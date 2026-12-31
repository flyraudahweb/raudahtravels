-- Apply before deploying the new package editor. Re-running preserves explicit choices.
BEGIN;
ALTER TABLE package_dates ADD COLUMN IF NOT EXISTS flight_number text;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS flight_required boolean NOT NULL DEFAULT false;
ALTER TABLE packages ADD COLUMN IF NOT EXISTS flight_schedule_ids text[];
-- Do not guess flights from a date, airline or tier. Existing passenger assignments stay intact.
-- Require operations to explicitly confirm inventory before any more flight-inclusive sales.
UPDATE packages SET flight_required = type::text IN ('umrah','hajj','ticket_only','visa_ticket','accommodation_ticket')
    OR EXISTS (SELECT 1 FROM unnest(inclusions) AS item WHERE item ~* '\mflights?\M'),
    flight_schedule_ids = ARRAY[]::text[]
WHERE flight_schedule_ids IS NULL;
COMMIT;
