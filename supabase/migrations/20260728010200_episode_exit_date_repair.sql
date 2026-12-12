-- 20260728010200 (episode exit-date repair)
--
-- Fix 5 of docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md.
--
-- SYMPTOM: one real resignation is invisible to every dashboard. One guard
-- resigned; `employees.end_date` is set (date D1), but the
-- employment episode has a `start_date` (D0) and a NULL `end_date`. Every
-- consumer of the table requires a non-null `end_date` — the Attrition Mix card,
-- the Experience page's lostEpisodes and trend, exited-milestone reconstruction —
-- so the departure simply never happened as far as the app is concerned.
--
-- It went unnoticed because `employee_type` is 'supervisor' and every existing
-- surface is scoped to guards. That is also why the Fix 6a anomaly rule that
-- lands alongside this covers ALL employee types, not just guards.
--
-- FIX: copy `employees.end_date` onto the episode. Keyed on SHAPE, not on a
-- hardcoded id, and asserted to match exactly one row — this is the only row in
-- the whole table with this shape, so a match count other than 1 means the data
-- moved under us and the migration should stop rather than guess.
--
-- Not touched: `source = 'legacy_array'` rows. They are prior-guard-code markers
-- that are deliberately dateless (spec 1.3) and would be wrecked by this update;
-- the WHERE clause excludes them explicitly.

DO $mig$
DECLARE
  v_matched int;
  v_updated int;
  v_insane  int;
BEGIN
  SELECT count(*) INTO v_matched
    FROM public.employee_employment_episodes ep
    JOIN public.employees e ON e.id = ep.employee_id
   WHERE ep.source <> 'legacy_array'
     AND ep.exit_reason IS NOT NULL
     AND ep.end_date   IS NULL
     AND ep.start_date IS NOT NULL
     AND e.end_date    IS NOT NULL
     AND e.end_date   >= ep.start_date;

  -- This is a one-time repair keyed to a single PRODUCTION row. Any database
  -- that contains none of them is not prod — a from-zero CI replay or a fresh
  -- local stack — and there is simply nothing here to repair, so skip rather
  -- than raise. Without this the migration can only ever succeed against prod:
  -- on an empty database the target counts as missing, the exception fires and
  -- `supabase db reset` dies, taking the whole e2e suite with it. (It did:
  -- main went red the moment this landed. Same guard as
  -- 20260727200000_backfill_reseed_exit_dates.sql.)
  --
  -- Deliberately NOT loosened further: a count >1 still raises, so a genuine
  -- anomaly on prod — a second episode drifting into this shape — fails loudly
  -- exactly as before.
  IF v_matched = 0 THEN
    RAISE NOTICE 'episode_exit_date_repair: no closed-but-undated episode present — not the production database, skipping';
    RETURN;
  END IF;

  IF v_matched <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1 closed-but-undated episode with a usable employees.end_date, found %', v_matched;
  END IF;

  UPDATE public.employee_employment_episodes ep
     SET end_date = e.end_date,
         notes    = COALESCE(ep.notes || ' | ', '')
                    || 'end_date set from employees.end_date by 20260728010200 (spec 2026-07-27 Fix 5)'
    FROM public.employees e
   WHERE e.id = ep.employee_id
     AND ep.source <> 'legacy_array'
     AND ep.exit_reason IS NOT NULL
     AND ep.end_date   IS NULL
     AND ep.start_date IS NOT NULL
     AND e.end_date    IS NOT NULL
     AND e.end_date   >= ep.start_date;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'expected to close 1 episode, closed %', v_updated;
  END IF;

  -- episodes_dates_sane would have thrown already; assert anyway so the intent
  -- is readable rather than implied by a constraint name.
  SELECT count(*) INTO v_insane
    FROM public.employee_employment_episodes
   WHERE end_date IS NOT NULL AND start_date IS NOT NULL AND end_date < start_date;
  IF v_insane <> 0 THEN
    RAISE EXCEPTION 'DATA SAFETY: % episode(s) now end before they start', v_insane;
  END IF;
END $mig$;
