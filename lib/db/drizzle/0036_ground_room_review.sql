-- Keep the current room check with the booking even after staff activity is purged.
-- Existing handoffs stay intact. Apply before rolling out the updated API.
ALTER TABLE ground_staff_checks ADD COLUMN IF NOT EXISTS room_review jsonb;
