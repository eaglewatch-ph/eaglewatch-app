-- Allow AWOL cases to file discipline (IAS) records with provenance, and a
-- partial-unique index so double-filing the same case is impossible (the
-- creation module adopts the existing row on 23505). Mirrors the
-- arrival-chronic source migration (20260603160000).
--
-- Existing allowed values read LIVE from pg_constraint before writing this:
--   biometric_violation, extension_review, unmanned_post, standalone,
--   single_post_recon, arrival_soundoff_chronic
-- (all preserved) + the new awol_case. source_id carries awol_cases.id —
-- one IAS record per AWOL EPISODE (a repeat-AWOL guard has one per case row).

ALTER TABLE public.ias_records DROP CONSTRAINT ias_records_source_type_check;

ALTER TABLE public.ias_records
  ADD CONSTRAINT ias_records_source_type_check
  CHECK (source_type IS NULL OR source_type IN (
    'biometric_violation','extension_review','unmanned_post','standalone',
    'single_post_recon','arrival_soundoff_chronic','awol_case'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS ias_records_awol_case_source_uniq
  ON public.ias_records (source_id)
  WHERE source_type = 'awol_case';
