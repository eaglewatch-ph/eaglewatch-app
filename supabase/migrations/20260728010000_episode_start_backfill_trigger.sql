-- 20260728010000_episode_start_backfill_trigger.sql
--
-- Fix 1 of docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md.
--
-- SYMPTOM: 17 guards with real service (7-52 days, 10 of them currently on_duty)
-- are shown "0.0 years" on the Experience page while the SAME page reports their
-- hire date correctly — the page contradicts itself.
--
-- CAUSE: `_episode_open_on_insert()` copies `NEW.start_date` verbatim into the
-- opening episode. A guard created before their start date is known
-- (`for_interview` -> later deployed) gets a NULL-start episode, and nothing
-- backfills it when `employees.start_date` is filled in later. The view's
-- fallback to `employees.start_date` is gated on "no episode exists at all", and
-- the null-dated episode DOES exist, so the fallback is skipped and the view
-- returns a CONFIDENT zero rather than "unknown". Live and ongoing — the newest
-- such row was created 2026-07-27.
--
-- This migration does two things:
--   1a. stops the bleed with an AFTER UPDATE OF start_date trigger on employees;
--   1b. backfills the 18 rows already in that state.
--
-- DATA-SAFETY CONSTRAINT (spec 1.3) — the `source = 'legacy_array'` guard below
-- is LOAD-BEARING, not defensive tidiness. The 862 `legacy_array` rows are not
-- junk: each carries a guard's OLD guard_code from before the episodes system,
-- and `_sync_previous_guard_codes_from_episodes()` rebuilds
-- `employees.previous_guard_codes` FROM them. They are deliberately dateless
-- (see the header comment on 20260527174711). Dating them would invent a
-- duplicate overlapping interval on 862 guards. Both the trigger and the
-- backfill exclude them, and both are asserted afterwards.

-- ---------------------------------------------------------------------------
-- 1a. Trigger — keep the open episode's start in step with employees.start_date
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public._episode_backfill_start_on_employee_start_set()
RETURNS trigger
LANGUAGE plpgsql
-- Not SECURITY DEFINER — matches its four siblings (_episode_open_on_insert,
-- _episode_lifecycle_on_status_change, _episode_code_sync,
-- _sync_previous_guard_codes_from_episodes), which all run as the caller.
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
BEGIN
  -- An AFTER trigger must issue an UPDATE, not assign to NEW (the #747 lesson:
  -- assigning to NEW in an AFTER trigger is silently discarded).
  UPDATE public.employee_employment_episodes
     SET start_date = NEW.start_date
   WHERE employee_id = NEW.id
     AND start_date IS NULL          -- never clobber a real value
     AND end_date   IS NULL          -- the OPEN episode only; backfill invariant
                                     -- #3 of 20260527174712 guarantees at most
                                     -- one open episode per active guard
     AND source <> 'legacy_array';   -- prior-code markers MUST stay dateless
  RETURN NEW;
END $$;

COMMENT ON FUNCTION public._episode_backfill_start_on_employee_start_set() IS
  'Dates the open employment episode when employees.start_date is first set '
  '(guards hired as for_interview get a NULL-start episode). Excludes '
  'source=''legacy_array'' — those rows are prior-guard-code markers and are '
  'deliberately dateless; dating them would fabricate an overlapping interval '
  'and is the one thing this trigger must never do.';

DROP TRIGGER IF EXISTS tr_episode_backfill_start ON public.employees;
CREATE TRIGGER tr_episode_backfill_start
AFTER UPDATE OF start_date ON public.employees
FOR EACH ROW
WHEN (NEW.start_date IS NOT NULL AND OLD.start_date IS DISTINCT FROM NEW.start_date)
EXECUTE FUNCTION public._episode_backfill_start_on_employee_start_set();

