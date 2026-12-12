-- DMC: client signature settings + per-detachment signatory defaults.
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS is_dmc_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS signature_mode text NOT NULL DEFAULT 'paper'
    CHECK (signature_mode IN ('paper','digital','both')),
  ADD COLUMN IF NOT EXISTS dmc_portal_email text,
  ADD COLUMN IF NOT EXISTS dmc_portal_signatory_name text;

ALTER TABLE detachments
  ADD COLUMN IF NOT EXISTS dmc_signatory_name text,
  ADD COLUMN IF NOT EXISTS dmc_signatory_title text,
  ADD COLUMN IF NOT EXISTS dmc_signatory_email text,
  ADD COLUMN IF NOT EXISTS dmc_signatory_phone text;
