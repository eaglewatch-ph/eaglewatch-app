-- Restore three things 20260727110000_rehire_restarts_service_clock.sql dropped
-- when it redefined _episode_lifecycle_on_status_change().
--
-- That migration added the rehire clock-restart logic (correct, kept verbatim
-- below) but rewrote the whole function body from scratch, and in doing so
-- silently lost:
--
--   1. UPDATE public.employees SET detachment_id = NULL  — the Bug-3 Option-2
--      invariant: a terminated guard must not keep a live detachment. This is
--      the invariant 20260610230000 asserts and back-stops; without it every
--      guard who goes terminal stays pinned to their last post, so they keep
--      counting as assigned in coverage/headcount surfaces.
--   2. SET search_path TO 'public','extensions','pg_temp' — resolution
--      hardening (Supabase advisor 0011 function_search_path_mutable).
--   3. The Asia/Manila date anchor. It became bare CURRENT_DATE, which is UTC
--      on Supabase, so an exit filed after 16:00 PHT lands on the WRONG DAY
--      (invariant #5).
--
-- Detected by the 2026-07-27 roster reseed: 17 of 17 guards who went terminal
-- kept their detachment_id, where the 2026-07-21 round left 0 of 55 pinned.
-- The rehire migration landed 2026-07-26, exactly between those two rounds.
-- Nothing cleans this up on a schedule, so it accumulates silently.

CREATE OR REPLACE FUNCTION public._episode_lifecycle_on_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_terminal text[] := ARRAY['resigned','dismissed','backout','awol_permanent','deceased'];
  v_was_terminal boolean := OLD.status = ANY(v_terminal);
  v_is_terminal  boolean := NEW.status = ANY(v_terminal);
  v_last_end     date;
  v_start        date;
  v_today_pht    date    := (now() AT TIME ZONE 'Asia/Manila')::date;
BEGIN
  IF v_is_terminal AND NOT v_was_terminal THEN
    UPDATE public.employee_employment_episodes
       SET end_date      = COALESCE(NEW.end_date, v_today_pht),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;

    -- The last posting now lives on the CLOSED episode above, so clear the
    -- live column. Safe: a detachment_id-only UPDATE fires no employee
    -- trigger (this one is AFTER UPDATE OF status) — no recursion.
    UPDATE public.employees
       SET detachment_id = NULL
     WHERE id = NEW.id AND detachment_id IS NOT NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
    -- Rehire clock restart, from 20260727110000 — kept verbatim.
    SELECT max(end_date) INTO v_last_end
      FROM public.employee_employment_episodes
     WHERE employee_id = NEW.id
       AND exit_reason IS NOT NULL
       AND end_date IS NOT NULL;

    v_start := COALESCE(NEW.start_date, v_today_pht);

    IF v_last_end IS NOT NULL AND v_start <= v_last_end THEN
      v_start := GREATEST(v_today_pht, v_last_end + 1);
    END IF;

    INSERT INTO public.employee_employment_episodes
      (employee_id, guard_code, start_date, source)
    VALUES
      (NEW.id, NEW.guard_code, v_start, 'movement');
  END IF;

  RETURN NEW;
END;
$function$;

-- Repair the rows the gap produced (terminal guards still holding a posting).
-- Their detachment is already preserved on the closed episode, so clearing the
-- live column loses nothing.
UPDATE public.employees
SET detachment_id = NULL
WHERE employee_type = 'guard'
  AND status IN ('resigned','dismissed','backout','awol_permanent','deceased')
  AND detachment_id IS NOT NULL;

DO $$
DECLARE v_left int;
BEGIN
  SELECT count(*) INTO v_left FROM public.employees
  WHERE status IN ('resigned','dismissed','backout','awol_permanent','deceased')
    AND detachment_id IS NOT NULL;
  IF v_left > 0 THEN
    RAISE EXCEPTION 'terminal_detachment_clear: % terminal employee(s) still carry detachment_id', v_left;
  END IF;
END $$;
