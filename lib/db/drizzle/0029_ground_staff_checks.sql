CREATE TABLE IF NOT EXISTS ground_staff_checks (
  booking_id text NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  task text NOT NULL CHECK (task IN ('arrival', 'visa', 'ticket')),
  done boolean NOT NULL,
  revision text NOT NULL,
  fingerprint text NOT NULL,
  actor_id text REFERENCES profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (booking_id, task)
);
