-- Client-level standing CC / BCC defaults for Critical Incident emails (PR3).
--
-- These are CLIENT-WIDE policy addresses (regional manager, compliance
-- archive) and resolve INDEPENDENTLY of resolveCiRecipients' site-override:
-- a site with its own client_email_recipients replaces the client-level TO
-- list, but does NOT suppress these. See
-- docs/superpowers/specs/2026-08-13-ci-email-recipients-pr3-design.md.
--
-- Mirrors 20260626120000_clients_client_email_recipients.sql. Existing table,
-- so no new GRANTs are required.
ALTER TABLE clients
  ADD COLUMN IF NOT EXISTS client_email_cc  text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS client_email_bcc text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN clients.client_email_cc  IS 'Standing CC list for this client''s Critical Incident emails. Visible to all recipients.';
COMMENT ON COLUMN clients.client_email_bcc IS 'Standing BCC list for this client''s Critical Incident emails. Hidden from all other recipients.';
