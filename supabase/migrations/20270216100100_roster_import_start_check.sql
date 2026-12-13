-- Roster import: an APPLY run may not start while the previous run is unfinished or not ok, unless the operator names that run.
--
-- WHY. A weekly import run can die after a chunk has committed (the machine sleeps, the script is killed) and then stay open with ok = true.
--   A retry inside the 6-hour idle window used to open a fresh run without a word, and the new sheet then overwrote the phone number and civil
--   status a guard had confirmed in the app, because the protection works per run. The database now refuses to open a run on top of one that
--   did not finish cleanly; the operator has to look at that run and accept it by its id.
-- WHAT CHANGES. public.begin_roster_import_run() becomes public.begin_roster_import_run(p_accept_run_id bigint DEFAULT NULL). The body is the
--   20261231300000 section 5b body (advisory lock, 6-hour idle close, INSERT) with one block between the idle close and the INSERT: take the
--   newest earlier run (highest run_id). When it exists and is NOT (finished_at IS NOT NULL AND ok), and p_accept_run_id is not exactly its
--   run_id, the function raises SQLSTATE EWI01 with a plain message that names the run and its state (still open / went quiet for more than
--   6 hours / finished not ok) and a HINT. The refusal rolls the whole call back, so the idle close above it is not kept either: an accepted
--   retry closes the idle run again before it opens its own. An accept id that names any other run is refused the same way.
--   The zero-argument overload is dropped (a second overload would let an old caller skip the check); callers that pass nothing still work
--   through the default. Grants are restated: DROP removes the old function's, CREATE starts closed.
-- ROLLBACK (owner script, one transaction): DO-wrapped DROP FUNCTION public.begin_roster_import_run(bigint); then re-create the
--   public.begin_roster_import_run() body of 20261231300000_reseed_protect_confirmed_details.sql section 5b, with its REVOKE / GRANT.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.begin_roster_import_run(p_accept_run_id bigint DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_run_id  bigint;
  v_prev    record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('roster_import_apply'));
  -- A run the tooling never finished (crash, killed script) would otherwise stay open forever and swallow later
  -- movements into its window. Close any open run IDLE for 6 hours (no start, no touch_roster_import_run() newer than that)
  -- at the last evidence it was alive, AS NOT OK (R2-F3): a run that was killed outright never reached
  -- finish_roster_import_run(run_id, false), and it never completed, so it must not become a window boundary. Like any not-ok run
  -- (R1-B1) its work is adopted by the next successful run. closed_stale marks the outcome as a GUESS that an explicit
  -- finish_roster_import_run() replaces (#1616). A run that is old but still touching is alive and is left open ([F3]).
  UPDATE public.roster_import_runs r
     SET finished_at = greatest(
           r.started_at,
           r.last_activity_at,
           coalesce((SELECT max(m.created_at) FROM public.roster_import_movements m WHERE m.run_id = r.run_id),
                    r.started_at)),
         ok = false,
         closed_stale = true
   WHERE r.finished_at IS NULL
     AND greatest(r.started_at, coalesce(r.last_activity_at, r.started_at)) < v_started - interval '6 hours';

  -- The previous run must have finished ok, or the operator must have accepted it by its id (a run that died after a chunk committed
  -- would otherwise let this sheet overwrite what guards confirmed). Judged under the lock above, after the idle close.
  SELECT r.run_id, r.finished_at, r.ok, r.closed_stale
    INTO v_prev
    FROM public.roster_import_runs r
   ORDER BY r.run_id DESC
   LIMIT 1;
  IF v_prev.run_id IS NOT NULL
     AND NOT (v_prev.finished_at IS NOT NULL AND v_prev.ok)
     AND p_accept_run_id IS DISTINCT FROM v_prev.run_id THEN
    RAISE EXCEPTION 'roster import not started: the previous import run #% %; it must finish ok, or be accepted by its id',
      v_prev.run_id,
      CASE
        WHEN v_prev.finished_at IS NULL OR v_prev.closed_stale THEN 'did not finish: it is still open or went quiet for more than 6 hours'
        ELSE 'finished but not ok'
      END
      USING ERRCODE = 'EWI01',
            HINT = 'Check that run first (what it already changed). If it is safe to carry on, run the import again and accept that run by its id.';
  END IF;

  INSERT INTO public.roster_import_runs (run_day, started_at, source)
  VALUES ((v_started AT TIME ZONE 'Asia/Manila')::date, v_started, 'runner')
  RETURNING run_id INTO v_run_id;

  RETURN v_run_id;
END;
$$;

-- DO-wrapped: a top-level DROP stalls the apply tool (its confirmation never reaches the owner).
DO $drop_old_begin$
BEGIN
  DROP FUNCTION IF EXISTS public.begin_roster_import_run();
END
$drop_old_begin$;

REVOKE EXECUTE ON FUNCTION public.begin_roster_import_run(bigint) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.begin_roster_import_run(bigint) TO service_role;

COMMENT ON FUNCTION public.begin_roster_import_run(bigint) IS
  'Opens a roster import run (service role only, called by the import runner on --apply). Refuses with SQLSTATE EWI01 when the previous run (highest run_id) did not finish ok, unless p_accept_run_id is exactly that run''s id. Closes runs idle for 6 hours as not ok first.';

-- ============================================================================================================
-- postcondition (catalog only; this migration's own function)
-- ============================================================================================================
-- replay-ok: reads only catalog entries this migration just created or dropped; it names no production row and holds on a from-zero replay exactly as on production.
DO $post_roster_import_start_check$
DECLARE
  v_problems text[] := ARRAY[]::text[];
  v_oid      oid;
  v_n        int;
BEGIN
  SELECT count(*)::int INTO v_n FROM pg_proc WHERE proname = 'begin_roster_import_run' AND pronamespace = 'public'::regnamespace;
  IF v_n <> 1 THEN
    v_problems := v_problems || format('begin_roster_import_run has %s overloads, expected exactly 1 (the zero-argument one must be gone)', v_n);
  END IF;

  v_oid := to_regprocedure('public.begin_roster_import_run(bigint)');
  IF v_oid IS NULL THEN
    v_problems := v_problems || 'begin_roster_import_run(bigint) does not exist'::text;
  ELSE
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_oid) THEN
      v_problems := v_problems || 'begin_roster_import_run(bigint) is not SECURITY DEFINER'::text;
    END IF;
    IF NOT coalesce((SELECT p.proconfig @> ARRAY['search_path=public'] FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      v_problems := v_problems || 'begin_roster_import_run(bigint) has no pinned search_path = public'::text;
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') THEN
      v_problems := v_problems || 'anon can EXECUTE begin_roster_import_run(bigint)'::text;
    END IF;
    IF has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
      v_problems := v_problems || 'authenticated can EXECUTE begin_roster_import_run(bigint)'::text;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
      v_problems := v_problems || 'service_role cannot EXECUTE begin_roster_import_run(bigint)'::text;
    END IF;
  END IF;

  IF cardinality(v_problems) > 0 THEN
    RAISE EXCEPTION E'roster import start check: % postcondition(s) not met:\n  - %', cardinality(v_problems), array_to_string(v_problems, E'\n  - ');
  END IF;
END
$post_roster_import_start_check$;
