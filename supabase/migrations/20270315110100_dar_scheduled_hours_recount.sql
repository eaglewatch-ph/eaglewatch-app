-- Re-count the past DAR shifts by the rule of 20270315110000 (owner decision 2026-12-29: the ones in closed pay periods too).
-- Target: a present, not hand-edited DAR cell with both times, at a (site, date) the DAR OWNS (dar_owns_hours), that counts MORE than its credited hours. DAR cells at other dates are left alone.
-- Reversible: hours_worked keeps the clock hours, only hours_rendered changes (and the confirmation tick on a changed cell is cleared).
-- No target rows = a no-op.
-- One transaction: it takes every target's guard-day lock first, then updates (the order of 20270315110000's recalculate), and refuses a target set too large for that.
-- replay-ok: both RAISE EXCEPTIONs need target rows (too many, or one left over), which an empty replay has none of.
SET LOCAL lock_timeout = '5s';

DO $recount$
DECLARE
  v_cell record;
  v_days jsonb;
  v_done int := 0;
BEGIN
  SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.work_date, x.guard_id), '[]') INTO v_days FROM (
    SELECT c.guard_id, c.work_date, c.detachment_id, c.shift FROM public.dtr_entries c
     WHERE c.source = 'dar' AND c.status = 'present' AND c.manually_edited_at IS NULL AND c.time_in IS NOT NULL AND c.time_out IS NOT NULL
       AND public.dar_owns_hours(c.detachment_id, c.work_date)
       AND c.hours_rendered > public.dar__credited_hours(c.guard_id, c.detachment_id, c.work_date, c.shift, c.hours_worked)) x;
  IF jsonb_array_length(v_days) > 1500 THEN
    RAISE EXCEPTION 'dar_scheduled_hours_recount: % target rows is more than one transaction may lock, split it', jsonb_array_length(v_days);
  END IF;
  FOR v_cell IN SELECT * FROM jsonb_to_recordset(v_days) AS t(guard_id uuid, work_date date) LOOP
    PERFORM public.dar_claim_lock(v_cell.guard_id, v_cell.work_date);
  END LOOP;
  FOR v_cell IN SELECT * FROM jsonb_to_recordset(v_days) AS t(guard_id uuid, work_date date, detachment_id uuid, shift text) LOOP
    IF public.dar__recredit_cell(v_cell.guard_id, v_cell.work_date, v_cell.detachment_id, v_cell.shift, true) = 'changed' THEN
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
