-- Add a saved CC list to notification_settings, mirroring the existing `emails`
-- (To) list. Used by the Critical Incident email flow so an admin can CC
-- recipients in addition to the direct (To) recipients, and have that CC list
-- remembered for future incidents — exactly like the To list already is.
--
-- Additive + NOT NULL DEFAULT '' so existing rows (and the upsert paths that
-- only set `emails`) keep working unchanged.

ALTER TABLE public.notification_settings
  ADD COLUMN IF NOT EXISTS cc_emails text NOT NULL DEFAULT ''::text;
