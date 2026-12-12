-- 20260603_010200_ias_records_single_post_source_unique.sql
-- Durable guard against duplicate single-post IAS records for the same escalation.
-- There is a narrow crash window (ias_records inserted, then the process dies before
-- the escalation row is linked back). A retry would otherwise mint a SECOND blotter +
-- ias_records for the same case. This partial unique index makes that impossible at the
-- DB level; the server action adopts the existing row on 23505 instead of double-filing.
-- Scoped to single_post_recon so it never affects the biometric/other escalation paths.
CREATE UNIQUE INDEX IF NOT EXISTS ias_records_single_post_source_uniq
  ON public.ias_records (source_id)
  WHERE source_type = 'single_post_recon';
