-- 20260728010300_reseed_terminal_no_end_date_counter.sql
--
-- Fix 6b of docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md.
--
-- The biweekly roster-reseed RPC reports a post-run diagnostic
-- `terminal_no_end_date`, counting episodes with `exit_reason IS NOT NULL AND
-- end_date IS NULL`. On prod that reads 854 — and 853 of them are the
-- deliberately-dateless `legacy_array` prior-guard-code markers, which are
-- SUPPOSED to look exactly like that (spec 1.3). The counter therefore reports a
-- permanent, unfixable 854 and drowns the ~1 row that is genuinely wrong. It is
-- what made this whole investigation start from a false premise ("854 undated
-- exits inflate tenure" — they inflate nothing; the view filters them out).
--
-- FIX: exclude `legacy_array` so the number means "closed episodes actually
-- missing an exit date". Post-fix it reads 0 and only moves on a regression.
--
-- The already-applied migration that introduced the counter
-- (20260727190000_reseed_exit_dates.sql:566) is NOT edited — it is history and
-- is never re-run. Only the live function is patched.
--
-- HOW THIS IS APPLIED — read before editing.
--
-- Patched by TEXT SUBSTITUTION against the LIVE `pg_get_functiondef`, not
-- re-declared from scratch: re-declaring a shared function from scratch has
-- silently dropped behaviour in this repo twice (20260727110000 lost three
-- things from `_episode_lifecycle_*`). Same technique and guard style as
-- 20260728000100. The search string is asserted present before the rewrite and
-- the replacement asserted present after, so a future reformat of the RPC fails
-- loudly instead of no-opping.

DO $mig$
DECLARE
  v_def text;

  c_old CONSTANT text := $q1$      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL)$q1$;

  -- `legacy_array` rows carry exit_reason='unknown_legacy' with NULL dates BY
  -- DESIGN — they are prior-guard-code markers, not stints. Counting them as
  -- "missing an exit date" is the bug.
  c_new CONSTANT text := $q2$      'terminal_no_end_date', (
        SELECT COUNT(*) FROM public.employee_employment_episodes
        WHERE exit_reason IS NOT NULL AND end_date IS NULL
          AND source <> 'legacy_array')$q2$;
BEGIN
  v_def := pg_get_functiondef('public._reseed_employees_run(jsonb, boolean)'::regprocedure);

  IF position(c_old IN v_def) = 0 THEN
    RAISE EXCEPTION 'terminal_no_end_date counter not found — has the post-run report block been reformatted?';
  END IF;

  v_def := replace(v_def, c_old, c_new);
  EXECUTE v_def;
END $mig$;

-- `pg_get_functiondef` emits CREATE OR REPLACE without grants, and REPLACE
-- preserves them — but restate them so a fresh replay lands in the same state.
REVOKE ALL ON FUNCTION public._reseed_employees_run(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._reseed_employees_run(jsonb, boolean) TO service_role;

-- Prove the patch landed rather than trusting replace() returned something.
DO $verify$
DECLARE
  v_def text := pg_get_functiondef('public._reseed_employees_run(jsonb, boolean)'::regprocedure);
BEGIN
  IF position($q3$          AND source <> 'legacy_array')$q3$ IN v_def) = 0 THEN
    RAISE EXCEPTION 'legacy_array exclusion missing from terminal_no_end_date after patch';
  END IF;
END $verify$;
