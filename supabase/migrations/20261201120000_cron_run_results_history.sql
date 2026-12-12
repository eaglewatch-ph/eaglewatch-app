-- cron_run_result_history: one row PER RUN of a self-reporting cron job, so a manual call of the nightly job no longer hides the scheduled run's failure (#2063).
-- Follows 20261125120000 (M1: cron_run_results, the run-result sub-block of cron_return_due_borrowed). Plan: docs/superpowers/plans/2026-11-15-cron-run-results-history.md.
--
-- WHY. cron_run_results holds ONE row per job (PK job_name), upserted by every call of public.cron_return_due_borrowed(). Cron Health counts the row only when its
-- run_started_at lies inside the newest SUCCEEDED pg_cron run's window. A manual SQL call after a failing nightly run overwrote the row with a run_started_at outside
-- every pg_cron window, so the partial failure vanished from Cron Health and the watchdog cleared the episode although the guards were still unprocessed.
--
-- WHAT THIS FILE DOES (one transaction, SET LOCAL lock_timeout = '2s'). A COMPATIBLE transition: cron_run_results is NOT changed (no ALTER, PK stays (job_name),
-- comment and ACL untouched).
--   0.  Predecessor guard FIRST: raises (nothing changed) unless md5(prosrc) of cron_return_due_borrowed() is M1's body (48054993c23ea66314d87f1ef767a26d) or the body this file writes
--       (26bc2e2e802e4e48ed42e7fda75f4e6e, a re-run).
--   1.  CREATE TABLE public.cron_run_result_history (PK job_name + run_started_at; RLS on, no policy, service_role DML only): one row per run, this job's rows older than
--       35 days are deleted by the job itself. SEEDED at once with every existing cron_run_results row (ON CONFLICT DO NOTHING), so a failing run written under the
--       M1 body before this apply is already in the history.
--   2.  cron_return_due_borrowed REPLACED (DEFINER; search_path = public, pg_temp and the service_role-only ACL carried): the M1 body byte for byte, INCLUDING its
--       cron_run_results upsert sub-block, plus two SEPARATE sub-blocks. BEFORE the cron_run_results upsert, one copies the CURRENT cron_run_results row of the job into
--       the history (ON CONFLICT DO NOTHING), so a result written by a call still running the M1 body is kept before this call overwrites it. AFTER it, one upserts
--       the run into the history (ON CONFLICT (job_name, run_started_at)) and, nested in its own sub-block, trims this job's rows older than 35 days. Each sub-block
--       swallows its own failure (constant WARNING text), so one never loses another.
--   3.  Catalog postconditions: the effect, not the ledger (every cron_run_results row has its history row).
-- The reader (lib/cron-health/read.ts + run-result.ts) reads the history rows WITH ERRORS in the window range plus the single cron_run_results row (the latest call,
-- which also covers a run that started before this migration) and reports the newest in-window row with errors.
--
-- THE TRANSITION. A call of cron_return_due_borrowed() resolves its body at call entry. A call that started on the OLD body (M1) and finishes after this file commits
-- writes only cron_run_results, whose key is unchanged, so its result still lands (and the reader also reads that row). A call that starts after the commit writes both.
-- The history starts empty, and the M1 body keeps only the LATEST call in cron_run_results, so two things keep a failing run that only lives there from being erased:
--   (a) the seed in step 1 copies every existing cron_run_results row (written before this apply) into the history;
--   (b) the new body copies the current cron_run_results row into the history BEFORE it overwrites it, after taking LOCK TABLE cron_run_results IN SHARE ROW EXCLUSIVE
--       MODE: a failing nightly written by an M1-body call that was in flight during the apply, or a manual M1-body call, is kept by the next new-body call, whatever
--       that call is. Under READ COMMITTED a plain read would not see an M1-body result that is upserted but not yet committed (a row lock would lock nothing when the
--       table holds no committed row yet), and the legacy upsert would then wait for that commit and overwrite it unseen. The table lock conflicts with the writer's ROW
--       EXCLUSIVE, so the preserve step WAITS for every in-flight writer (insert or update), reads the committed row and holds the lock through the overwrite. The only
--       writers of the table are calls of this function, so what waits is another nightly or manual call (or a brief VACUUM/ANALYZE of the table), briefly (the table
--       has one row per job); a new-body call in flight when the history rollback runbook drops the history table may wait on that DROP at the history INSERT that
--       follows the LOCK (the runbook never locks cron_run_results), then swallow the error.
-- What is left is a call still running the M1 body at the commit that finishes after it: its result lands in cron_run_results and is kept by the next new-body call, unless
-- ANOTHER M1-body call (the old body cannot be changed) is also in flight and commits over it before any new-body call has read it. Applying away from the 16:05Z nightly run
-- (and its watchdog) is therefore still advised, though no longer essential.
-- (An earlier design changed the primary key of cron_run_results itself; an in-flight old-body call then failed its ON CONFLICT (job_name) and lost its result.
-- That is why the history is a separate table.)
-- Safe with the old reader before the app deploys: it reads only cron_run_results, as before. Deploy the app the same day as the apply.
--
-- APPLY (owner go for THIS migration, in chat): dry run first inside begin; ... rollback; then ONE apply_migration. Effect checks (never the ledger): md5(prosrc) of
-- cron_return_due_borrowed (26bc2e2e802e4e48ed42e7fda75f4e6e), proconfig, has_function_privilege, the ACL and RLS of cron_run_result_history, cron_run_results_pkey still on (job_name).
--
-- ROLLBACK: docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql (hand-run; M1's body and comment back, then DROP TABLE cron_run_result_history; cron_run_results untouched).
--
-- replay-ok: the guard reads only the pg_catalog entry of cron_return_due_borrowed (created by M1). The file also runs a data seed (INSERT ... SELECT from cron_run_results, step 1)
-- and its closing DO block compares the cron_run_results rows with the history rows; a from-zero replay passes because cron_run_results is EMPTY there (the seed copies nothing
-- and the comparison finds no row without a match).

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 0. predecessor guard: refuse (change nothing) on a function that is not what this file was written against
-- ---------------------------------------------------------------------------------------------------------------------------------
DO $guard_run_results_history$
DECLARE
  v_md5 text := (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = to_regprocedure('public.cron_return_due_borrowed()'));
BEGIN
  IF v_md5 IS NULL OR v_md5 NOT IN ('48054993c23ea66314d87f1ef767a26d', '26bc2e2e802e4e48ed42e7fda75f4e6e') THEN
    RAISE EXCEPTION 'cron_run_result_history migration refused, nothing was changed: cron_return_due_borrowed (md5 %) is neither the body of migration 20261125120000 nor the body this file writes. A later migration changed it: take it into account first.',
      coalesce(v_md5, 'NULL') USING ERRCODE = '55000';
  END IF;
END
$guard_run_results_history$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. cron_run_result_history: one row per run
-- ---------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cron_run_result_history (
  job_name        text NOT NULL,
  run_started_at  timestamptz NOT NULL,
  run_finished_at timestamptz NOT NULL,
  returned        int,
  skipped         int,
  errors          int NOT NULL,
  first_sqlstate  text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_name, run_started_at)
);

