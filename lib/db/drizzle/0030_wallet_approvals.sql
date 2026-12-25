CREATE TABLE IF NOT EXISTS wallet_approvals (
  id text PRIMARY KEY,
  booking_id text NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  staff_id text NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  snapshot text NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  spent_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK (spent_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_approvals_open ON wallet_approvals(booking_id)
  WHERE revoked_at IS NULL AND spent_at IS NULL;
