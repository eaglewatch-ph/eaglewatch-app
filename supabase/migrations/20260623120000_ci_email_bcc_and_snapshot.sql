-- Critical Incident email enhancements:
--   1. notification_settings.bcc_emails — saved BCC list (mirrors emails / cc_emails).
--   2. sa_critical_incidents recipient snapshot — who the incident email last went
--      to, when, and by whom (audit trail surfaced on the report).
--
-- All additive. The configurable "always-notify" mailbox lives in app_settings
-- (key `critical_incident_always_emails`) and needs no schema change.

ALTER TABLE public.notification_settings
  ADD COLUMN IF NOT EXISTS bcc_emails text NOT NULL DEFAULT ''::text;

ALTER TABLE public.sa_critical_incidents
  ADD COLUMN IF NOT EXISTS last_emailed_at        timestamptz,
  ADD COLUMN IF NOT EXISTS last_emailed_by        uuid REFERENCES auth.users(id),
  ADD COLUMN IF NOT EXISTS last_email_recipients  jsonb;

COMMENT ON COLUMN public.sa_critical_incidents.last_email_recipients IS
  'Snapshot of the last incident-email recipients: {"to":[],"cc":[],"bcc":[]}.';
