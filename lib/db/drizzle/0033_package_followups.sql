CREATE TABLE IF NOT EXISTS package_followups (
  id text PRIMARY KEY,
  profile_id text REFERENCES profiles(id) ON DELETE CASCADE,
  package_id text REFERENCES packages(id) ON DELETE CASCADE,
  phone text NOT NULL,
  step smallint NOT NULL CHECK (step BETWEEN 0 AND 5),
  consent_at timestamptz NOT NULL DEFAULT now(),
  activity_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL,
  owner_id text REFERENCES profiles(id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  outcome text CHECK (outcome IN ('resolved','declined','completed')),
  revision integer NOT NULL DEFAULT 0,
  CHECK ((step=0) = (package_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS package_followups_member ON package_followups(profile_id, coalesce(package_id,'')) WHERE profile_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS package_followups_guest ON package_followups(phone, coalesce(package_id,'')) WHERE profile_id IS NULL;
CREATE INDEX IF NOT EXISTS package_followups_due ON package_followups(due_at,id) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS package_followups_retention ON package_followups(activity_at);
