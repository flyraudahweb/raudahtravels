-- Fresh isolated installations only. These columns predate the numbered recovery migrations.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false;

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS archive_reason text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS archive_reason text;
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'completed';
ALTER TYPE package_type ADD VALUE IF NOT EXISTS 'visa_only';
ALTER TYPE package_type ADD VALUE IF NOT EXISTS 'ticket_only';
ALTER TYPE package_type ADD VALUE IF NOT EXISTS 'accommodation_only';
ALTER TYPE package_type ADD VALUE IF NOT EXISTS 'visa_ticket';
ALTER TYPE package_type ADD VALUE IF NOT EXISTS 'visa_accommodation';
ALTER TYPE package_type ADD VALUE IF NOT EXISTS 'accommodation_ticket';

CREATE TABLE flight_bookings (
  id text PRIMARY KEY DEFAULT gen_random_uuid(), clerk_user_id text,
  duffel_order_id text CONSTRAINT flight_bookings_duffel_order_id_unique UNIQUE,
  pnr text, passenger_name text NOT NULL, passenger_email text, passenger_phone text,
  origin text NOT NULL, destination text NOT NULL, departure_at text, arrival_at text,
  airline text, airline_code text, total_amount_gbp text, total_amount_ngn text,
  exchange_rate text DEFAULT '1818.56', currency text DEFAULT 'GBP',
  paystack_reference text, paystack_status text, booking_status text NOT NULL DEFAULT 'pending',
  raw_duffel_data jsonb, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE hotel_bookings (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text, clerk_user_id text,
  hotel_id text NOT NULL, hotel_name text NOT NULL, hotel_destination text NOT NULL,
  check_in text NOT NULL, check_out text NOT NULL, nights integer NOT NULL DEFAULT 1,
  rooms integer NOT NULL DEFAULT 1, guests integer NOT NULL DEFAULT 1,
  board_type text DEFAULT 'room_only', rate_type text DEFAULT 'live_rate',
  total_amount_ngn text NOT NULL, paystack_reference text, paystack_status text,
  booking_status text NOT NULL DEFAULT 'pending', guest_name text, guest_email text, guest_phone text,
  raw_hotel_data jsonb, created_at timestamp NOT NULL DEFAULT now(), updated_at timestamp NOT NULL DEFAULT now()
);
