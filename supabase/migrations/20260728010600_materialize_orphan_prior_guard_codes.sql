-- 20260728010600_materialize_orphan_prior_guard_codes.sql
--
-- NOT in the original spec — found while applying Fix 5, and repairing a live
-- data loss it caused. Same subject (prior-guard-code integrity, CLAUDE.md
-- invariant #16), so it ships with it.
--
-- WHAT WENT WRONG
--
-- `employees.previous_guard_codes` is DERIVED, not stored-authoritative:
-- `_sync_previous_guard_codes_from_episodes()` fires on ANY insert/update/delete
-- of an employee's episodes and REPLACES the whole array with what it can derive
-- from `employee_employment_episodes` (rows with a guard_code, a non-null
-- exit_reason, and a code different from the employee's current one).
--
-- So any code in the array WITHOUT a backing episode survives only until the
-- next time anything touches that employee's episodes. Fix 5 updated one episode
-- for one guard, and that guard's prior code — present and
-- stable in the earlier snapshots — was silently
-- recomputed away. That is how this class announces itself: no error, no log,
-- one array quietly shorter.
--
-- HOW BIG IT IS: 129 employees hold 141 such unbacked codes. Every one is armed —
-- a movement, a status change, or the biweekly roster reseed touching any of
-- their episodes wipes it. Sampled, they are unambiguously real prior codes
-- (guards with 2-3 historical codes where only one has an episode), and they are
-- exactly the data invariant #16 relies on for matching guards against external
-- sheets and vendor CSVs.
--
-- WHERE THEY CAME FROM — two sources:
--   • 112 of the 141: deleted yesterday by 20260727090000's CLASS 1 cleanup,
--     which treated the extra markers as "pure table noise". They are not noise;
--     see 20260728010500, which widens the unique index that made them look like
--     duplicates. THAT MIGRATION MUST RUN FIRST — without `guard_code` in the
--     key, the inserts below fail on the 112.
--   • the rest: the roster-reseed RPC writes codes learned from the sheet
--     straight into the array without creating the matching marker episodes.
-- The 20260527174712 backfill created a marker for every code then in the array,
-- so stored == derived that day; drift has accumulated since.
--
-- THE FIX: give every unbacked code the marker episode it should always have
-- had — the same shape as the 862 that already exist (source 'legacy_array',
-- exit_reason 'unknown_legacy', NULL start_date, NULL end_date; spec §1.3). The
-- sync trigger then DERIVES the array it already stores, so the value stops
-- depending on nobody touching anything.
--
-- NOTE — this repairs the backlog, it does NOT stop the source. The reseed RPC
-- will re-introduce drift on its next run unless it is taught to create markers
-- too (or the sync is made additive rather than replacing). Flagged as a
-- follow-up, not silently assumed fixed.

DROP TABLE IF EXISTS _orphan_prior_codes;

-- Every (employee, code) pair in the array with no backing episode.
CREATE TEMP TABLE _orphan_prior_codes AS
WITH derived AS (
  SELECT e.id AS employee_id,
         COALESCE(e.previous_guard_codes, '{}') AS stored,
         COALESCE((
           SELECT array_agg(DISTINCT ep.guard_code)
           FROM public.employee_employment_episodes ep
           WHERE ep.employee_id = e.id
             AND ep.guard_code IS NOT NULL
             AND ep.guard_code <> COALESCE(e.guard_code, '')
             AND ep.exit_reason IS NOT NULL
         ), '{}') AS derived
  FROM public.employees e
)
SELECT employee_id, code
FROM derived, LATERAL (
  SELECT unnest(stored) AS code
  EXCEPT
  SELECT unnest(derived)
) x;

-- One guard's prior code, already recomputed away by Fix 5 and therefore no longer
-- visible in the array — recovered from the most recent employees snapshot.
-- `to_regclass` guard so this still replays where no snapshot tables exist
-- (e2e CI): prod-id data backfills must no-op off-prod.
DO $restore$
DECLARE v_restored int := 0;
BEGIN
  IF to_regclass('public.employees_backup_20260720') IS NOT NULL THEN
    INSERT INTO _orphan_prior_codes (employee_id, code)
    SELECT b.id, c.code
      FROM public.employees_backup_20260720 b
      JOIN public.employees e ON e.id = b.id
      CROSS JOIN LATERAL unnest(COALESCE(b.previous_guard_codes, '{}')) AS c(code)
     WHERE c.code IS NOT NULL
       AND c.code <> COALESCE(e.guard_code, '')
       AND NOT (c.code = ANY(COALESCE(e.previous_guard_codes, '{}')))
       AND NOT EXISTS (
         SELECT 1 FROM public.employee_employment_episodes ep
          WHERE ep.employee_id = b.id AND ep.guard_code = c.code AND ep.exit_reason IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM _orphan_prior_codes o WHERE o.employee_id = b.id AND o.code = c.code);
    GET DIAGNOSTICS v_restored = ROW_COUNT;
  END IF;
  RAISE NOTICE 'recovered % code(s) from the 2026-07-20 snapshot', v_restored;
END $restore$;

DO $mig$
DECLARE
  v_before_codes int;
  v_after_codes  int;
  v_orphans      int;
  v_inserted     int;
  v_drifted      int;
  v_legacy_dated int;
  v_lost         int;
BEGIN
  SELECT COALESCE(SUM(COALESCE(array_length(previous_guard_codes, 1), 0)), 0)
    INTO v_before_codes FROM public.employees;
  SELECT count(*) INTO v_orphans FROM _orphan_prior_codes;

  -- Materialise. Same shape as the 862 markers that already exist.
  INSERT INTO public.employee_employment_episodes
    (employee_id, guard_code, start_date, end_date, exit_reason, source, notes)
  SELECT o.employee_id, o.code, NULL, NULL, 'unknown_legacy', 'legacy_array',
         'prior-code marker materialised by 20260728010600 — the code sat in '
         || 'employees.previous_guard_codes with no backing episode, so the sync '
         || 'trigger would have recomputed it away on the next episode write'
    FROM _orphan_prior_codes o
   WHERE NOT EXISTS (
     SELECT 1 FROM public.employee_employment_episodes ep
      WHERE ep.employee_id = o.employee_id AND ep.guard_code = o.code
        AND ep.exit_reason IS NOT NULL);
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  -- Post-assert 1: every orphan code is now present in the employee's array.
  SELECT count(*) INTO v_lost
    FROM _orphan_prior_codes o
    JOIN public.employees e ON e.id = o.employee_id
   WHERE NOT (o.code = ANY(COALESCE(e.previous_guard_codes, '{}')));
  IF v_lost <> 0 THEN
    RAISE EXCEPTION 'DATA SAFETY: % prior code(s) still missing after materialisation', v_lost;
  END IF;

  -- Post-assert 2: stored now equals derived for EVERY employee — the landmine
  -- is defused, not just this batch. Compared as sorted sets: the trigger writes
  -- guard_code DESC, but an array written by another path may be in any order
  -- and that is not drift.
  SELECT count(*) INTO v_drifted
    FROM public.employees e
   WHERE (SELECT array_agg(c ORDER BY c) FROM unnest(COALESCE(e.previous_guard_codes, '{}')) AS c)
         IS DISTINCT FROM
         (SELECT array_agg(c ORDER BY c) FROM (
            SELECT DISTINCT ep.guard_code AS c
            FROM public.employee_employment_episodes ep
            WHERE ep.employee_id = e.id
              AND ep.guard_code IS NOT NULL
              AND ep.guard_code <> COALESCE(e.guard_code, '')
              AND ep.exit_reason IS NOT NULL) d);
  IF v_drifted <> 0 THEN
    RAISE EXCEPTION 'DATA SAFETY: % employee(s) still drifted (stored <> derived)', v_drifted;
  END IF;

  -- Post-assert 3: every marker — new and old — is still dateless (spec §1.3).
  SELECT count(*) INTO v_legacy_dated
    FROM public.employee_employment_episodes
   WHERE source = 'legacy_array' AND (start_date IS NOT NULL OR end_date IS NOT NULL);
  IF v_legacy_dated <> 0 THEN
    RAISE EXCEPTION 'DATA SAFETY: % legacy_array marker(s) carry a date', v_legacy_dated;
  END IF;

  SELECT COALESCE(SUM(COALESCE(array_length(previous_guard_codes, 1), 0)), 0)
    INTO v_after_codes FROM public.employees;
  IF v_after_codes < v_before_codes THEN
    RAISE EXCEPTION 'DATA SAFETY: previous_guard_codes shrank % -> %', v_before_codes, v_after_codes;
  END IF;

  RAISE NOTICE 'prior-code markers: % orphan pair(s) -> % inserted; codes % -> %, drift now 0',
    v_orphans, v_inserted, v_before_codes, v_after_codes;
END $mig$;

DROP TABLE IF EXISTS _orphan_prior_codes;
