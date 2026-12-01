CREATE TABLE IF NOT EXISTS document_departments (
  id text PRIMARY KEY,
  name text NOT NULL UNIQUE
);

INSERT INTO document_departments (id, name) VALUES
  ('accounts', 'Accounts'),
  ('visa', 'Visa Processing'),
  ('registration', 'Registration'),
  ('id-cards', 'ID Cards')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS document_department_members (
  department_id text NOT NULL REFERENCES document_departments(id),
  profile_id text NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  permissions text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (department_id, profile_id)
);

CREATE TABLE IF NOT EXISTS document_library_items (
  id text PRIMARY KEY,
  department_id text NOT NULL REFERENCES document_departments(id),
  parent_id text,
  kind text NOT NULL CHECK (kind IN ('file','folder')),
  name text NOT NULL,
  category text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  booking_kind text CHECK (booking_kind IN ('package','ota')),
  booking_id text,
  reference text,
  customer_id text,
  payment_id text,
  passenger text,
  version integer NOT NULL DEFAULT 0,
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  purge_started_at timestamptz,
  UNIQUE (department_id,id),
  FOREIGN KEY (department_id,parent_id) REFERENCES document_library_items(department_id,id),
  CHECK ((kind='folder' AND version=0) OR (kind='file' AND version>0)),
  CHECK ((booking_kind IS NULL) = (booking_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS document_live_folder_name
  ON document_library_items (department_id, coalesce(parent_id,''), lower(name))
  WHERE kind='folder' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS document_library_location ON document_library_items (department_id,parent_id,deleted_at);
CREATE INDEX IF NOT EXISTS document_library_booking ON document_library_items (booking_kind,booking_id);
CREATE INDEX IF NOT EXISTS document_library_customer ON document_library_items (customer_id);

CREATE TABLE IF NOT EXISTS document_library_versions (
  item_id text NOT NULL REFERENCES document_library_items(id),
  version integer NOT NULL,
  storage_key text UNIQUE NOT NULL,
  mime text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id,version)
);

CREATE TABLE IF NOT EXISTS document_library_shares (
  item_id text NOT NULL REFERENCES document_library_items(id),
  department_id text NOT NULL REFERENCES document_departments(id),
  download boolean NOT NULL DEFAULT false,
  PRIMARY KEY (item_id,department_id)
);

CREATE TABLE IF NOT EXISTS document_library_stars (
  item_id text NOT NULL REFERENCES document_library_items(id),
  profile_id text NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id,profile_id)
);

CREATE TABLE IF NOT EXISTS document_library_activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  department_id text NOT NULL REFERENCES document_departments(id),
  item_id text,
  actor_id text NOT NULL,
  action text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS document_library_activity_department ON document_library_activity (department_id,id DESC);
