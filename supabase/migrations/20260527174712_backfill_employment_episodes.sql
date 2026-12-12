-- Backfill employee_employment_episodes from current employees state.
-- For OPEN episodes, leave detachment_id and position NULL (employees.detachment_id
-- is always authoritative for current). For CLOSED episodes, snapshot the
-- current values as best-we-have at backfill time.
-- See docs/superpowers/specs/2026-05-28-employee-employment-episodes-design.md.

SET LOCAL statement_timeout = '300s';

-- Disable the previous_guard_codes sync trigger during backfill: otherwise
-- the per-row trigger fires while inserting the current-tenure episodes
-- (which all have empty closed-episode history at that point), eagerly
-- rebuilding employees.previous_guard_codes as '{}' BEFORE the legacy
-- episodes are inserted — destroying the source data the second INSERT
-- needs to unnest. We re-enable + force-resync at the bottom.
ALTER TABLE public.employee_employment_episodes DISABLE TRIGGER tr_episodes_sync_array;

-- 1. Current employment episode (one per guard employee).
-- 12 of ~9k terminal rows have end_date < start_date (legacy data anomaly).
-- GREATEST clamps end_date to >= start_date so the episodes_dates_sane
-- check passes.  Anomaly is preserved at the employees row; we just don't
-- propagate it into episodes.
INSERT INTO public.employee_employment_episodes
  (employee_id, guard_code, start_date, end_date, exit_reason,
   detachment_id, position, source)
SELECT
  e.id,
  e.guard_code,
  e.start_date,
  CASE WHEN e.status IN ('resigned','dismissed','backout','awol_permanent','deceased')
       THEN GREATEST(COALESCE(e.end_date, CURRENT_DATE), COALESCE(e.start_date, '1900-01-01'::date)) END,
  CASE WHEN e.status IN ('resigned','dismissed','backout','awol_permanent','deceased')
       THEN e.status END,
  CASE WHEN e.status IN ('resigned','dismissed','backout','awol_permanent','deceased')
       THEN e.detachment_id END,
  CASE WHEN e.status IN ('resigned','dismissed','backout','awol_permanent','deceased')
       THEN e.position END,
  'xls_import'
FROM public.employees e
WHERE e.employee_type = 'guard';

-- 2. Legacy "prior code" episodes from previous_guard_codes
INSERT INTO public.employee_employment_episodes
  (employee_id, guard_code, start_date, end_date, exit_reason, source)
SELECT
  e.id,
  unnest(e.previous_guard_codes),
  NULL, NULL, 'unknown_legacy', 'legacy_array'
FROM public.employees e
WHERE e.employee_type = 'guard'
  AND cardinality(e.previous_guard_codes) > 0;

-- 3. Invariant check — open episode count must equal active guard count
DO $$
DECLARE
  v_open int;
  v_expected int;
BEGIN
  SELECT count(*) INTO v_open
    FROM public.employee_employment_episodes WHERE exit_reason IS NULL;
  SELECT count(*) INTO v_expected
    FROM public.employees
    WHERE employee_type='guard'
      AND status NOT IN ('resigned','dismissed','backout','awol_permanent','deceased');
  IF v_open <> v_expected THEN
    RAISE EXCEPTION 'backfill mismatch: % open episodes vs % active guards', v_open, v_expected;
  END IF;
END $$;

-- 4. Re-enable the sync trigger
ALTER TABLE public.employee_employment_episodes ENABLE TRIGGER tr_episodes_sync_array;

-- 5. Force the sync trigger to rebuild employees.previous_guard_codes from
-- the now-complete episodes set.  Touching every legacy row triggers a
-- per-employee recompute (the trigger pulls all closed episodes for that
-- employee). previous_guard_codes ends up canonical.
UPDATE public.employee_employment_episodes SET notes = notes WHERE exit_reason = 'unknown_legacy';
