-- Re-count the past DAR shifts by the rule of 20270315110000 (owner decision 2026-12-29: the ones in closed pay periods too).
-- Target: a present, not hand-edited DAR cell with both times, at a (site, date) the DAR OWNS (dar_owns_hours), that counts MORE than its credited hours. DAR cells at other dates are left alone.
-- Reversible: hours_worked keeps the clock hours, only hours_rendered changes (and the confirmation tick on a changed cell is cleared).
-- No target rows = a no-op.
-- replay-ok: the only RAISE EXCEPTION fires when a target row is left over, which cannot happen on an empty replay.
DO $recount$
DECLARE
  v_cell record;
  v_done int := 0;
BEGIN
  FOR v_cell IN
    SELECT c.guard_id, c.work_date FROM public.dtr_entries c
     WHERE c.source = 'dar' AND c.status = 'present' AND c.manually_edited_at IS NULL AND c.time_in IS NOT NULL AND c.time_out IS NOT NULL
       AND public.dar_owns_hours(c.detachment_id, c.work_date)
       AND c.hours_rendered > public.dar__credited_hours(c.guard_id, c.detachment_id, c.work_date, c.shift, c.hours_worked)
     ORDER BY c.work_date, c.guard_id
  LOOP
    IF public.dar__recredit_cell(v_cell.guard_id, v_cell.work_date, true) = 'changed' THEN
      v_done := v_done + 1;
    END IF;
  END LOOP;
  RAISE NOTICE 'dar_scheduled_hours_recount: % time record(s) re-counted', v_done;

  IF EXISTS (SELECT 1 FROM public.dtr_entries c
              WHERE c.source = 'dar' AND c.status = 'present' AND c.manually_edited_at IS NULL AND c.time_in IS NOT NULL AND c.time_out IS NOT NULL
                AND public.dar_owns_hours(c.detachment_id, c.work_date)
                AND c.hours_rendered > public.dar__credited_hours(c.guard_id, c.detachment_id, c.work_date, c.shift, c.hours_worked)) THEN
    RAISE EXCEPTION 'dar_scheduled_hours_recount: a DAR-owned time record still counts more than its credited hours';
  END IF;
END
$recount$;
