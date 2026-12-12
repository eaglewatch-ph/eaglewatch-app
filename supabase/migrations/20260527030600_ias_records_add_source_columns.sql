-- 20260527_030600_ias_records_add_source_columns.sql
-- Add source_type + source_id columns to ias_records so escalations from
-- biometric_violations (and future sources like extension review, unmanned
-- post) carry their provenance. Both nullable — admin-initiated standalone
-- IAS rows leave them NULL.

ALTER TABLE public.ias_records
  ADD COLUMN source_type text
    CHECK (source_type IS NULL OR source_type IN ('biometric_violation','extension_review','unmanned_post','standalone'));

ALTER TABLE public.ias_records
  ADD COLUMN source_id uuid;

CREATE INDEX ias_records_source_idx
  ON public.ias_records (source_type, source_id)
  WHERE source_type IS NOT NULL;

COMMENT ON COLUMN public.ias_records.source_type IS
  'Where this IAS was escalated from. NULL for admin-initiated standalone.';
COMMENT ON COLUMN public.ias_records.source_id IS
  'FK target depends on source_type — e.g. biometric_violations.id when source_type=biometric_violation. Soft FK (not enforced) to keep cross-domain coupling loose.';