COMMENT ON TABLE public.cron_run_result_history IS
  'One row PER RUN of a cron job that reports its own outcome (job_name = the pg_cron job): returned / skipped / errors and the SQLSTATE of the first error (a 5-character code, never a message). run_started_at is the start of the run''s transaction. Written by the job itself (SECURITY DEFINER), which deletes this job''s rows older than 35 days; read by Cron Health through the service-role client, which takes the newest in-window row with errors. A manual call keeps its own row and never replaces the scheduled run''s (#2063). cron_run_results stays the latest-call row, for compatibility.';

ALTER TABLE public.cron_run_result_history ENABLE ROW LEVEL SECURITY;
-- table-grant-ok: cron_run_result_history — written by the nightly job (SECURITY DEFINER) and read by Cron Health through the service-role client only; RLS on with no policy, so no session role is admitted (h27, h29, h32).
REVOKE ALL ON TABLE public.cron_run_result_history FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cron_run_result_history TO service_role;

-- Seed: every result the M1 body already left in cron_run_results (one latest-call row per job) is a run of its own. Without this a failing nightly row that lives only
-- there would be overwritten by the next call of the new body and Cron Health would clear the alert (the #2063 bug on the day of the apply). A re-run adds nothing.
INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
SELECT r.job_name, r.run_started_at, r.run_finished_at, r.returned, r.skipped, r.errors, r.first_sqlstate, r.updated_at
  FROM public.cron_run_results r
ON CONFLICT (job_name, run_started_at) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. cron_return_due_borrowed: REPLACED (SECURITY DEFINER, search_path = public, pg_temp and ACL carried; M1 body plus the history sub-block)
-- ---------------------------------------------------------------------------------------------------------------------------------
-- admin-tier-ok: cron_return_due_borrowed — the literal 'admin' in the body is the notification_registry SOURCE value (r.source = 'admin'), not a caller role; the function is a service_role-only nightly job that checks no caller role (unchanged from 20261125120000).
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

  -- #2063: BEFORE the upsert below overwrites it, keep the CURRENT cron_run_results row of this job in cron_run_result_history (ON CONFLICT DO NOTHING). A
  -- failing result written by a call that ran the previous body (which writes no history) would otherwise be erased by this call. Its own sub-block, never raises.
  -- LOCK TABLE first: under READ COMMITTED a plain read (and a row lock) cannot see the row of a previous-body call that has upserted but not committed, and when no
  -- committed row exists a row lock locks nothing at all; the upsert below would then wait for that commit and overwrite the row unseen. SHARE ROW EXCLUSIVE conflicts
  -- with the ROW EXCLUSIVE of any INSERT or UPDATE of cron_run_results, so this statement WAITS for every in-flight writer's commit (and a second new-body call waits
  -- for this one); the read after it takes a fresh snapshot, sees the COMMITTED row, and the lock (held to commit; a lock taken in a sub-block survives its
  -- successful end) keeps every writer out until the upsert below is done. Only cron_return_due_borrowed writes the table, and it takes this lock after its guard and
  -- loan rows (SKIP LOCKED, never waited on): nothing it holds is waited on by a writer of cron_run_results, so there is no lock cycle.
  BEGIN
    LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;
    INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    SELECT r.job_name, r.run_started_at, r.run_finished_at, r.returned, r.skipped, r.errors, r.first_sqlstate, r.updated_at
      FROM public.cron_run_results r WHERE r.job_name = 'borrowed-auto-return'
    ON CONFLICT (job_name, run_started_at) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the previous run result could not be kept in the history';
  END;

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

  -- #2063: the same run, kept PER RUN in cron_run_result_history (cron_run_results above is the latest-call row, written first and unchanged, so a
  -- call that started on the previous body still leaves it). A manual call has its own run_started_at and never replaces the scheduled run's row.
  -- Its own sub-block: a failure here never loses the cron_run_results row above, and the other way round. Constant WARNING text only.
  BEGIN
    INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('borrowed-auto-return', now(), clock_timestamp(), v_count, v_skipped, v_errors, v_first_state, now())
    ON CONFLICT (job_name, run_started_at) DO UPDATE
      SET run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
          skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
    -- retention: this job's rows older than 35 days, in a nested sub-block so a failed trim never loses the row just written
    BEGIN
      DELETE FROM public.cron_run_result_history WHERE job_name = 'borrowed-auto-return' AND run_started_at < now() - interval '35 days';
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'cron_return_due_borrowed: old run history could not be trimmed';
    END;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'cron_return_due_borrowed: the run history could not be written';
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
  'Nightly auto-return (PR 4b C): per guard, ORDER BY guard_id, in its own exception block; employee then open loans FOR NO KEY UPDATE SKIP LOCKED (a busy guard is skipped). The guard''s ONLY open loan, restorable (prior_status not NULL / borrowed, guard in the loan''s state) and not onto a closed store -> guard back on duty at the prior store, no notice. Otherwise the DUE loans are stamped only, the guard untouched, and one admin_notifications row (deployment.loan_return_check: several_loans / not_moved) per guard. Returns the number of loans stamped. A guard whose block fails is skipped (WARNING); the failures are counted, logged once, and one admin_notifications row (deployment.loan_return_errors) is written in its own sub-block (#1923). #1908 (20261125120000): the restored branch also stores the id of the status-history row it wrote (return_status_audit_id; none or several = 55000, that guard rolls back as an error); stamp-only branches leave it NULL. #1998: every run, errors or not, upserts its result (returned, skipped, errors, first SQLSTATE, start and finish) into cron_run_results in a sub-block that never raises. #2063 (20261201120000): every run also upserts its row into cron_run_result_history (one row per run, this job''s rows older than 35 days trimmed) in a separate sub-block that never raises; cron_run_results stays the latest-call row. A manual call never replaces the scheduled run''s history row.';

