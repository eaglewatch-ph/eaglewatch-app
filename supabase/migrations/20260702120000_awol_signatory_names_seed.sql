-- supabase/migrations/20260702120000_awol_signatory_names_seed.sql
-- Seed the three AWOL letter signatory NAMES so generated letters have rows to
-- fill in. The titles were already seeded (20260606120000); this seeds the names.
--
-- The seeded names were removed from this file on 2026-10-12 for privacy (the
-- values below are blank on purpose). Production keeps the real names in its
-- database, and the UPDATE steps are a harmless no-op on a fresh database.
--
-- Idempotent + non-destructive:
--   1. INSERT ... ON CONFLICT DO NOTHING seeds the rows on any DB where the
--      earlier settings seed never ran.
--   2. UPDATE ... WHERE the value is still blank fills the empty rows on the
--      live DB WITHOUT clobbering any name an officer may have typed in the
--      Settings tab since.
--
-- NOTE: awol.company_tin (used on the transmittal, not the letter) is seeded by
--       the sibling migration 20260702130000_awol_company_tin_seed.sql.

INSERT INTO public.app_settings (key, value) VALUES
  ('awol.deployment_officer_name', ''),
  ('awol.deployment_manager_name', ''),
  ('awol.hr_manager_name',         '')
ON CONFLICT (key) DO NOTHING;

UPDATE public.app_settings SET value = ''
  WHERE key = 'awol.deployment_officer_name' AND (value IS NULL OR btrim(value) = '');
UPDATE public.app_settings SET value = ''
  WHERE key = 'awol.deployment_manager_name' AND (value IS NULL OR btrim(value) = '');
UPDATE public.app_settings SET value = ''
  WHERE key = 'awol.hr_manager_name' AND (value IS NULL OR btrim(value) = '');
