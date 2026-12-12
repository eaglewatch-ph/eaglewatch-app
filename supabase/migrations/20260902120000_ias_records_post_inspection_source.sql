-- Allow Post Inspections findings to file discipline (IAS) records with
-- provenance, and a partial-unique index so double-filing the same finding is
-- impossible (the create path adopts the existing row on 23505). Mirrors the
-- AWOL-case source migration (20260716120001).
--
-- Existing allowed values read LIVE from pg_constraint before writing this:
--   biometric_violation, extension_review, unmanned_post, standalone,
--   single_post_recon, arrival_soundoff_chronic, awol_case
-- (all preserved) + the new post_inspection_finding. source_id carries
-- inspection_findings.id — one IAS record per finding.

ALTER TABLE public.ias_records DROP CONSTRAINT ias_records_source_type_check;

ALTER TABLE public.ias_records
  ADD CONSTRAINT ias_records_source_type_check
  CHECK (source_type IS NULL OR source_type IN (
    'biometric_violation','extension_review','unmanned_post','standalone',
    'single_post_recon','arrival_soundoff_chronic','awol_case',
    'post_inspection_finding'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS ias_records_post_inspection_source_uniq
  ON public.ias_records (source_id)
  WHERE source_type = 'post_inspection_finding';