-- Callers reach this only via pg_cron (definer context): EXECUTE service_role only (re-asserted, h28).
REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;

-- ============================================================================================================
-- 3. postconditions: the effect, not the ledger
-- ============================================================================================================
DO $verify_run_results_history$
DECLARE
  problems text[] := ARRAY[]::text[];
  v_cron   constant regprocedure := 'public.cron_return_due_borrowed()'::regprocedure;
BEGIN
  -- the new table: PK (job_name, run_started_at), RLS on with no policy, service_role DML only
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c, pg_attribute a1, pg_attribute a2
                  WHERE c.conrelid = 'public.cron_run_result_history'::regclass AND c.contype = 'p'
                    AND a1.attrelid = c.conrelid AND a1.attname = 'job_name' AND a2.attrelid = c.conrelid AND a2.attname = 'run_started_at'
                    AND c.conkey = ARRAY[a1.attnum, a2.attnum]::int2[]) THEN
    problems := problems || 'cron_run_result_history primary key is not (job_name, run_started_at)'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.cron_run_result_history'::regclass AND c.relrowsecurity)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.cron_run_result_history'::regclass) THEN
    problems := problems || 'cron_run_result_history does not have RLS on with no policy'::text;
  END IF;
  IF has_table_privilege('anon', 'public.cron_run_result_history', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.cron_run_result_history', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR NOT (has_table_privilege('service_role', 'public.cron_run_result_history', 'SELECT')
             AND has_table_privilege('service_role', 'public.cron_run_result_history', 'INSERT')
             AND has_table_privilege('service_role', 'public.cron_run_result_history', 'UPDATE')
             AND has_table_privilege('service_role', 'public.cron_run_result_history', 'DELETE'))
     OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) x WHERE c.oid = 'public.cron_run_result_history'::regclass AND x.grantee = 0) THEN
    problems := problems || 'cron_run_result_history is reachable by a session role or not by service_role'::text;
  END IF;
  -- cron_run_results is unchanged: still keyed by job_name
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c, pg_attribute a1
                  WHERE c.conrelid = 'public.cron_run_results'::regclass AND c.conname = 'cron_run_results_pkey' AND c.contype = 'p'
                    AND a1.attrelid = c.conrelid AND a1.attname = 'job_name' AND c.conkey = ARRAY[a1.attnum]::int2[]) THEN
    problems := problems || 'cron_run_results_pkey is no longer on (job_name)'::text;
  END IF;
  -- the seed: every cron_run_results row has its history row
  IF EXISTS (SELECT 1 FROM public.cron_run_results r
              WHERE NOT EXISTS (SELECT 1 FROM public.cron_run_result_history h WHERE h.job_name = r.job_name AND h.run_started_at = r.run_started_at)) THEN
    problems := problems || 'a cron_run_results row has no matching cron_run_result_history row (the seed did not copy it)'::text;
  END IF;
  -- the function
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_cron AND p.prosecdef AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    problems := problems || 'cron_return_due_borrowed is not SECURITY DEFINER with exactly search_path=public, pg_temp'::text;
  END IF;
  IF NOT has_function_privilege('service_role', v_cron, 'EXECUTE')
     OR has_function_privilege('anon', v_cron, 'EXECUTE') OR has_function_privilege('authenticated', v_cron, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE p.oid = v_cron AND x.grantee = 0) THEN
    problems := problems || 'cron_return_due_borrowed is not EXECUTE-able by service_role only'::text;
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'cron_return_due_borrowed' AND pronamespace = 'public'::regnamespace) <> 1 THEN
    problems := problems || 'cron_return_due_borrowed has more than one overload'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_cron
                    AND p.prosrc LIKE '%ON CONFLICT (job_name) DO UPDATE%'
                    AND p.prosrc LIKE '%LOCK TABLE public.cron_run_results IN SHARE ROW EXCLUSIVE MODE;%FROM public.cron_run_results r WHERE r.job_name = ''borrowed-auto-return''%ON CONFLICT (job_name, run_started_at) DO NOTHING%'
                    AND p.prosrc LIKE '%INSERT INTO public.cron_run_result_history%ON CONFLICT (job_name, run_started_at) DO UPDATE%'
                    AND p.prosrc LIKE '%DELETE FROM public.cron_run_result_history WHERE job_name = ''borrowed-auto-return'' AND run_started_at < now() - interval ''35 days''%'
                    AND p.prosrc LIKE '%return_status_audit_id = v_link%' AND p.prosrc LIKE '%deployment.loan_return_errors%') THEN
    problems := problems || 'cron_return_due_borrowed does not carry both run-result upserts, the preserve-before-overwrite copy (with its LOCK TABLE ... SHARE ROW EXCLUSIVE), the 35-day history trim, the link write and the error notice'::text;
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid = v_cron) <> '26bc2e2e802e4e48ed42e7fda75f4e6e' THEN
    problems := problems || 'cron_return_due_borrowed prosrc md5 is not the one this file writes'::text;
  END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'cron_run_result_history postcondition failed: %', array_to_string(problems, '; ');
  END IF;
END
$verify_run_results_history$;
