-- Fix: a "day_off" sound-off must never erase a worked shift, and a worked
-- shift (start/end) filed AFTER a day_off must clear the stale day_off status.
--
-- Two corruption mechanisms observed in production (30 DTR cells since 2026-05):
--
--   1. Guard files start + end (real shift), then mis-taps a "day_off" a few
--      minutes later. The day_off branch's unconditional ON CONFLICT overwrote
--      the cell to status='day_off', time_in/out=NULL, hours_worked=0 — wiping
--      the worked shift out of payroll.
--
--   2. Guard files "day_off" first, then is called in and actually works
--      (start + end). The start/end branches never reset status, so the cell
--      stayed status='day_off' even though it now carries real time_in/out and
--      computed hours — a worked shift mislabelled as a rest day.
--
-- Rule encoded here: a worked shift wins over a day_off for the same
-- (guard_id, work_date).
--   • day_off ON CONFLICT: only applies when the existing cell has no worked
--     times (time_in AND time_out both NULL) and is not an authoritative
--     leave/holiday cell — otherwise it is a no-op.
--   • start / end ON CONFLICT: if the existing cell is a stale 'day_off', flip
--     it to 'present'. Other statuses (leave/holiday/absent from DAR/manual)
--     are left untouched, keeping the blast radius to the day_off↔present case.
--
-- The submit-time guard in submitGuardSoundoff blocks the common mis-tap up
-- front; this trigger is the durable backstop across every write path
-- (guard app, SA backfill, arrival sound-off, imports).

CREATE OR REPLACE FUNCTION public.apply_soundoff_to_dtr(p_guard_id uuid, p_store_id uuid, p_detachment_id uuid, p_shift text, p_type text, p_submitted_at timestamp with time zone, p_hours_rendered numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_pht_date   date := (p_submitted_at AT TIME ZONE 'Asia/Manila')::date;
  v_work_date  date;
  v_start_at   timestamptz;
  v_prescribed numeric;
  v_end_ts     timestamptz;
BEGIN
  IF p_type = 'start' THEN
    v_work_date := v_pht_date;
    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_in, status, shift, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_in       = EXCLUDED.time_in,
      store_id      = COALESCE(EXCLUDED.store_id, public.dtr_entries.store_id),
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      -- A start means the guard reported for duty: clear a stale day_off.
      status        = CASE WHEN public.dtr_entries.status = 'day_off' THEN 'present' ELSE public.dtr_entries.status END,
      source        = 'soundoff',
      confirmed_by  = NULL,
      confirmed_at  = NULL,
      updated_at    = now();

  ELSIF p_type = 'end' THEN
    -- Anchor to the matching OPEN start: the most recent start before this end
    -- with no end already closing it. NULL => orphan end (fall back to own date).
    SELECT s.submitted_at INTO v_start_at
    FROM public.guard_soundoffs s
    WHERE s.guard_id = p_guard_id
      AND s.type = 'start'
      AND s.submitted_at < p_submitted_at
      AND NOT EXISTS (
        SELECT 1 FROM public.guard_soundoffs e
        WHERE e.guard_id = p_guard_id AND e.type = 'end'
          AND e.submitted_at > s.submitted_at
          AND e.submitted_at < p_submitted_at)
    ORDER BY s.submitted_at DESC
    LIMIT 1;

    v_work_date  := COALESCE((v_start_at AT TIME ZONE 'Asia/Manila')::date, v_pht_date);
    v_prescribed := public.prescribed_hours_for_shift(p_detachment_id, v_work_date, p_shift);
    v_end_ts     := public.duty_end_for_shift(p_detachment_id, v_work_date, p_shift);

    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, time_out, status, shift,
       hours_worked, hours_rendered, is_extension, is_undertime, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, p_submitted_at, 'present', p_shift,
       NULL, p_hours_rendered,
       CASE
         WHEN p_submitted_at IS NULL THEN false
         WHEN v_end_ts IS NOT NULL THEN p_submitted_at > v_end_ts
         WHEN p_hours_rendered IS NOT NULL AND v_prescribed IS NOT NULL AND p_hours_rendered > v_prescribed THEN true
         ELSE false
       END,
       CASE
         WHEN p_hours_rendered IS NOT NULL AND v_prescribed IS NOT NULL AND p_hours_rendered < v_prescribed THEN true
         ELSE false
       END,
       'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      time_out      = EXCLUDED.time_out,
      detachment_id = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      shift         = COALESCE(EXCLUDED.shift, public.dtr_entries.shift),
      -- An end means the guard rendered duty: clear a stale day_off.
      status        = CASE WHEN public.dtr_entries.status = 'day_off' THEN 'present' ELSE public.dtr_entries.status END,
      hours_worked  = CASE
        WHEN public.dtr_entries.time_in IS NOT NULL
        THEN ROUND(EXTRACT(EPOCH FROM (EXCLUDED.time_out - public.dtr_entries.time_in)) / 3600.0, 2)
        ELSE NULL END,
      hours_rendered = EXCLUDED.hours_rendered,
      is_extension   = EXCLUDED.is_extension,
      is_undertime   = EXCLUDED.is_undertime,
      source         = 'soundoff',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now();

  ELSIF p_type = 'day_off' THEN
    v_work_date := v_pht_date;
    INSERT INTO public.dtr_entries
      (guard_id, store_id, detachment_id, work_date, status, hours_worked, source)
    VALUES
      (p_guard_id, p_store_id, p_detachment_id, v_work_date, 'day_off', 0, 'soundoff')
    ON CONFLICT (guard_id, work_date) DO UPDATE SET
      status         = 'day_off',
      detachment_id  = COALESCE(EXCLUDED.detachment_id, public.dtr_entries.detachment_id),
      time_in        = NULL,
      time_out       = NULL,
      hours_worked   = 0,
      hours_rendered = NULL,
      is_extension   = false,
      is_undertime   = false,
      source         = 'soundoff',
      confirmed_by   = NULL,
      confirmed_at   = NULL,
      updated_at     = now()
    -- Never let a day_off erase an already-recorded worked shift (any worked
    -- time present) or an authoritative leave/holiday cell (e.g. DAR-sourced).
    -- In those cases this becomes a no-op — the existing cell wins.
    WHERE public.dtr_entries.time_in IS NULL
      AND public.dtr_entries.time_out IS NULL
      AND public.dtr_entries.status NOT IN ('leave', 'holiday');
  END IF;
END;
$function$;
