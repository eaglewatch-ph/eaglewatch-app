-- Client-level Critical Incident email recipients. A detachment inherits these
-- when its own client_email_recipients is empty (override-replaces); see
-- lib/detachments/ci-recipients.ts:resolveCiRecipients.
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS client_email_recipients text[] NOT NULL DEFAULT '{}';

-- House rule: explicit GRANTs on touched tables (no-op on current default,
-- future-proofs after the 2026-10-30 PostgREST grant change).
GRANT SELECT, INSERT, UPDATE, DELETE ON clients TO authenticated;
GRANT SELECT ON clients TO anon;
GRANT ALL ON clients TO service_role;
