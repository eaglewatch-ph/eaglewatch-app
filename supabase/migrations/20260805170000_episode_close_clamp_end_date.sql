-- An employment episode must never END before it STARTS.
--
-- `_episode_lifecycle_on_status_change` is asymmetric today:
--
--   * the RE-OPEN path (terminal -> non-terminal) already clamps, so a returning
--     guard cannot get an episode that starts before their last one ended:
--         IF v_last_end IS NOT NULL AND v_start <= v_last_end THEN
--           v_start := GREATEST(v_today_pht, v_last_end + 1);
--
--   * the CLOSE path (non-terminal -> terminal) does NOT. It writes
--     `end_date = COALESCE(NEW.end_date, v_today_pht)` onto the open episode
--     verbatim. When NEW.end_date precedes that episode's start_date the write
--     violates the `episodes_dates_sane` CHECK and raises.
--
-- Why that matters beyond one bad row: the roster reseed applies in chunks, one
-- transaction per chunk, so the exception aborts every row in the chunk. In one
-- round a single returned guard (back via acknowledged movements while the Glide
-- export still carried the years-old exit) halted
-- the import at batch 2 of 11 and left production partially reseeded.
--
-- The fix mirrors the guard the re-open path already has: clamp the close date
-- up to the episode's own start. A stale exit date can then never write an
-- impossible interval, and no writer -- reseed, movement UI, cron
-- materialisation -- can abort a transaction on it.
--
-- GREATEST ignores NULLs in Postgres, so an episode with a NULL start_date is
-- unaffected (it keeps COALESCE(NEW.end_date, today)).
--
-- The reseed additionally REFUSES to send such a row at all
-- (scripts/reseed_employees_from_xls_2026_08_05.py:suppress_stale_exit_dates),
-- so the stale status never lands and the guard is reported for a Glide fix.
-- This trigger is the backstop for every other write path.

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
       SET end_date      = GREATEST(COALESCE(NEW.end_date, v_today_pht), start_date),
           exit_reason   = NEW.status,
           detachment_id = NEW.detachment_id,
           position      = NEW.position
     WHERE employee_id = NEW.id AND exit_reason IS NULL;

    UPDATE public.employees
       SET detachment_id = NULL
     WHERE id = NEW.id AND detachment_id IS NOT NULL;
  END IF;

  IF v_was_terminal AND NOT v_is_terminal THEN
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

    UPDATE public.employees
       SET end_date = NULL
     WHERE id = NEW.id AND end_date IS NOT NULL;
  END IF;

  RETURN NEW;
END;
$function$;
