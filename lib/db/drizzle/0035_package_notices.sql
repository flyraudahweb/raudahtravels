-- Store references only. No historic receipt or status backfill.
CREATE TABLE IF NOT EXISTS package_notices (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_id text NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind text NOT NULL,
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  outcome text,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS package_notice_due ON package_notices(available_at,id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS package_notice_latest ON package_notices(booking_id,kind,id);
CREATE UNIQUE INDEX IF NOT EXISTS package_notice_once ON package_notices(booking_id,kind,detail)
 WHERE kind IN ('receipt','departure');

CREATE OR REPLACE FUNCTION flyraudah_queue_notice() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_TABLE_NAME = 'payments' THEN
    IF NEW.status='verified' AND NEW.booking_id IS NOT NULL AND NOT NEW.is_archived
       AND (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
      INSERT INTO package_notices(booking_id,kind,detail) VALUES(NEW.booking_id,'receipt',NEW.id) ON CONFLICT DO NOTHING;
    END IF;
  ELSIF TG_TABLE_NAME = 'bookings' THEN
    IF NEW.is_archived OR NEW.parent_booking_id IS NOT NULL THEN RETURN NEW; END IF;
    IF (TG_OP='INSERT' OR NEW.status IS DISTINCT FROM OLD.status)
       AND NEW.status IN ('pending','confirmed','completed','cancelled') THEN
      INSERT INTO package_notices(booking_id,kind,detail) VALUES(NEW.id,'booking',NEW.status);
    END IF;
    IF nullif(NEW.ticket_document_url,'') IS NOT NULL AND (TG_OP='INSERT' OR OLD.ticket_document_url IS DISTINCT FROM NEW.ticket_document_url) THEN
      INSERT INTO package_notices(booking_id,kind) VALUES(NEW.id,'ticket');
    END IF;
  ELSE
    IF current_setting('flyraudah.skip_visa_notice', true) = 'yes' THEN RETURN NEW; END IF;
    IF NEW.status IN ('submitted','processing','approved','rejected')
       AND (TG_OP='INSERT' OR NEW.status IS DISTINCT FROM OLD.status OR
         (NEW.status='approved' AND NEW.visa_document_url IS DISTINCT FROM OLD.visa_document_url)) THEN
      INSERT INTO package_notices(booking_id,kind,detail) VALUES(NEW.booking_id,'visa',NEW.status);
    END IF;
    IF nullif(NEW.ticket_document_url,'') IS NOT NULL AND (TG_OP='INSERT' OR OLD.ticket_document_url IS DISTINCT FROM NEW.ticket_document_url) THEN
      INSERT INTO package_notices(booking_id,kind) VALUES(NEW.booking_id,'ticket');
    END IF;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Queue failures must never roll back a reservation or payment.
  RAISE WARNING 'FlyRaudah package notice unavailable for % (%)', TG_TABLE_NAME, SQLSTATE;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER package_notice_payment AFTER INSERT OR UPDATE OF status ON payments
 FOR EACH ROW EXECUTE FUNCTION flyraudah_queue_notice();
CREATE OR REPLACE TRIGGER package_notice_booking AFTER INSERT OR UPDATE OF status,ticket_document_url ON bookings
 FOR EACH ROW EXECUTE FUNCTION flyraudah_queue_notice();
CREATE OR REPLACE TRIGGER package_notice_visa AFTER INSERT OR UPDATE OF status,visa_document_url,ticket_document_url ON visa_applications
 FOR EACH ROW EXECUTE FUNCTION flyraudah_queue_notice();
