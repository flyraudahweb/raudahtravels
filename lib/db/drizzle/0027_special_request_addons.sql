ALTER TABLE bookings ADD COLUMN IF NOT EXISTS special_request_addons jsonb DEFAULT '[]'::jsonb;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS special_request_total numeric(12, 2) NOT NULL DEFAULT 0;

INSERT INTO site_settings (id, key, value, updated_at)
VALUES (
  gen_random_uuid()::text,
  'special_request_addons',
  '[
    {
      "id": "two_person_room",
      "name": "2-Person Room Upgrade",
      "description": "Upgrade from the standard 4-person shared room to a 2-person room.",
      "price": 500000,
      "enabled": true,
      "category": "accommodation"
    },
    {
      "id": "vip_transport",
      "name": "VIP Transport",
      "description": "Private VIP ground transportation throughout the pilgrimage.",
      "price": 200000,
      "enabled": true,
      "category": "transport"
    }
  ]'::json,
  NOW()
)
ON CONFLICT (key) DO NOTHING;
