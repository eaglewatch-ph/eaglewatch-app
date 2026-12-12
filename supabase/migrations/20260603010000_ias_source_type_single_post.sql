-- 20260603_010000_ias_source_type_single_post.sql
-- Allow single-post recon escalations to record their provenance on ias_records.
-- The existing CHECK is named ias_records_source_type_check (verified in DB).

ALTER TABLE public.ias_records DROP CONSTRAINT ias_records_source_type_check;

ALTER TABLE public.ias_records
  ADD CONSTRAINT ias_records_source_type_check
  CHECK (source_type IS NULL OR source_type IN (
    'biometric_violation','extension_review','unmanned_post','standalone','single_post_recon'
  ));
