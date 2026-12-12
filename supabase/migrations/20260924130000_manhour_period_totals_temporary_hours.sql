-- Augmentation (tenant-paid) / temporary-reduction hours as a SEPARATE figure
-- alongside the existing billed/actual snapshot, per the 2026-09-24 owner
-- decision: augmentation and temporary reductions must NOT be folded into
-- "billed" hours (billed stays permanent-only IDOF — the client's standing
-- contract). Excess/shortfall verdicts must instead be judged against
-- permanent + temporary authorization, so an approved augmentation guard no
-- longer reads as unexplained excess and a temporary reduction no longer
-- reads as shortfall.
--
-- This column carries the trailing-8-bucket per-detachment "authorised
-- temporary hours" figure the daily manhour-period-snapshot cron computes
-- (lib/manhour/period-snapshot.ts, computeTemporaryHours in
-- lib/manhour/period-snapshot-pure.ts) so the Manhour Trend card and its
-- readers don't have to recompute it from raw idof_entries on every read.
--
-- No GRANT / RLS change needed: column privileges inherit the existing
-- manhour_period_totals table grants and policies (house style — see
-- 20260818140000_dtr_filing_start_date.sql).
--
-- Deliberately NULLABLE with no default: NULL is the "not computed yet"
-- marker. The daily cron only refreshes the current + previous buckets plus
-- any bucket it considers incomplete (pickTargetBuckets), so a DEFAULT 0 would
-- have left every older existing row reading a genuine-looking zero forever,
-- even where temporary authorization was approved. With NULL, the cron's
-- backfill pass (planTemporaryBackfill) fills temporary_hours on every NULL
-- row in the trailing window on the next tick — active detachment or not, and
-- without rewriting that row's billed/actual — so there is no SQL
-- re-implementation of the per-date clamp here.
-- The cron always writes a number, so NULL only ever means "predates this
-- column". Readers treat NULL as 0 until then.

ALTER TABLE public.manhour_period_totals
  ADD COLUMN IF NOT EXISTS temporary_hours numeric;

COMMENT ON COLUMN public.manhour_period_totals.temporary_hours IS
  'Signed authorised TEMPORARY hours for this detachment/period — augmentation (tenant-paid, positive) or temporary reduction (negative). Computed the same per-date/per-shift way as billed_hours but from post_type=''temporary'' idof_entries lines, as (clamp(permanent+temporary,0) - clamp(permanent,0)) per shift per date so a reduction can never push effective authorization below zero (see computeTemporaryHoursByShift). Deliberately kept OUT of billed_hours (owner decision 2026-09-24: billed = permanent IDOF only, unaffected by this column). Written by the daily manhour-period-snapshot cron. NULL = not computed yet (a row that predates this column); the cron fills every NULL row in its trailing-8 window, leaving billed_hours/actual_hours untouched. Readers treat NULL as 0.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name   = 'manhour_period_totals'
      AND column_name  = 'temporary_hours'
      AND is_nullable  = 'YES'
  ) THEN
    RAISE EXCEPTION 'manhour_period_totals.temporary_hours missing or NOT NULL after migration';
  END IF;
END $$;
