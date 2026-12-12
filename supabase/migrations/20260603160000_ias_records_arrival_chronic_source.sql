-- Allow arrival-soundoff chronic escalations to record provenance on ias_records,
-- and a partial-unique index to make double-filing the same escalation impossible
-- (the server action adopts the existing row on 23505). Mirrors the single-post
-- source migrations (20260603_010000 / _010200).
--
-- Existing allowed values read LIVE from pg_constraint before writing this:
--   biometric_violation, extension_review, unmanned_post, standalone, single_post_recon
-- (all preserved) + the new arrival_soundoff_chronic.

ALTER TABLE public.ias_records DROP CONSTRAINT ias_records_source_type_check;

ALTER TABLE public.ias_records
  ADD CONSTRAINT ias_records_source_type_check
  CHECK (source_type IS NULL OR source_type IN (
    'biometric_violation','extension_review','unmanned_post','standalone',
    'single_post_recon','arrival_soundoff_chronic'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS ias_records_arrival_chronic_source_uniq
  ON public.ias_records (source_id)
  WHERE source_type = 'arrival_soundoff_chronic';