-- ---------------------------------------------------------------------------
-- 1b. Backfill the rows already in that state
-- ---------------------------------------------------------------------------
-- Scope: source='movement' episodes with a NULL start where employees.start_date
-- is available (18 rows on prod at authoring time). `employees.start_date` is a
-- defensible source — it precedes the guard's first DTR entry in every case
-- where one exists ([name removed] 07-03 -> first DTR 07-07; [name removed] 07-10 -> 07-11;
-- [name removed] 07-01 -> 07-16).
--
-- NOT backfilled: the 148 `xls_import` null-start rows, because
-- `employees.start_date` is unavailable for ALL of them — there is nothing to
-- backfill from. They are left alone rather than guessed at.

CREATE TABLE IF NOT EXISTS public._backup_episode_start_backfill_20260728 (
  id            uuid PRIMARY KEY,
  employee_id   uuid,
  guard_code    text,
  source        text,
  exit_reason   text,
  old_start_date date,
  new_start_date date,
  end_date      date,
  archived_at   timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON public._backup_episode_start_backfill_20260728 TO authenticated;
GRANT ALL    ON public._backup_episode_start_backfill_20260728 TO service_role;

DO $mig$
DECLARE
  v_before_codes  int;
  v_after_codes   int;
  v_legacy_dated  int;
  v_archived      int;
  v_updated       int;
  v_remaining     int;
BEGIN
  -- Baselines that MUST NOT move.
  SELECT COALESCE(SUM(COALESCE(array_length(previous_guard_codes, 1), 0)), 0)
    INTO v_before_codes FROM public.employees;

  INSERT INTO public._backup_episode_start_backfill_20260728
    (id, employee_id, guard_code, source, exit_reason, old_start_date, new_start_date, end_date)
  SELECT ep.id, ep.employee_id, ep.guard_code, ep.source, ep.exit_reason,
         ep.start_date, e.start_date, ep.end_date
    FROM public.employee_employment_episodes ep
    JOIN public.employees e ON e.id = ep.employee_id
   WHERE ep.source = 'movement'
     AND ep.start_date IS NULL
     AND e.start_date IS NOT NULL
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_archived = ROW_COUNT;

  UPDATE public.employee_employment_episodes ep
     SET start_date = e.start_date
    FROM public.employees e
   WHERE e.id = ep.employee_id
     AND ep.source = 'movement'          -- excludes legacy_array by construction
     AND ep.start_date IS NULL
     AND e.start_date IS NOT NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_updated <> v_archived THEN
    RAISE EXCEPTION 'archived % rows but updated % — refusing to leave an incomplete archive',
      v_archived, v_updated;
  END IF;

  -- Post-assert 1: no prior-code marker gained a date.
  SELECT count(*) INTO v_legacy_dated
    FROM public.employee_employment_episodes
   WHERE source = 'legacy_array' AND start_date IS NOT NULL;
  IF v_legacy_dated <> 0 THEN
    RAISE EXCEPTION 'DATA SAFETY: % legacy_array rows now carry a start_date — rolling back', v_legacy_dated;
  END IF;

  -- Post-assert 2: previous_guard_codes is byte-for-byte as many entries as before.
  SELECT COALESCE(SUM(COALESCE(array_length(previous_guard_codes, 1), 0)), 0)
    INTO v_after_codes FROM public.employees;
  IF v_after_codes <> v_before_codes THEN
    RAISE EXCEPTION 'DATA SAFETY: previous_guard_codes cardinality moved % -> % — rolling back',
      v_before_codes, v_after_codes;
  END IF;

  -- Post-assert 3: the only movement null-start rows left are the ones with
  -- nothing to backfill from.
  SELECT count(*) INTO v_remaining
    FROM public.employee_employment_episodes ep
    JOIN public.employees e ON e.id = ep.employee_id
   WHERE ep.source = 'movement' AND ep.start_date IS NULL AND e.start_date IS NOT NULL;
  IF v_remaining <> 0 THEN
    RAISE EXCEPTION 'expected 0 backfillable movement rows left, found %', v_remaining;
  END IF;

  RAISE NOTICE 'episode start backfill: % rows dated, previous_guard_codes steady at %',
    v_updated, v_after_codes;
END $mig$;
