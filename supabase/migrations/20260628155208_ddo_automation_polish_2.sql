-- DDO Automation Polish 2: per-client/per-detachment email pause + autogen per-run cap setting.
-- Both columns are nullable booleans (null = inherit/send). No new table → no GRANT/RLS needed.
ALTER TABLE clients      ADD COLUMN IF NOT EXISTS ddo_email_paused boolean;
ALTER TABLE detachments  ADD COLUMN IF NOT EXISTS ddo_email_paused boolean;

-- Per-run autogen cap (cron slices the non-current set to this many sites per 6h run).
INSERT INTO app_settings (key, value, updated_at)
VALUES ('ddo_autogen_max_per_run', '150', now())
ON CONFLICT (key) DO NOTHING;
