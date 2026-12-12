-- 20260717170000_reshape_augmentation_reports.sql
-- PR5b Task 5b-1: reshape augmentation_reports into a date-ranged, approval-gated,
-- ledger-materialising report + add the idof_entries back-link for clean provenance.
-- Table verified empty (0 rows) → no data migration, no shims.
BEGIN;

-- 1. New columns on augmentation_reports
ALTER TABLE public.augmentation_reports
  ADD COLUMN IF NOT EXISTS end_date       date,
  ADD COLUMN IF NOT EXISTS idof_entry_id  uuid REFERENCES public.idof_entries(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS report_kind    text NOT NULL DEFAULT 'augmentation',
  ADD COLUMN IF NOT EXISTS guards_count   int  NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS completed_at   timestamptz,
  ADD COLUMN IF NOT EXISTS completed_by   uuid REFERENCES auth.users(id);

-- 1b. temporary_reduction reports have no augmenting guard → drop the NOT NULL.
--     (Table is empty so this is safe; the augmentation kind still requires a guard
--      via the application layer / form, not a DB CHECK.)
ALTER TABLE public.augmentation_reports
  ALTER COLUMN augmenting_guard_id DROP NOT NULL;

-- 2. Constraints
ALTER TABLE public.augmentation_reports
  ADD CONSTRAINT augmentation_reports_report_kind_check
    CHECK (report_kind IN ('augmentation','temporary_reduction')),
  ADD CONSTRAINT augmentation_reports_guards_count_check
    CHECK (guards_count >= 1),
  ADD CONSTRAINT augmentation_reports_end_after_start_check
    CHECK (end_date IS NULL OR end_date >= report_date);

-- 3. Reshape review_status CHECK: pending -> approved|rejected, plus completed.
--    Drops the dead acknowledged/flagged values (0 rows use them).
ALTER TABLE public.augmentation_reports DROP CONSTRAINT IF EXISTS augmentation_reports_review_status_check;
ALTER TABLE public.augmentation_reports
  ADD CONSTRAINT augmentation_reports_review_status_check
    CHECK (review_status IN ('pending','approved','rejected','completed'));

-- 4. Partial unique index: at most one ledger row per report
CREATE UNIQUE INDEX IF NOT EXISTS augmentation_reports_idof_entry_uniq
  ON public.augmentation_reports (idof_entry_id) WHERE idof_entry_id IS NOT NULL;

-- 5. Back-link on idof_entries for clean provenance (NOT import_source — avoids the 6-site
--    collision where import_source IS NOT NULL blocks accounting notify + mis-buckets History).
ALTER TABLE public.idof_entries
  ADD COLUMN IF NOT EXISTS augmentation_report_id uuid
    REFERENCES public.augmentation_reports(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idof_entries_augmentation_report_id_idx
  ON public.idof_entries (augmentation_report_id) WHERE augmentation_report_id IS NOT NULL;

COMMIT;
