-- 20260728010100_revert_legacy_end_date_backfill.sql
--
-- Fix 3 of docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md.
--
-- SYMPTOM: 9 guards — 7 of them currently on duty — carry a closed employment
-- episode whose exit date PRECEDES their own start date. [name removed],
-- ([code removed]) starts 2026-06-15 and "exited" 2025-05-02. [name removed],
-- (18816) starts 2026-05-15 and "exited" 2019-04-05.
--
-- CAUSE: 20260728000000 backfilled `end_date` onto `legacy_array` episodes from
-- `employees.end_date` — a scalar that #747's own notes describe as stale. Those
-- rows are not stints. Each is a PRIOR-GUARD-CODE MARKER: the guard's old code
-- from before the episodes system, deliberately carrying NULL start_date and
-- NULL end_date (see the header comment on 20260527174711). Stamping an exit
-- date on one turns a marker into a fake resignation.
--
-- FIX: re-NULL `end_date` on exactly those rows, restoring them to pure markers.
--
-- `exit_reason` stays 'unknown_legacy'. That is deliberate and load-bearing:
-- `_sync_previous_guard_codes_from_episodes()` rebuilds
-- `employees.previous_guard_codes` from rows where
-- `guard_code IS NOT NULL AND exit_reason IS NOT NULL`, so NULLing the exit
-- reason (or deleting the row) would wipe the prior-code ledger for 862 guards —
-- exactly the data CLAUDE.md invariant #16 depends on for matching guards
-- against external sheets and vendor CSVs. Proved by a rolled-back prod probe:
-- deleting one such row dropped that guard's previous_guard_codes 1 -> 0.
--
-- Rows are identified by the marker `notes` string 20260728000000 wrote, not by
-- hardcoded ids, so this stays honest if the row set differs on replay.

CREATE TABLE IF NOT EXISTS public._backup_legacy_end_date_revert_20260728 (
  id           uuid PRIMARY KEY,
  employee_id  uuid,
  guard_code   text,
  source       text,
  exit_reason  text,
  start_date   date,
  old_end_date date,
  notes        text,
  archived_at  timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON public._backup_legacy_end_date_revert_20260728 TO authenticated;
GRANT ALL    ON public._backup_legacy_end_date_revert_20260728 TO service_role;

DO $mig$
DECLARE
  c_marker CONSTANT text := 'end_date recovered from employees.end_date by 20260728000000';
  v_before_codes int;
  v_after_codes  int;
  v_before_rows  int;
  v_after_rows   int;
  v_archived     int;
  v_updated      int;
  v_nonlegacy    int;
BEGIN
  SELECT COALESCE(SUM(COALESCE(array_length(previous_guard_codes, 1), 0)), 0),
         count(*) FILTER (WHERE COALESCE(array_length(previous_guard_codes, 1), 0) > 0)
    INTO v_before_codes, v_before_rows
    FROM public.employees;

  -- Guard: the marker should only ever sit on legacy_array rows. If a later
  -- migration reused the string on a real stint, stop rather than blank a date
  -- that means something.
  SELECT count(*) INTO v_nonlegacy
    FROM public.employee_employment_episodes
   WHERE notes = c_marker AND source <> 'legacy_array';
  IF v_nonlegacy <> 0 THEN
    RAISE EXCEPTION 'marker found on % non-legacy_array episode(s) — refusing to blank real exit dates', v_nonlegacy;
  END IF;

  INSERT INTO public._backup_legacy_end_date_revert_20260728
    (id, employee_id, guard_code, source, exit_reason, start_date, old_end_date, notes)
  SELECT id, employee_id, guard_code, source, exit_reason, start_date, end_date, notes
    FROM public.employee_employment_episodes
   WHERE notes = c_marker AND source = 'legacy_array' AND end_date IS NOT NULL
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_archived = ROW_COUNT;

  UPDATE public.employee_employment_episodes
     SET end_date = NULL,
         notes    = 'prior-code marker; end_date reverted by 20260728010100 (see spec 2026-07-27 Fix 3)'
   WHERE notes = c_marker AND source = 'legacy_array' AND end_date IS NOT NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_updated <> v_archived THEN
    RAISE EXCEPTION 'archived % rows but reverted % — refusing to leave an incomplete archive',
      v_archived, v_updated;
  END IF;

  -- The whole point of keeping exit_reason: the prior-code ledger must survive.
  SELECT COALESCE(SUM(COALESCE(array_length(previous_guard_codes, 1), 0)), 0),
         count(*) FILTER (WHERE COALESCE(array_length(previous_guard_codes, 1), 0) > 0)
    INTO v_after_codes, v_after_rows
    FROM public.employees;

  IF v_after_codes <> v_before_codes OR v_after_rows <> v_before_rows THEN
    RAISE EXCEPTION 'DATA SAFETY: previous_guard_codes moved (% codes/% guards -> % codes/% guards) — rolling back',
      v_before_codes, v_before_rows, v_after_codes, v_after_rows;
  END IF;

  RAISE NOTICE 'legacy end_date revert: % markers restored, previous_guard_codes steady at % codes across % guards',
    v_updated, v_after_codes, v_after_rows;
END $mig$;
