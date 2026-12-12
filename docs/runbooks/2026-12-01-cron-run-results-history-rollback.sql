-- Rollback for the per-run cron_run_result_history (#2063): migration 20261201120000_cron_run_results_history.sql. A HAND-RUN script for the owner. It is NOT
-- a migration: never applied by the pipeline, `supabase db push` or replay. Run it in the Supabase SQL editor or psql as a role that owns the objects (postgres).
--
-- WHEN TO USE. Only if 20261201120000 must come out. Revert / redeploy the application code FIRST or after, either order is safe: the Cron Health reader of #2063
-- reads cron_run_result_history AND cron_run_results, fail-open per table, so it keeps working while the history table is gone (it then sees only the latest-call
-- row, as before #2063). This script does NOT touch the loan follow-ups of 20261125120000 (the link column, its guard, cron_run_results): their own rollback is
-- docs/runbooks/2026-11-25-loan-followups-rollback.sql, which accepts the body of either migration and also drops the history table, so run THIS one first if both must come out.
--
-- WHAT IT DOES, in ONE transaction (any failed step, including the final postcondition, rolls everything back):
--   0. REFUSES (raises, changes nothing) unless cron_return_due_borrowed is exactly the body of 20261201120000 or the body this script restores (a re-run)
--      (md5 of prosrc). A later migration that redefines it would otherwise be overwritten silently.
--   1. cron_return_due_borrowed back to the 20261125120000 body, verbatim, with its comment, SECURITY DEFINER, search_path and the service_role-only ACL.
--   2. DROP TABLE IF EXISTS public.cron_run_result_history (its rows are lost: the history is a convenience, the latest-call row stays in cron_run_results).
--   3. Re-checks all of it (md5 of the restored body and comment, the history table gone, cron_run_results untouched: its key, RLS, no policy, grants) and raises if any is off.
-- cron_run_results is NOT changed (no ALTER, no row touched).
--
-- WHY NO IN-FLIGHT CHECK. A call of the nightly job that started on the new body before this script commits keeps that body. Its preserve sub-block (LOCK TABLE
-- cron_run_results IN SHARE ROW EXCLUSIVE MODE, then the copy of the current cron_run_results row into the history, which runs BEFORE the cron_run_results upsert) takes the
-- table lock on cron_run_results, which this script never locks, then hits the dropped history table and may wait there on the DROP's lock (the LOCK itself waits only for
-- other calls of the job, or a brief VACUUM/ANALYZE of the table, never for this script); it, and the history sub-block after the upsert, are each a separate BEGIN ... EXCEPTION WHEN OTHERS: each fails with a
-- constant WARNING and swallows it, never raising. The cron_run_results upsert between them needs nothing this script changes, so it lands and the returns of that run are
-- kept. (DROP TABLE waits for such a call's open insert into the history to commit, up to lock_timeout.) A previous-body call (M1) that starts after this script commits has no
-- preserve step at all. Still true after this script: two M1-body calls both in flight at the commit that overwrite each other's cron_run_results row lose the first one;
-- apply it away from the 16:05Z nightly run (and its watchdog).
-- Safe to run twice: the second run changes nothing.
--
-- AFTER. Check: select md5(prosrc) from pg_proc where oid = 'public.cron_return_due_borrowed()'::regprocedure;   -- 48054993c23ea66314d87f1ef767a26d
--        select to_regclass('public.cron_run_result_history');                                                   -- NULL
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '5min';

-- ============================================================================================================
-- 0. Refuse to overwrite a function that is neither the 20261201120000 state nor the restored one
-- ============================================================================================================
DO $guard_rollback_history$
DECLARE
  v_md5 text := (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = to_regprocedure('public.cron_return_due_borrowed()'));
BEGIN
  IF v_md5 IS NULL OR v_md5 NOT IN ('26bc2e2e802e4e48ed42e7fda75f4e6e', '48054993c23ea66314d87f1ef767a26d') THEN
    RAISE EXCEPTION 'cron_run_result_history rollback refused, nothing was changed: cron_return_due_borrowed (md5 %) is neither the body of migration 20261201120000 nor the body this script restores. A later migration changed it: take it into account first.',
      coalesce(v_md5, 'NULL') USING ERRCODE = '55000';
  END IF;
END
$guard_rollback_history$;

-- ============================================================================================================
-- 1. cron_return_due_borrowed back to 20261125120000, verbatim
-- ============================================================================================================
-- admin-tier-ok: cron_return_due_borrowed — the literal 'admin' in the body is the notification_registry SOURCE value (r.source = 'admin'), not a caller role; the function is a service_role-only nightly job that checks no caller role (unchanged from 20261122120000).
CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_today     date := (now() at time zone 'Asia/Manila')::date;
  v_count     int := 0;
  v_skipped   int := 0;
  v_errors    int := 0;
  v_first_state text;
  v_notice_on boolean;
  g           record;
  l           record;
  v_cur_status text;
  v_cur_det    uuid;
  v_open       int;
  v_ids        uuid[];
  v_due_ids    uuid[];
  v_pstatus    text;
  v_prior      uuid;
  v_to         uuid;
  v_conf       jsonb;
  v_reason     text;
  v_blk        int;
  v_rows       int;
  v_enabled    boolean;
  v_code       text;
  v_hwm        bigint;
  v_n          int;
  v_link       bigint;
  v_flip       boolean;
BEGIN
  FOR g IN
    SELECT DISTINCT guard_id
      FROM public.guard_movement_reports
     WHERE movement_type = 'on_duty_borrowed'
       AND review_status = 'borrowed'
       AND returned_at IS NULL
       AND expected_return IS NOT NULL
       AND expected_return < v_today
     ORDER BY guard_id
  LOOP
    v_blk := 0;
    v_link := NULL;   -- per guard: guard 1's link never reaches guard 2 (#1908)
    BEGIN
      -- the guard first; a row held by another transaction (or gone) skips this guard as a whole
      SELECT e.status, e.detachment_id INTO v_cur_status, v_cur_det FROM public.employees e WHERE e.id = g.guard_id FOR NO KEY UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      -- every open loan of the guard, counted under the guard lock, then locked in id order; a busy loan skips the guard
      SELECT count(*)::int INTO v_open
        FROM public.guard_movement_reports x
       WHERE x.guard_id = g.guard_id AND x.movement_type = 'on_duty_borrowed' AND x.review_status = 'borrowed' AND x.returned_at IS NULL;
      v_ids := ARRAY[]::uuid[];
      v_due_ids := ARRAY[]::uuid[];
      FOR l IN
        SELECT m.id, m.expected_return, m.prior_status, m.prior_detachment_id, m.borrowed_to_detachment_id
          FROM public.guard_movement_reports m
         WHERE m.guard_id = g.guard_id AND m.movement_type = 'on_duty_borrowed' AND m.review_status = 'borrowed' AND m.returned_at IS NULL
         ORDER BY m.id
           FOR NO KEY UPDATE SKIP LOCKED
      LOOP
        v_ids := v_ids || l.id;
        IF l.expected_return IS NOT NULL AND l.expected_return < v_today THEN
          v_due_ids := v_due_ids || l.id;
        END IF;
        v_pstatus := l.prior_status;
        v_prior := l.prior_detachment_id;
        v_to := l.borrowed_to_detachment_id;
      END LOOP;
      IF cardinality(v_ids) < v_open THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
      IF cardinality(v_due_ids) = 0 THEN
        CONTINUE;   -- nothing is due any more (returned or changed since the scan)
      END IF;

      -- the one return rule: restorable only for the sole open loan, with a provable home and the guard in the loan's state
      IF cardinality(v_ids) = 1
         AND v_pstatus IS NOT NULL AND v_pstatus <> 'borrowed'
         AND v_cur_status = 'borrowed'
         AND v_cur_det IS NOT DISTINCT FROM COALESCE(v_to, v_prior) THEN
        v_conf := public.gm_closed_store_conflict(v_cur_status, v_cur_det, 'on_duty', v_prior);
        IF v_conf IS NULL THEN
          -- #1908: the exact link to the status-history row THIS update writes. The guard row is locked above (FOR NO KEY UPDATE), so no other
          -- transaction can add an audit row of this guard: the high-water mark read now bounds exactly the row the UPDATE below writes.
          SELECT coalesce(max(a.id), 0) INTO v_hwm FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id;
          UPDATE public.employees e SET status = 'on_duty', detachment_id = v_prior WHERE e.id = g.guard_id;
          GET DIAGNOSTICS v_rows = ROW_COUNT;
          IF v_rows = 0 THEN
            RAISE EXCEPTION 'cron_return_due_borrowed: the guard record was not updated' USING ERRCODE = 'P0002';
          END IF;
          SELECT count(*)::int, min(a.id), bool_and(a.old_status IS NOT DISTINCT FROM 'borrowed' AND a.new_status IS NOT DISTINCT FROM 'on_duty')
            INTO v_n, v_link, v_flip
            FROM public.employees_status_audit a WHERE a.employee_id = g.guard_id AND a.id > v_hwm;
          IF v_n IS DISTINCT FROM 1 OR v_flip IS NOT TRUE THEN
            -- counted as this guard's error by the block below: its restore and stamp roll back, the loan stays due for tomorrow
            RAISE EXCEPTION 'cron_return_due_borrowed: the status history row of the return was not found' USING ERRCODE = '55000';
          END IF;
          v_reason := NULL;            -- restored: no notice
        ELSE
          v_reason := 'not_moved';     -- the home store has closed: loan closed, guard left where they are
        END IF;
      ELSIF cardinality(v_ids) >= 2 THEN
        v_reason := 'several_loans';
      ELSE
        v_reason := 'not_moved';
      END IF;

      UPDATE public.guard_movement_reports m SET returned_at = now(), return_status_audit_id = v_link WHERE m.id = ANY (v_due_ids) AND m.returned_at IS NULL;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> cardinality(v_due_ids) THEN
        RAISE EXCEPTION 'cron_return_due_borrowed: a loan was not updated' USING ERRCODE = 'P0002';
      END IF;
      v_blk := v_rows;

      IF v_reason IS NOT NULL THEN
        SELECT r.enabled INTO v_enabled FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_check';
        IF v_enabled IS TRUE THEN
          SELECT e.guard_code INTO v_code FROM public.employees e WHERE e.id = g.guard_id;
          INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
          VALUES ('deployment.loan_return_check', 'medium',
                  CASE v_reason WHEN 'several_loans' THEN 'Borrowed guard has several loans: check placement'
                                ELSE 'Borrowed guard was not moved back: check placement' END,
                  CASE v_reason WHEN 'several_loans' THEN 'A guard with more than one open loan had a due loan closed overnight. The guard was not moved. Open Borrowed Guards (Returned) and check where the guard is posted.'
                                ELSE 'A due loan was closed overnight but the guard was left where they are. Open Borrowed Guards (Returned) and check where the guard is posted.' END,
                  'employees', g.guard_id, 'unread',
                  jsonb_build_object('guard_id', g.guard_id, 'guard_code', v_code, 'reason', v_reason, 'loans_closed', v_blk));
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- this guard only: its stamp, restore, audit row and notice are rolled back together; the loans stay due for tomorrow
      v_blk := 0;
      RAISE WARNING 'cron_return_due_borrowed: a guard was skipped after an error (guard id %)', g.guard_id;
      -- count it, and keep the SQLSTATE of the FIRST failure only (a 5-character code, never the message: h14)
      IF v_errors = 0 THEN v_first_state := SQLSTATE; END IF;
      v_errors := v_errors + 1;
    END;
    v_count := v_count + v_blk;
  END LOOP;

  IF v_skipped > 0 THEN
    RAISE LOG 'cron_return_due_borrowed: % guard(s) skipped because a row was locked', v_skipped;
  END IF;

  -- The run's own result (#1998), written ALWAYS (errors or not) where Cron Health reads it, in its own sub-block that never raises: the notice
  -- below goes through admin_notifications, so a cause that breaks BOTH the returns and the notices must still leave a trace that does not.
  -- run_started_at = now() is the start of this pg_cron transaction (the run's own window), run_finished_at the clock now.
  BEGIN
    INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now())
    ON CONFLICT (job_name) DO UPDATE
      SET run_started_at = EXCLUDED.run_started_at, run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the run result could not be written';
  END;

  -- Visibility of a systematic failure (#1923): per-guard isolation (O25) keeps the successful returns, so a cause that hits every guard
  -- of one kind would otherwise leave the job green with a lower count. Logged once, constant text, then ONE admin notice. The notice has
  -- its own sub-block: if it cannot be written that is a WARNING only. Never raise an error here: it would roll back the returns above.
  IF v_errors > 0 THEN
    RAISE WARNING 'cron_return_due_borrowed: % guard(s) failed and were left for tomorrow (first SQLSTATE %)', v_errors, v_first_state;
    BEGIN
      SELECT r.enabled INTO v_notice_on FROM public.notification_registry r WHERE r.source = 'admin' AND r.key = 'deployment.loan_return_errors';
      IF v_notice_on IS TRUE THEN
        INSERT INTO public.admin_notifications (type, priority, title, body, resource_type, resource_id, status, payload)
        VALUES ('deployment.loan_return_errors', 'high',
                'The nightly borrowed-guard return had errors',
                'The nightly job that sends borrowed guards back could not process some guards and left their loans open for tomorrow. If this repeats, ask engineering to check the database log for the job borrowed-auto-return.',
                'cron', NULL, 'unread',
                jsonb_build_object('errors', v_errors, 'returned', v_count, 'skipped', v_skipped, 'first_sqlstate', v_first_state));
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: the error notice could not be written';
    END;
  END IF;

  RETURN v_count;
END;
$function$;

COMMENT ON FUNCTION public.cron_return_due_borrowed() IS
  'Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard''s ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan''s state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped. A guard whose block fails is skipped (WARNING); the failures are counted, logged once, and one admin_notifications row (deployment.loan_return_errors) is written in its own sub-block (#1923). #1908 (20261125120000): the restored branch also stores the id of the status-history row it wrote (return_status_audit_id; none or several = 55000, that guard rolls back as an error); stamp-only branches leave it NULL. #1998: every run, errors or not, upserts its result (returned, skipped, errors, first SQLSTATE, start and finish) into cron_run_results in a sub-block that never raises.';

REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;

-- ============================================================================================================
-- 2. the history table goes (no CASCADE: nothing depends on it)
-- ============================================================================================================
DROP TABLE IF EXISTS public.cron_run_result_history;

-- ============================================================================================================
-- 3. Postconditions: the effect, not the ledger
-- ============================================================================================================
DO $verify_rollback_history$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_cron   constant regprocedure := 'public.cron_return_due_borrowed()'::regprocedure;
BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_cron) <> '48054993c23ea66314d87f1ef767a26d' THEN problems := problems || 'cron prosrc md5 is not the 20261125120000 one'::text; END IF;
  IF md5(coalesce(obj_description(v_cron, 'pg_proc'), '')) <> '2d264cfe6232eb6c1b14f70bc4523ec2' THEN problems := problems || 'cron comment is not the 20261125120000 one'::text; END IF;
  IF to_regclass('public.cron_run_result_history') IS NOT NULL THEN problems := problems || 'cron_run_result_history still exists'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c, pg_attribute a
                  WHERE c.conrelid = 'public.cron_run_results'::regclass AND c.conname = 'cron_run_results_pkey' AND c.contype = 'p'
                    AND a.attrelid = c.conrelid AND a.attname = 'job_name' AND c.conkey = ARRAY[a.attnum]::int2[]) THEN
    problems := problems || 'cron_run_results_pkey is not on (job_name)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_cron AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'cron_return_due_borrowed lost a SET clause or SECURITY DEFINER'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_cron, 'EXECUTE')
     OR has_function_privilege('anon', v_cron, 'EXECUTE') OR has_function_privilege('authenticated', v_cron, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_cron AND x.grantee = 0) THEN
    problems := problems || 'cron_return_due_borrowed is not EXECUTE-able by service_role only'::text;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'cron_return_due_borrowed' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'cron_return_due_borrowed has more than one overload'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.cron_run_results'::regclass AND c.relrowsecurity)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.cron_run_results'::regclass) THEN
    problems := problems || 'cron_run_results does not have RLS on with no policy'::text;
  END IF;
  IF has_table_privilege('anon', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.cron_run_results', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR NOT (has_table_privilege('service_role', 'public.cron_run_results', 'SELECT') AND has_table_privilege('service_role', 'public.cron_run_results', 'INSERT')
             AND has_table_privilege('service_role', 'public.cron_run_results', 'UPDATE') AND has_table_privilege('service_role', 'public.cron_run_results', 'DELETE'))
     OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x WHERE c.oid = 'public.cron_run_results'::regclass AND x.grantee = 0) THEN
    problems := problems || 'cron_run_results is reachable by a session role or not by service_role'::text;
  END IF;
  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'cron_run_result_history rollback postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_rollback_history$;

COMMIT;
