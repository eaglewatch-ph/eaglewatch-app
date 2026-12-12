-- Clear stale clock hours left on non-working DTR cells.
--
-- `editDtrEntry` (lib/dtr-actions.ts) used to write only `hours_rendered` and
-- `status` when a supervisor flipped a Present cell to Day-off. `hours_worked`
-- kept the original shift length, and every consumer that reads
-- `hours_rendered ?? hours_worked` then billed a full shift for a cell that
-- renders "D" from its status.
--
-- Reported by the Ayala East Gallery supervisor 2026-08-07: one guard's row
-- read 72 hrs for five 12-hour shifts + one day-off, and the detachment total
-- read 3036 instead of 3024.
--
-- The sound-off trigger (20260702160000) already writes hours_worked = 0 for a
-- day-off, so this repair just brings manually-edited rows in line with it.
-- Set-based and idempotent: re-running finds nothing, and it no-ops on a fresh
-- e2e replay database where no such row exists.

DO $$
DECLARE
  v_matched int;
BEGIN
  SELECT count(*) INTO v_matched
  FROM public.dtr_entries
  WHERE status IN ('day_off', 'absent', 'leave')
    AND COALESCE(hours_worked, 0) > 0;

  IF v_matched = 0 THEN
    RAISE NOTICE 'dtr_nonworking_clear_stale_hours: no affected rows — skipping';
    RETURN;
  END IF;

  UPDATE public.dtr_entries
  SET hours_worked   = 0,
      hours_rendered = NULL,
      time_in        = NULL,
      time_out       = NULL,
      is_extension   = false,
      is_undertime   = false
  WHERE status IN ('day_off', 'absent', 'leave')
    AND COALESCE(hours_worked, 0) > 0;

  RAISE NOTICE 'dtr_nonworking_clear_stale_hours: cleared % row(s)', v_matched;
END $$;
