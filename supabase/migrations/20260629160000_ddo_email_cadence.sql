-- Per-client DDO email cadence. Mirrors the ddo_email_paused inherit+override
-- pattern: a client-level default + a nullable per-detachment override.
-- clients.ddo_auto_email_enabled: plain boolean (client opt-in, default off).
-- detachments.ddo_auto_email_enabled: nullable boolean (null = inherit client).
-- *_email_day: 1-31 day-of-month, nullable (null = inherit / use default 1).
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS ddo_auto_email_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ddo_email_day smallint;

ALTER TABLE detachments
  ADD COLUMN IF NOT EXISTS ddo_auto_email_enabled boolean,
  ADD COLUMN IF NOT EXISTS ddo_email_day smallint;

DO $$ BEGIN
  ALTER TABLE clients ADD CONSTRAINT clients_ddo_email_day_range
    CHECK (ddo_email_day IS NULL OR (ddo_email_day BETWEEN 1 AND 31));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE detachments ADD CONSTRAINT detachments_ddo_email_day_range
    CHECK (ddo_email_day IS NULL OR (ddo_email_day BETWEEN 1 AND 31));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Global master (default OFF) + per-run generate+email cap (default 150).
INSERT INTO app_settings (key, value) VALUES
  ('ddo_auto_email_enabled', 'false'),
  ('ddo_email_max_per_run', '150')
ON CONFLICT (key) DO NOTHING;
