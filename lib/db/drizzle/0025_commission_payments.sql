-- Agent Commission Payment Management & Tracking System
-- Additive normalized tables separating commission payout management from
-- existing commission calculation/deduction records (`commissions`).

CREATE TABLE IF NOT EXISTS commission_records (
  id text PRIMARY KEY DEFAULT gen_random_uuid(),
  commission_reference text NOT NULL UNIQUE,
  source_commission_id text UNIQUE REFERENCES commissions(id) ON DELETE SET NULL,
  booking_type text NOT NULL CHECK (booking_type IN ('online', 'offline')),
  agent_id text NOT NULL REFERENCES agents(id),
  booking_id text REFERENCES bookings(id) ON DELETE SET NULL,
  booking_reference text NOT NULL,
  customer_name text,
  package_or_service text,
  booking_amount numeric(16, 2) NOT NULL DEFAULT 0,
  commission_amount numeric(16, 2) NOT NULL,
  amount_paid numeric(16, 2) NOT NULL DEFAULT 0,
  pending_verification_amount numeric(16, 2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'partially_paid', 'paid', 'pending_verification', 'cancelled')),
  earned_at timestamptz NOT NULL DEFAULT now(),
  notes text,
  cancelled_reason text,
  created_by text REFERENCES profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commission_records_amounts_chk CHECK (
    booking_amount >= 0
    AND commission_amount > 0
    AND amount_paid >= 0
    AND pending_verification_amount >= 0
    AND (amount_paid + pending_verification_amount) <= commission_amount
  )
);

CREATE INDEX IF NOT EXISTS commission_records_agent_earned_idx
  ON commission_records (agent_id, earned_at DESC);
CREATE INDEX IF NOT EXISTS commission_records_status_idx
  ON commission_records (status);
CREATE INDEX IF NOT EXISTS commission_records_booking_type_idx
  ON commission_records (booking_type);
CREATE INDEX IF NOT EXISTS commission_records_booking_ref_idx
  ON commission_records (booking_reference);
CREATE UNIQUE INDEX IF NOT EXISTS commission_records_offline_ref_unique
  ON commission_records (agent_id, lower(booking_reference))
  WHERE booking_type = 'offline' AND status <> 'cancelled';

CREATE TABLE IF NOT EXISTS commission_payments (
  id text PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_number text NOT NULL UNIQUE,
  agent_id text NOT NULL REFERENCES agents(id),
  total_amount numeric(16, 2) NOT NULL CHECK (total_amount > 0),
  payment_method text NOT NULL,
  payment_method_label text,
  payment_date timestamptz NOT NULL DEFAULT now(),
  transaction_reference text,
  idempotency_key text UNIQUE,
  description text,
  evidence_url text,
  bank_name text,
  account_number text,
  cash_recipient_name text,
  cash_voucher_number text,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('pending_verification', 'completed', 'cancelled', 'reversed')),
  processed_by text NOT NULL REFERENCES profiles(id),
  processed_by_name text NOT NULL,
  authorized_by text REFERENCES profiles(id) ON DELETE SET NULL,
  authorized_by_name text,
  authorized_at timestamptz,
  confirmed_by text REFERENCES profiles(id) ON DELETE SET NULL,
  confirmed_by_name text,
  confirmed_at timestamptz,
  cancelled_by text REFERENCES profiles(id) ON DELETE SET NULL,
  cancelled_by_name text,
  cancelled_at timestamptz,
  cancellation_reason text,
  reconciled boolean NOT NULL DEFAULT false,
  reconciled_by text REFERENCES profiles(id) ON DELETE SET NULL,
  reconciled_by_name text,
  reconciled_at timestamptz,
  reconciliation_reference text,
  reconciliation_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS commission_payments_agent_date_idx
  ON commission_payments (agent_id, payment_date DESC);
CREATE INDEX IF NOT EXISTS commission_payments_status_date_idx
  ON commission_payments (status, payment_date DESC);
CREATE INDEX IF NOT EXISTS commission_payments_processed_by_idx
  ON commission_payments (processed_by);
CREATE INDEX IF NOT EXISTS commission_payments_method_idx
  ON commission_payments (payment_method);
CREATE INDEX IF NOT EXISTS commission_payments_reconciled_idx
  ON commission_payments (reconciled);
CREATE UNIQUE INDEX IF NOT EXISTS commission_payments_active_tx_ref_unique
  ON commission_payments (lower(transaction_reference))
  WHERE transaction_reference IS NOT NULL
    AND btrim(transaction_reference) <> ''
    AND status IN ('pending_verification', 'completed');

CREATE TABLE IF NOT EXISTS commission_payment_allocations (
  id text PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id text NOT NULL REFERENCES commission_payments(id) ON DELETE RESTRICT,
  commission_record_id text NOT NULL REFERENCES commission_records(id) ON DELETE RESTRICT,
  amount numeric(16, 2) NOT NULL CHECK (amount > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commission_payment_allocations_pair_unique UNIQUE (payment_id, commission_record_id)
);

CREATE INDEX IF NOT EXISTS commission_payment_allocations_record_idx
  ON commission_payment_allocations (commission_record_id);

CREATE TABLE IF NOT EXISTS commission_payment_audit_logs (
  id text PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id text REFERENCES commission_payments(id) ON DELETE RESTRICT,
  commission_record_id text REFERENCES commission_records(id) ON DELETE RESTRICT,
  agent_id text REFERENCES agents(id) ON DELETE SET NULL,
  action text NOT NULL,
  actor_id text REFERENCES profiles(id) ON DELETE SET NULL,
  actor_name text NOT NULL,
  actor_role text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS commission_audit_created_idx
  ON commission_payment_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS commission_audit_payment_idx
  ON commission_payment_audit_logs (payment_id);
CREATE INDEX IF NOT EXISTS commission_audit_record_idx
  ON commission_payment_audit_logs (commission_record_id);
CREATE INDEX IF NOT EXISTS commission_audit_agent_idx
  ON commission_payment_audit_logs (agent_id);

-- Ensure monetary precision supports large Naira totals safely on already-created tables
ALTER TABLE commission_records
  ALTER COLUMN booking_amount TYPE numeric(16, 2),
  ALTER COLUMN commission_amount TYPE numeric(16, 2),
  ALTER COLUMN amount_paid TYPE numeric(16, 2),
  ALTER COLUMN pending_verification_amount TYPE numeric(16, 2);
ALTER TABLE commission_payments
  ALTER COLUMN total_amount TYPE numeric(16, 2);
ALTER TABLE commission_payment_allocations
  ALTER COLUMN amount TYPE numeric(16, 2);
