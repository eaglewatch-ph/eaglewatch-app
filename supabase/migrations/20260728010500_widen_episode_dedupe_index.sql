-- 20260728010500_widen_episode_dedupe_index.sql
--
-- NOT in the original spec. Found while applying Fix 5, which tripped a live
-- data-loss class that had to be understood before it could be repaired.
--
-- THE INDEX
--
--   employee_employment_episodes_no_exact_dupes
--     UNIQUE (employee_id, start_date, end_date, exit_reason) NULLS NOT DISTINCT
--
-- added yesterday by 20260727090000_dedupe_employment_episodes.sql, whose
-- CLASS 1 cleanup deleted "112 extra null-dated 'unknown_legacy' placeholders
-- across 100 guards" on the reasoning that "they carry no dates, so nothing
-- reads them; they are pure table noise."
--
-- WHY THAT IS WRONG
--
-- Those rows are not noise and they are read. Each one carries a DISTINCT
-- `guard_code` — a guard's OLD code from before the episodes system — and
-- `_sync_previous_guard_codes_from_episodes()` rebuilds
-- `employees.previous_guard_codes` from exactly them (spec §1.3). The index does
-- not include `guard_code`, so it treats two markers for two DIFFERENT prior
-- codes as duplicates of each other. Consequences, both live:
--
--   1. A guard can no longer HOLD more than one prior code in the derived
--      representation. 112 codes across 100 guards lost their backing row.
--   2. `previous_guard_codes` is derived, not authoritative — the sync trigger
--      REPLACES the whole array on any episode write. So those 112 codes (plus
--      29 more that the roster reseed wrote straight into the array without
--      creating markers — 141 across 129 employees in total) are armed: the
--      next movement, status change or reseed touching any of those employees'
--      episodes silently shortens the array. No error, no log.
--
-- This already fired once: Fix 5 (20260728010200) updated one episode for one
-- guard, and that guard's prior code — stable across the earlier
-- snapshots — was recomputed away. Verified against the 07-20 snapshot,
-- that is the ONLY code lost so far; the other 141 are still armed, which is why
-- this lands now rather than as a follow-up.
--
-- `previous_guard_codes` is the data CLAUDE.md invariant #16 depends on
-- ("Reapplied employees — match by name, never auto-update guard_code") for
-- matching guards against external sheets and vendor CSVs.
--
-- THE FIX
--
-- Add `guard_code` to the index. Two markers for two different prior codes are
-- not duplicates — they are two different facts — so this restores the index to
-- what its own name says it does ("no EXACT dupes") rather than weakening it.
-- Verified against live data: 0 existing rows collide under the wider key, so
-- this is a pure widening with no cleanup required.
--
-- The CLASS 2 half of 20260727090000 (four guards holding two terminal episodes
-- for the same stint) is unaffected — those rows differ in dates, not codes.

DO $mig$
DECLARE
  v_collisions int;
BEGIN
  -- Refuse to widen if the wider key is not actually unique — that would mean
  -- real duplicate rows are hiding behind differing guard codes.
  SELECT count(*) INTO v_collisions FROM (
    SELECT 1 FROM public.employee_employment_episodes
     GROUP BY employee_id, start_date, end_date, exit_reason, guard_code
    HAVING count(*) > 1) x;
  IF v_collisions <> 0 THEN
    RAISE EXCEPTION '% duplicate group(s) under the wider key — clean those first', v_collisions;
  END IF;
END $mig$;

DROP INDEX IF EXISTS public.employee_employment_episodes_no_exact_dupes;

CREATE UNIQUE INDEX employee_employment_episodes_no_exact_dupes
  ON public.employee_employment_episodes
  (employee_id, start_date, end_date, exit_reason, guard_code)
  NULLS NOT DISTINCT;

COMMENT ON INDEX public.employee_employment_episodes_no_exact_dupes IS
  'Stops byte-identical episode rows. guard_code is part of the key ON PURPOSE: '
  'two null-dated unknown_legacy markers carrying DIFFERENT prior guard codes '
  'are two different facts, not duplicates, and employees.previous_guard_codes '
  'is derived from them (see 20260728010500 and the 2026-07-27 episode-date-'
  'integrity spec §1.3). Narrowing this key again caps every guard at one prior '
  'code and silently drops the rest.';

DO $verify$
DECLARE v_cols text;
BEGIN
  SELECT indexdef INTO v_cols FROM pg_indexes
   WHERE schemaname = 'public' AND indexname = 'employee_employment_episodes_no_exact_dupes';
  IF v_cols IS NULL OR position('guard_code' IN v_cols) = 0 THEN
    RAISE EXCEPTION 'dedupe index did not come back with guard_code in the key';
  END IF;
  IF position('NULLS NOT DISTINCT' IN v_cols) = 0 THEN
    RAISE EXCEPTION 'dedupe index lost NULLS NOT DISTINCT — null-dated rows would stop being compared';
  END IF;
END $verify$;
