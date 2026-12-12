// scripts/sql-arms/20261108120000-gm-file-movement-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// gm_file_movement (20261108120000) and the roster import's stamp-after-lock fix (20261108120100): the CROSS-SESSION proofs for PR 4
// (#1623, plan docs/brainstorms/2026-11-05-pr4-atomic-submit-plan.md section 6 C). The functional proof (shape, grants, derivation,
// duplicates, rollback, triggers under real RLS) is supabase/tests/gm_file_movement.test.sql and the import stamps are
// supabase/tests/reseed_files_returns.test.sql + deployment_stats_import_cycle_order.test.sql; this spec holds what one session cannot
// show: the ORDER of overlapping transactions on one guard.
//
// HARNESS (the dblink holder / arm pattern of 20261104180000-type-change-marker-race.mjs). The check session opens dblink sessions
// ('holder', 'arm', 'imp'), drives them in a fixed order, and judges only COMMITTED state. Nothing is timed by sleeping: every wait is
// "until blocked" (pg_blocking_pids, or pg_locks for the advisory barrier) or "until finished", bounded, and a race that did not happen
// fails the arm ("race did not happen"). The RPC and the import are the REAL function bodies, replayed from the migrations (the pre-PR-4
// world = PR 3's import body, 20261105120000/100 and their stats reader, on the fixture of 20261031120200 as 20261105120200 extends
// it); the RPC runs under a signed-in admin's claims, the import with no claims (the service-role runner: audit changed_by NULL).
// RLS is NOT modelled here (the sessions are the table owner): row locks, ordering and stamps do not depend on it, and the RLS
// success / denial cases are the pgTAP file's.
//
//   i    holder: the import-shaped UPDATE (guard back to on_duty), uncommitted; arm: the RPC expecting the old leave status, seen
//        blocked on the guard's row; commit -> {"status":"conflict"}, nothing written.
//        CONTROL: the RPC with FOR UPDATE and the status compare stripped files over the stale status (the movement keeps prior L1
//        although the guard was on_duty when it flipped): proves arm i bites.
//   ii   S3. holder: the RPC, uncommitted; arm: the real import (its transaction began BEFORE the RPC's), seen blocked; commit -> the
//        guard ends on the import's status, the status-audit ids run admin then import, the import's stamps are LATER than the
//        admin's, and the statistics count both cycles (movement_in 2, movement_out 2).
//        CONTROL: PR 3's import body stamps the flip with its transaction start (before the RPC's): the stamps invert and a movement_in is lost.
//   iii  THE P1 SCHEDULE (S1). holder = the import transaction: BEGIN; SELECT now() (pins T_imp, locks nothing); arm: the RPC files
//        sick leave L2 and COMMITS, not blocked; holder then runs the real import for the guard and commits. Asserts T_imp < the RPC's
//        stamp < the flip's stamp = the filed return's created_at, and movement_in 2 / movement_out 2 by event key.
//        CONTROL: the same schedule on PR 3's body: the flip carries T_imp < T_rpc and movement_in is 1 (the import return suppressed).
//   iv   AWOL. holder: the import-shaped UPDATE -> on_duty (the off-ramp trigger closes the open case), uncommitted; arm: the RPC files
//        awol_notice_sent expecting awol_confirmed, seen blocked; commit -> conflict, case closed, no movement.
//        CONTROL: the stripped RPC files awol_notice_sent against the returned guard (status back in the pipeline, case closed).
//   iv-b the lock wait is bounded: holder holds the guard's row; the arm ends in 55P03 about 5 s after it started waiting, nothing written.
//        CONTROL: the RPC without its lock_timeout clause is still waiting after 6.5 s.
//   v    THE ORIGINAL WINDOW. A test-local AFTER INSERT trigger makes the RPC wait on an advisory lock the holder holds: the arm is
//        INSIDE the function with its movement INSERT done and the guard's row locked (seen in pg_locks); the real import is seen
//        blocked on the arm; the holder releases the barrier -> the RPC commits, then the import proceeds. Asserts the movement's prior
//        status equals the admin's status-audit old status, the final status is the import's, the audit ids / stamps run admin then
//        import, and the statistics count the RPC's leave and the import's return.
//        CONTROL: the OLD two-step shape (the movement INSERT committed in its own transaction, then the employees UPDATE in a second one,
//        the import running between them) reproduces the defect: the admin's UPDATE overwrites the import's flip and the movement keeps a stale prior.
//
//   vi   (T15, migration 20261108120200) THE ACKNOWLEDGE RACE. A pending leave is acknowledged with the guard status the app read
//        (expected_status on_sick_leave); holder: the import-shaped UPDATE returns the guard to on_duty, uncommitted; arm:
//        gm_commit_transition, seen blocked on the guard's employees row; commit -> {"status":"conflict","reason":"guard_status",
//        "current_status":"on_duty",...}, the movement still pending, no transition-audit row, the guard untouched by the arm.
//        CONTROL: the pre-PR-4 function (the template's: no lock first, no compare; an old client sends no expected keys) flips the
//        moved guard and keeps the stale prior_status although the guard was on_duty when it flipped.
//   vi-b (T15) SAME STATUS, DIFFERENT DETACHMENT. holder: an AO-shaped UPDATE that changes only detachment_id (status stays on_duty),
//        uncommitted; arm: the confirm of a pending on_duty_borrowed carrying expected_status on_duty AND expected_detachment_id A,
//        seen blocked; commit -> conflict (current_detachment_id B), movement pending, no audit row.
//        CONTROL: the function with the detachment compare stripped (a status-only compare) applies and stores A as
//        prior_detachment_id although the guard was at B.
//   vi-c (T15) LOCK ORDER FOR REVERTS. holder H = a session holding the guard's employees row (an apply or a return between its employee
//        lock and its movement lock); arm: a REVERT transition (cancel of an acknowledged movement; an employee patch and no expected
//        keys), seen blocked on the employee row; a third session proves the arm holds NO movement lock (FOR UPDATE NOWAIT succeeds);
//        H then locks the movement row and commits: no 40P01 for either, and the revert then proceeds.
//        CONTROL: the pre-PR-4 function runs the revert's movement UPDATE first: the NOWAIT probe fails (55P03) and H's movement lock
//        deadlocks against the arm (40P01 for one of them): proves the arm bites.
//        Scope (plan Rev 2.6): this is gm_commit_transition against an employee-first holder; bulk_undo_guard_movement (movement first,
//        then employee) is the named exception, not armed (follow-up #1713).
import fs from 'node:fs'
import rb from './20261105120200-stats-import-returns-rollback.mjs'
import { assert } from './lib/kit.mjs'

const MIG_RPC = 'supabase/migrations/20261108120000_gm_file_movement.sql'
const MIG_STAMP = 'supabase/migrations/20261108120100_reseed_stamps_after_lock.sql'
const MIG_CT = 'supabase/migrations/20261108120200_gm_commit_transition_expected_status.sql'
// the world as production is before PR 4: the stats spread, the awol-date import, PR 3's files-returns migrations
const WORLD_MIGS = [
  'supabase/migrations/20261103140000_deployment_stats_import_spread.sql',
  'supabase/migrations/20261103140100_reseed_awol_date_movements.sql',
  'supabase/migrations/20261105120000_stats_import_files_returns.sql',
  'supabase/migrations/20261105120100_reseed_files_returns.sql',
  // the AWOL case triggers: the sequence mirror and (the SECURITY DEFINER version) the off-ramp that closes a case when the guard leaves the pipeline
  'supabase/migrations/20260605191237_awol_triggers.sql',
  'supabase/migrations/20260827190000_awol_offramp_security_definer.sql',
  // gm_commit_transition as production has it (the ONLY definition before migration 3): arms vi, vi-b and vi-c replace it with MIG_CT
  'supabase/migrations/20261012100000_gm_commit_transition.sql',
].map((f) => fs.readFileSync(f, 'utf8')).join('\n')

const RPC = fs.readFileSync(MIG_RPC, 'utf8')
const STAMP = fs.readFileSync(MIG_STAMP, 'utf8')
const CT = fs.readFileSync(MIG_CT, 'utf8')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// control for arms i and iv: the lock and the status compare stripped (the pre-PR-4 reading: look at the status, then write later)
const RPC_NO_LOCK = mutate(mutate(RPC,
  /FROM public\.employees e WHERE e\.id = v_guard FOR UPDATE;/, 'FROM public.employees e WHERE e.id = v_guard;', 'the FOR UPDATE'),
  /IF v_status IS DISTINCT FROM \(p->>'expected_status'\) THEN/, 'IF false THEN', 'the status compare')
// control for arm iv-b: no lock_timeout clause (the connection default, none here, applies)
const RPC_NO_TIMEOUT = mutate(RPC, /\nSET lock_timeout = '5s'/, '', 'the lock_timeout clause')

// default payload = both PR 4 migrations; PR 3's import body stays for the stamp controls
const payload = `${RPC}\n${STAMP}`
const payloadPr3Import = RPC
const payloadNoLock = `${RPC_NO_LOCK}\n${STAMP}`
const payloadNoTimeout = `${RPC_NO_TIMEOUT}\n${STAMP}`

// arms vi, vi-b, vi-c: migration 3 replaces the template's gm_commit_transition. Their controls leave the template's (pre-PR-4) function
// in place (no payload), except vi-b's: migration 3 with the detachment compare stripped (the plan's Rev 2.3 status-only compare).
const payloadCt = CT
const CT_STATUS_ONLY = mutate(CT,
  /\n\s+OR \(v_emp \? 'expected_detachment_id' AND v_cur_det IS DISTINCT FROM \(v_emp->>'expected_detachment_id'\)::uuid\)/, '', 'the detachment compare')
const payloadCtStatusOnly = CT_STATUS_ONLY
// vi-c's second control: the Rev 2.3 shape, the guard lock taken only when an expected key is present (a revert patch carries none, so it locks the movement first)
const CT_LOCK_ON_KEYS = mutate(CT, /IF v_emp IS NOT NULL THEN\n    SELECT e\.status, e\.detachment_id INTO/,
  "IF v_emp IS NOT NULL AND (v_emp ? 'expected_status' OR v_emp ? 'expected_detachment_id') THEN\n    SELECT e.status, e.detachment_id INTO", 'the lock condition')
const payloadCtLockOnKeys = CT_LOCK_ON_KEYS

const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const D3 = 'd8d8d8d8-0000-4000-8000-000000000003'
const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const BARRIER_KEY = 8108120000

// ---- the pre-PR-4 world, built once (the runner copies it for every arm) -----------------------------------------------------------
const template = `
-- The throwaway database has no planner statistics, so every statistics expansion is costed above jit_above_cost and JIT-compiled; these
-- arms prove logic, not speed (the sibling 20261105120200 does the same).
SET jit = off;
INSERT INTO public.clients (id, name) VALUES ('${CLIENT}', 'gfm client');
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${D1}', 'gfm det', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
-- two more (arms vi-b: the guard an Assignment Order moved to D2, then the borrowed-to detachment D3)
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES
  ('${D2}', 'gfm det 2', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01'),
  ('${D3}', 'gfm det 3', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
ALTER TABLE public.awol_cases ADD COLUMN outcome text;
${WORLD_MIGS}

-- A signed-in admin is the only identity the RPC needs: auth.uid() reads the claims (fixture), these two read auth.uid().
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.uid() = '${ADMIN}'::uuid, false) $$;
CREATE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT auth.uid() IS NOT NULL $$;
-- Mimic Supabase: functions created in public are born executable by every API role; the migrations' REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE EXTENSION dblink;
CREATE SCHEMA fx;
CREATE TABLE fx.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE fx.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

-- ---- fixtures ----
CREATE FUNCTION fx.g(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c8c8c8c8-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid $f$;
CREATE FUNCTION fx.m(n int, k int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c8c8c8c8-0000-4000-8000-0000000' || lpad(n::text, 2, '0') || lpad(k::text, 3, '0'))::uuid $f$;
CREATE FUNCTION fx.code(n int) RETURNS text LANGUAGE sql IMMUTABLE AS $f$ SELECT 'GFM' || n $f$;
-- one guard (n) at D1 in p_status, matched by the import through its guard code
CREATE FUNCTION fx.mk(n int, p_status text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employees (id, employee_type, guard_code, full_name, status, detachment_id, start_date)
  VALUES (fx.g(n), 'guard', fx.code(n), 'gfm guard ' || n, p_status, '${D1}', '2025-01-01') $f$;
-- a person's applied movement (a queue acknowledge: created an hour earlier, applied at p_at), its audit entry replaced by the explicit instant
-- (deployment_stats_import_cycle_order.test.sql does the same)
CREATE FUNCTION fx.mv(n int, k int, p_type text, p_prior text, p_at timestamptz) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, applied_to_status, prior_status, notes, created_at)
  VALUES (fx.m(n, k), fx.g(n), '${D1}', p_type, (p_at AT TIME ZONE 'Asia/Manila')::date, 'acknowledged', '${ADMIN}', p_at, true, p_prior, 'gfm race fixture', p_at - interval '1 hour');
  DELETE FROM public.guard_movement_audit WHERE movement_id = fx.m(n, k);
  INSERT INTO public.guard_movement_audit (movement_id, op, changed_by, changed_at, old_row, new_row)
  VALUES (fx.m(n, k), 'update', '${ADMIN}', p_at, jsonb_build_object('review_status', 'pending'), jsonb_build_object('review_status', 'acknowledged'));
END $f$;
-- cycle 1, closed: sick leave L1 six days ago, the exact assignment order x four days ago; the guard is on duty
CREATE FUNCTION fx.seed_cycle1(n int) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.mk(n, 'on_duty');
  PERFORM fx.mv(n, 1, 'on_sick_leave', 'on_duty', now() - interval '6 days');
  PERFORM fx.mv(n, 2, 'assignment_order', 'on_sick_leave', now() - interval '4 days');
END $f$;
-- the guard is on L1 (sick leave six days ago), still out
CREATE FUNCTION fx.seed_on_l1(n int) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.mk(n, 'on_sick_leave');
  PERFORM fx.mv(n, 1, 'on_sick_leave', 'on_duty', now() - interval '6 days');
END $f$;

-- the statements the sessions send
CREATE FUNCTION fx.rpc_sql(n int, p_type text, p_expected text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_file_movement(%L::jsonb)::text', jsonb_build_object(
    'row', jsonb_build_object('guard_id', fx.g(n), 'movement_type', p_type, 'detachment_id', '${D1}'::uuid,
                              'effective_date', (now() AT TIME ZONE 'Asia/Manila')::date, 'notes', 'gfm race'),
    'expected_status', p_expected)) $f$;
CREATE FUNCTION fx.import_sql(n int, p_status text) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public._reseed_employees_run(%L::jsonb, true)::text',
                jsonb_build_array(jsonb_build_object('guard_code', fx.code(n), 'status', p_status))) $f$;

-- ---- the dblink sessions ----
CREATE FUNCTION fx.conn(p_label text, p_claims text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM dblink_connect(p_label, format('dbname=arm user=postgres password=throwaway application_name=gfm_%s options=-cstatement_timeout=40000', p_label));
  IF p_claims IS NOT NULL THEN PERFORM dblink_exec(p_label, format('SET request.jwt.claims = %L', p_claims)); END IF;
END $f$;
CREATE FUNCTION fx.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION fx.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$
  SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION fx.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO fx.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until p_waiter's backend is blocked behind p_holder's (bounded). A call that never blocks means the race did not happen.
CREATE FUNCTION fx.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'gfm_' || p_waiter AND h.application_name = 'gfm_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Is p_label's backend waiting on an advisory lock (the barrier)? Used to show the RPC is INSIDE the function, after its INSERT.
CREATE FUNCTION fx.waits_on_advisory(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'gfm_' || p_label AND l.locktype = 'advisory' AND NOT l.granted) $f$;
-- Is p_label's backend waiting on a ROW of p_rel? An UPDATE that meets a locked row holds the row's tuple lock and waits on the holder's
-- transaction id, so "tuple lock granted on p_rel + a transaction-id wait" is a row-lock wait on p_rel, not some later wait of the same function.
CREATE FUNCTION fx.waits_on_row(p_label text, p_rel regclass) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'gfm_' || p_label AND l.locktype = 'tuple' AND l.granted AND l.relation = p_rel)
     AND EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'gfm_' || p_label AND l.locktype = 'transactionid' AND NOT l.granted) $f$;
-- Is the statement still running after p_ms (polled, bounded by p_ms)? A statement that returns earlier is not busy.
CREATE FUNCTION fx.busy_for(p_label text, p_ms int) RETURNS boolean LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..(p_ms / 50) LOOP
    IF dblink_is_busy(p_label) = 0 THEN RETURN false; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RETURN dblink_is_busy(p_label) <> 0;
END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
CREATE FUNCTION fx.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM fx.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  EXCEPTION WHEN OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN OTHERS THEN NULL; END;   -- drain
  INSERT INTO fx.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- ---- readers ----
-- the statistics' view of a guard: "<movement-in events> <movement-out events> <key kinds of the ins>" (as deployment_stats_import_cycle_order.test.sql)
CREATE FUNCTION fx.ev(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT count(DISTINCT e.event_key) FILTER (WHERE e.target_status IN ('on_duty', 'borrowed'))::text || ' '
      || count(DISTINCT e.event_key) FILTER (WHERE e.target_status NOT IN ('on_duty', 'borrowed'))::text || ' '
      || coalesce(string_agg(DISTINCT substr(e.event_key, 1, 1), '' ORDER BY substr(e.event_key, 1, 1)) FILTER (WHERE e.target_status IN ('on_duty', 'borrowed')), '-')
    FROM public._deployment_stat_event_rows(NULL, NULL) e WHERE e.guard_id = fx.g(n) $f$;
-- the status-audit rows of a guard in id order: "<old>><new>/<actor|import>" joined by spaces (history before the first race step is not counted: rows are created by the arms only)
CREATE FUNCTION fx.audit(n int) RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(a.old_status || '>' || a.new_status || '/' || CASE WHEN a.changed_by IS NULL THEN 'import' ELSE 'admin' END, ' ' ORDER BY a.id), '')
    FROM public.employees_status_audit a WHERE a.employee_id = fx.g(n) $f$;
CREATE FUNCTION fx.audit_at(n int, p_by_admin boolean) RETURNS timestamptz LANGUAGE sql AS $f$
  SELECT max(a.changed_at) FROM public.employees_status_audit a WHERE a.employee_id = fx.g(n) AND (a.changed_by IS NOT NULL) = p_by_admin $f$;
CREATE FUNCTION fx.status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.employees WHERE id = fx.g(n) $f$;
CREATE FUNCTION fx.movements(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_movement_reports WHERE guard_id = fx.g(n) $f$;
CREATE FUNCTION fx.det(n int) RETURNS uuid LANGUAGE sql AS $f$ SELECT detachment_id FROM public.employees WHERE id = fx.g(n) $f$;

-- ---- arms vi, vi-b, vi-c (gm_commit_transition): what the real tables carry and this fixture lacks, and the payloads transitionMovement builds ----
-- every column gm_updatable_columns() lists (no-op for the ones the fixture has) and the transition-audit columns the function inserts
ALTER TABLE public.guard_movement_reports
  ADD COLUMN IF NOT EXISTS review_status text, ADD COLUMN IF NOT EXISTS reviewer_id uuid, ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS applied_to_status boolean, ADD COLUMN IF NOT EXISTS duplicate_of uuid, ADD COLUMN IF NOT EXISTS reviewer_notes text,
  ADD COLUMN IF NOT EXISTS prior_status text, ADD COLUMN IF NOT EXISTS prior_detachment_id uuid, ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by uuid, ADD COLUMN IF NOT EXISTS cancel_reason text, ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz,
  ADD COLUMN IF NOT EXISTS withdrawn_by uuid, ADD COLUMN IF NOT EXISTS withdrawn_reason text, ADD COLUMN IF NOT EXISTS resulting_movement_id uuid;
ALTER TABLE public.guard_movement_transition_audit
  ADD COLUMN from_status text, ADD COLUMN to_status text NOT NULL, ADD COLUMN actor_id uuid, ADD COLUMN actor_role text NOT NULL,
  ADD COLUMN reason text, ADD COLUMN occurred_at timestamptz NOT NULL DEFAULT now();
-- a pending movement of the guard (the row an admin acknowledges)
CREATE FUNCTION fx.pending(n int, k int, p_type text) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, applied_to_status, notes, created_at)
  VALUES (fx.m(n, k), fx.g(n), '${D1}', p_type, (now() AT TIME ZONE 'Asia/Manila')::date, 'pending', '${ADMIN}', false, 'gfm race fixture', now() - interval '1 hour') $f$;
-- the ACKNOWLEDGE payload (apply path): the snapshot the app read goes into update.prior_*; p_exp is the employee.expected_* keys the new
-- client sends ('{}' = an old client: none)
CREATE FUNCTION fx.ack_plan(n int, k int, p_new_status text, p_new_det uuid, p_prior_status text, p_prior_det uuid, p_exp jsonb) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object(
    'id', fx.m(n, k), 'from', 'pending',
    'update', jsonb_build_object('review_status', 'acknowledged', 'reviewer_id', '${ADMIN}'::uuid, 'reviewed_at', now(), 'applied_to_status', true,
                                 'prior_status', p_prior_status, 'prior_detachment_id', p_prior_det),
    'employee', jsonb_build_object('id', fx.g(n), 'status', p_new_status)
                || CASE WHEN p_new_det IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('detachment_id', p_new_det) END || p_exp,
    'linked', NULL,
    'audit', jsonb_build_object('from_status', 'pending', 'to_status', 'acknowledged', 'actor_id', '${ADMIN}'::uuid, 'actor_role', 'admin', 'reason', NULL)) $f$;
-- the CANCEL payload (revert path): an employee patch restoring the snapshot, and no expected keys
CREATE FUNCTION fx.cancel_plan(n int, k int, p_status text, p_det uuid) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object(
    'id', fx.m(n, k), 'from', 'acknowledged',
    'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', '${ADMIN}'::uuid, 'cancel_reason', NULL),
    'employee', jsonb_build_object('id', fx.g(n), 'status', p_status, 'detachment_id', p_det),
    'linked', NULL,
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'cancelled', 'actor_id', '${ADMIN}'::uuid, 'actor_role', 'admin', 'reason', NULL)) $f$;
CREATE FUNCTION fx.ct_sql(p_plan jsonb) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_commit_transition(%L::jsonb)::text', p_plan::text) $f$;
-- Try a statement on a dblink session and say how it ended: 'ok' or the SQLSTATE (a NOWAIT probe that finds the row locked says 55P03).
CREATE FUNCTION fx.try_lock(p_label text, p_sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM * FROM dblink(p_label, p_sql) AS t(r text);
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN RETURN SQLSTATE;
END $f$;
-- Arm vi-c CONTROL: two sessions that wait on each other's row. Wait (bounded) until one of them ends, record it, roll the holder back so the
-- other can end, record that too. A deadlock that never happened fails the arm ("race did not happen").
CREATE FUNCTION fx.settle_deadlock(p_arm text, p_arm_step text, p_holder text, p_holder_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; first_done text;
BEGIN
  FOR i IN 1..600 LOOP
    IF dblink_is_busy(p_arm) = 0 THEN first_done := p_arm; EXIT; END IF;
    IF dblink_is_busy(p_holder) = 0 THEN first_done := p_holder; EXIT; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF first_done IS NULL THEN RAISE EXCEPTION 'race did not happen: neither session ended, no deadlock was detected'; END IF;
  IF first_done = p_arm THEN
    PERFORM fx.finish(p_arm, p_arm_step);            -- the arm was the victim: its transaction ended, the holder's wait is over
    PERFORM fx.finish(p_holder, p_holder_step);
    PERFORM dblink_exec(p_holder, 'ROLLBACK');
  ELSE
    PERFORM fx.finish(p_holder, p_holder_step);      -- the holder was the victim: aborted, but still holding the guard row
    PERFORM dblink_exec(p_holder, 'ROLLBACK');
    PERFORM fx.finish(p_arm, p_arm_step);
  END IF;
END $f$;
`

// who a session is: the signed-in admin whose claims the RPC reads, or the import (the service-role runner: no claims, audit changed_by NULL)
const asAdmin = (label) => `SELECT fx.conn('${label}', '${CLAIMS}');`
const asImport = (label) => `SELECT fx.conn('${label}', NULL);`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const ms = (step) => `(SELECT ms FROM fx.out WHERE step = '${step}')`
const reply = (step) => `(${detail(step)})::jsonb`
// the id of the movement the RPC filed, from its reply
const filed = (step) => `(${reply(step)}->>'id')::uuid`
const movementStamp = (step) => `(SELECT changed_at FROM public.guard_movement_audit WHERE movement_id = ${filed(step)} AND op = 'insert')`

// A run record the import's movements link to (its own transaction, as the runner's begin / chunk / touch / finish are).
const beginRun = `CREATE TEMP TABLE run AS SELECT public.begin_roster_import_run() AS run_id;`
const endRun = `SELECT public.touch_roster_import_run(run_id) FROM run;\nSELECT public.finish_roster_import_run(run_id, true) FROM run;`

// Verdict of a CONTROL arm: raise `bit` when the defect shows, else say the control did not bite (both fail the arm; only `bit` is expected).
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

// ---- the schedules (shared by an arm and its control) --------------------------------------------------------------------------------
// i: the import-shaped UPDATE returns the guard (holder, uncommitted); the RPC expects the old leave status
const scheduleI = (n) => `
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', format('UPDATE public.employees SET status = ''on_duty'' WHERE id = %L', fx.g(${n})));
SELECT fx.send('arm', 'i', fx.rpc_sql(${n}, 'on_vacation_leave', 'on_sick_leave'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'i');`

// ii: S3. The import's transaction begins FIRST (T_imp pinned), then the RPC (holder, uncommitted), then the import is seen blocked
const scheduleII = (n) => `
${beginRun}
${asAdmin('holder')}
${asImport('imp')}
SELECT fx.exec('imp', 'BEGIN');
SELECT fx.call('imp', 'SELECT now()::text');
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', fx.rpc_sql(${n}, 'on_sick_leave', 'on_duty'));
SELECT fx.send('imp', 'imp', fx.import_sql(${n}, 'on_duty'));
SELECT fx.wait_blocked('imp', 'holder');
${assert(`fx.waits_on_row('imp', 'public.employees')`, 'race did not happen: the import is not waiting on the guard row of employees')}
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('imp', 'imp');
SELECT fx.exec('imp', 'COMMIT');
${endRun}`

// iii: the import transaction starts first and touches nothing; the RPC files and commits; the import then reaches the guard
const scheduleIII = (n) => `
${beginRun}
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
CREATE TEMP TABLE t_imp AS SELECT fx.call('holder', 'SELECT now()::text')::timestamptz AS t;
SELECT fx.send('arm', 'rpc', fx.rpc_sql(${n}, 'on_sick_leave', 'on_duty'));
SELECT fx.finish('arm', 'rpc');
SELECT fx.call('holder', fx.import_sql(${n}, 'on_duty'));
SELECT fx.exec('holder', 'COMMIT');
${endRun}`

// iv: the same as i, for an AWOL notice
const scheduleIV = (n) => `
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', format('UPDATE public.employees SET status = ''on_duty'' WHERE id = %L', fx.g(${n})));
SELECT fx.send('arm', 'iv', fx.rpc_sql(${n}, 'awol_notice_sent', 'awol_confirmed'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'iv');`

// v: the barrier trigger parks the RPC between its INSERT and its UPDATE; the import queues behind it
const scheduleV = (n) => `
${beginRun}
${asImport('holder')}
${asAdmin('arm')}
${asImport('imp')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT fx.send('arm', 'rpc', fx.rpc_sql(${n}, 'on_vacation_leave', 'on_sick_leave'));
SELECT fx.wait_blocked('arm', 'holder');
${assert(`fx.waits_on_advisory('arm')`, 'race did not happen: the RPC is not parked on the advisory barrier')}
SELECT fx.send('imp', 'imp', fx.import_sql(${n}, 'on_duty'));
SELECT fx.wait_blocked('imp', 'arm');
${assert(`fx.waits_on_row('imp', 'public.employees')`, 'race did not happen: the import is not waiting on the guard row of employees')}
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'rpc');
SELECT fx.finish('imp', 'imp');
${endRun}`

// vi: the app read the guard on_sick_leave (the acknowledge snapshot); the import-shaped UPDATE returns it to on_duty (holder, uncommitted); the
// acknowledge arrives with the keys it was built with (p_exp) and meets the lock. The payload flips the guard to the pending leave's status.
const EXP_VI = `jsonb_build_object('expected_status', 'on_sick_leave', 'expected_detachment_id', '${D1}'::uuid)`
const EXP_OLD_CLIENT = `'{}'::jsonb`   // the pre-PR-4 app: no expected keys (the old body would refuse them with 22023)
const scheduleVI = (n, p_exp) => `
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', format('UPDATE public.employees SET status = ''on_duty'' WHERE id = %L', fx.g(${n})));
SELECT fx.send('arm', 'vi', fx.ct_sql(fx.ack_plan(${n}, 9, 'on_vacation_leave', NULL, 'on_sick_leave', '${D1}'::uuid, ${p_exp})));
SELECT fx.wait_blocked('arm', 'holder');
${assert(`fx.waits_on_row('arm', 'public.employees')`, 'race did not happen: the acknowledge is not waiting on the guard row of employees')}
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'vi');`

// vi-b: the app read the guard on_duty at D1; an Assignment Order moves it to D2 and changes NO status (holder, uncommitted); the confirm of a pending
// on_duty_borrowed carries both expected keys (p_exp) and meets the lock. The patch borrows the guard to D3.
const EXP_VIB = `jsonb_build_object('expected_status', 'on_duty', 'expected_detachment_id', '${D1}'::uuid)`
const scheduleVIB = (n, p_exp) => `
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.exec('holder', format('UPDATE public.employees SET detachment_id = %L WHERE id = %L', '${D2}', fx.g(${n})));
CREATE TEMP TABLE moved AS SELECT fx.call('holder', format('SELECT detachment_id::text FROM public.employees WHERE id = %L', fx.g(${n})))::uuid AS d;
SELECT fx.send('arm', 'vib', fx.ct_sql(fx.ack_plan(${n}, 9, 'borrowed', '${D3}'::uuid, 'on_duty', '${D1}'::uuid, ${p_exp})));
SELECT fx.wait_blocked('arm', 'holder');
${assert(`fx.waits_on_row('arm', 'public.employees')`, 'race did not happen: the confirm is not waiting on the guard row of employees')}
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'vib');`

// vi-c: H holds the guard's employees row (an apply / return between its employee lock and its movement lock). The REVERT queues behind H; a third
// session probes the movement row with NOWAIT (the revert must hold no movement lock while it waits); H then takes the movement row.
// With the pre-PR-4 function the revert has already locked the movement, the probe fails and H's movement lock closes a cycle (40P01).
const scheduleVIC = (n, settle) => `
${asImport('holder')}
${asAdmin('arm')}
${asImport('probe')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.g(${n})));
SELECT fx.send('arm', 'rev', fx.ct_sql(fx.cancel_plan(${n}, 1, 'on_duty', '${D1}'::uuid)));
SELECT fx.wait_blocked('arm', 'holder');
${assert(`fx.waits_on_row('arm', 'public.employees')`, 'race did not happen: the revert is not waiting on the guard row of employees')}
CREATE TEMP TABLE probed AS SELECT fx.try_lock('probe', format('SELECT id::text FROM public.guard_movement_reports WHERE id = %L FOR UPDATE NOWAIT', fx.m(${n}, 1))) AS r;
${settle
    ? `SELECT fx.send('holder', 'hold', format('SELECT id::text FROM public.guard_movement_reports WHERE id = %L FOR UPDATE', fx.m(${n}, 1)));
SELECT fx.settle_deadlock('arm', 'rev', 'holder', 'hold');`
    : `SELECT fx.call('holder', format('SELECT id::text FROM public.guard_movement_reports WHERE id = %L FOR UPDATE', fx.m(${n}, 1)));
SELECT fx.exec('holder', 'COMMIT');
SELECT fx.finish('arm', 'rev');`}`

// the barrier: an AFTER INSERT trigger for guard 5 waits on the advisory lock the holder owns (its own wait is bounded generously: the
// function's 5 s lock_timeout would otherwise end a slow schedule in 55P03)
const barrierSetup = (n) => `
CREATE FUNCTION fx.barrier() RETURNS trigger LANGUAGE plpgsql SET lock_timeout = '30s' AS $f$
BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NULL; END $f$;
CREATE TRIGGER zz_gfm_barrier AFTER INSERT ON public.guard_movement_reports
  FOR EACH ROW WHEN (NEW.guard_id = fx.g(${n})) EXECUTE FUNCTION fx.barrier();`

// ---- the arms ----------------------------------------------------------------------------------------------------------------------
export default {
  fixture: rb.fixture,
  template,
  payload,
  arms: [
    { name: 'SMOKE: both migrations load; an admin files sick leave: committed, prior = the locked status, the movement audit and the status audit share one clock; grants and SET clauses as built',
      setup: `SELECT fx.seed_cycle1(9);`,
      check: `
SELECT set_config('request.jwt.claims', '${CLAIMS}', false);
CREATE TEMP TABLE r AS SELECT public.gm_file_movement(jsonb_build_object(
  'row', jsonb_build_object('guard_id', fx.g(9), 'movement_type', 'on_sick_leave', 'detachment_id', '${D1}'::uuid, 'effective_date', (now() AT TIME ZONE 'Asia/Manila')::date),
  'expected_status', 'on_duty')) AS j;
SELECT set_config('request.jwt.claims', '', false);
${assert(`(SELECT j->>'status' FROM r) = 'committed' AND (SELECT (j->>'applied')::boolean FROM r)`, 'smoke: the filing must commit and apply')}
${assert(`fx.status(9) = 'on_sick_leave'`, 'smoke: the guard must be on sick leave')}
${assert(`(SELECT prior_status FROM public.guard_movement_reports WHERE id = (SELECT (j->>'id')::uuid FROM r)) = 'on_duty'`, 'smoke: prior_status must be the locked status')}
${assert(`(SELECT changed_at FROM public.guard_movement_audit WHERE movement_id = (SELECT (j->>'id')::uuid FROM r) AND op = 'insert') = fx.audit_at(9, true)`, 'smoke: the movement audit entry and the status audit row must share the transaction clock')}
${assert(`fx.audit(9) = 'on_duty>on_sick_leave/admin'`, 'smoke: exactly one status-audit row, by the admin')}
${assert(`(SELECT 'lock_timeout=5s' = ANY (proconfig) AND 'search_path=public, pg_temp' = ANY (proconfig) AND NOT prosecdef FROM pg_proc WHERE oid = 'public.gm_file_movement(jsonb)'::regprocedure)`, 'smoke: gm_file_movement must be INVOKER with lock_timeout and search_path set')}
${assert(`NOT has_function_privilege('anon', 'public.gm_file_movement(jsonb)', 'EXECUTE') AND has_function_privilege('authenticated', 'public.gm_file_movement(jsonb)', 'EXECUTE') AND NOT has_function_privilege('service_role', 'public.gm_file_movement(jsonb)', 'EXECUTE')`, 'smoke: grants')}
${assert(`(SELECT prosecdef AND 'statement_timeout=600s' = ANY (proconfig) AND prosrc LIKE '%v_flip_at%' FROM pg_proc WHERE oid = 'public._reseed_employees_run(jsonb,boolean)'::regprocedure)`, 'smoke: the import must be migration 2 body (DEFINER, statement_timeout, v_flip_at)')}`,
      expect: 'pass' },

    // ---- i: the import-shaped UPDATE holds the guard, the RPC waits and then conflicts ----
    { name: 'i. RACE: an RPC waiting on the import-shaped UPDATE of the same guard answers conflict after the commit (nothing written)',
      setup: `SELECT fx.seed_on_l1(1);`,
      check: `${scheduleI(1)}
${assert(`${out('i')} = 'ok' AND ${reply('i')}->>'status' = 'conflict' AND ${reply('i')}->>'current_status' = 'on_duty'`, 'i: the waiting RPC must answer conflict with the import status')}
${assert(`fx.movements(1) = 1`, 'i: no movement may be filed (only the fixture L1 exists)')}
${assert(`fx.status(1) = 'on_duty' AND fx.audit(1) = 'on_sick_leave>on_duty/import'`, 'i: the guard must be on_duty with the import flip as its only audit row')}`,
      expect: 'pass' },
    { name: 'i. RACE CONTROL: with FOR UPDATE and the status compare stripped the RPC files over the stale status (the movement keeps prior L1, the guard was on_duty)',
      payload: payloadNoLock,
      setup: `SELECT fx.seed_on_l1(2);`,
      check: `${scheduleI(2)}
${verdict(`${out('i')} = 'ok' AND ${reply('i')}->>'status' = 'committed'
    AND (SELECT prior_status FROM public.guard_movement_reports WHERE id = ${filed('i')}) = 'on_sick_leave'
    AND (SELECT a.old_status FROM public.employees_status_audit a WHERE a.employee_id = fx.g(2) AND a.changed_by IS NOT NULL) = 'on_duty'`,
        'stale prior: the unlocked filing stored prior L1 although the guard was on_duty when it flipped, as the control predicts',
        `${out('i')} || ' ' || coalesce(${detail('i')}, '')`)}`,
      expectError: 'stale prior: the unlocked filing stored prior L1' },

    // ---- ii: the RPC holds the guard, the import (begun earlier) waits ----
    { name: 'ii. RACE: an import that began BEFORE the RPC waits on its uncommitted filing: the guard ends on the import status, audit ids run admin then import, the import stamps are later, both cycles counted',
      setup: `SELECT fx.seed_cycle1(3);`,
      check: `${scheduleII(3)}
${assert(`${out('imp')} = 'ok'`, 'ii: the import must finish ok')}
${assert(`fx.status(3) = 'on_duty'`, 'ii: the guard must end on the import status')}
${assert(`fx.audit(3) = 'on_duty>on_sick_leave/admin on_sick_leave>on_duty/import'`, 'ii: the status-audit ids must run admin then import')}
${assert(`fx.audit_at(3, false) > fx.audit_at(3, true)`, 'ii: the import flip must be stamped AFTER the admin flip')}
${assert(`fx.ev(3) = '2 2 m'`, 'ii: the statistics must count movement_in 2 and movement_out 2')}`,
      expect: 'pass' },
    { name: 'ii. RACE CONTROL: PR 3 import body (stamps with its transaction start) stamps the flip BEFORE the admin flip it ran after, and loses a movement_in',
      payload: payloadPr3Import,
      setup: `SELECT fx.seed_cycle1(4);`,
      check: `${scheduleII(4)}
${verdict(`fx.audit(4) = 'on_duty>on_sick_leave/admin on_sick_leave>on_duty/import' AND fx.audit_at(4, false) < fx.audit_at(4, true) AND fx.ev(4) = '1 2 m'`,
        'inverted stamps: the old import stamped its flip with the transaction start, before the admin flip it ran after (movement_in lost), as the control predicts',
        `fx.audit(4) || ' ' || fx.ev(4)`)}`,
      expectError: 'inverted stamps: the old import stamped its flip with the transaction start' },

    // ---- iii: THE P1 SCHEDULE ----
    { name: 'iii. THE P1 SCHEDULE: the import transaction starts, an RPC files and commits, the import then reaches the guard: the flip and the return are stamped after the filing; movement_in 2, movement_out 2',
      setup: `SELECT fx.seed_cycle1(5);`,
      check: `${scheduleIII(5)}
${assert(`${out('rpc')} = 'ok' AND ${reply('rpc')}->>'status' = 'committed'`, 'iii: the RPC must commit while the import transaction is open (it holds no lock)')}
${assert(`(SELECT t FROM t_imp) < ${movementStamp('rpc')}`, 'iii: the import transaction must have started BEFORE the filing (T_imp < T_rpc)')}
${assert(`fx.audit(5) = 'on_duty>on_sick_leave/admin on_sick_leave>on_duty/import'`, 'iii: the import must have flipped the filed leave back to on_duty')}
${assert(`fx.audit_at(5, false) > ${movementStamp('rpc')}`, 'iii: the flip must be stamped after the filing, not with the import transaction start')}
${assert(`(SELECT m.created_at FROM public.guard_movement_reports m WHERE m.guard_id = fx.g(5) AND m.submitted_by = '00000000-0000-0000-0000-0000000005a5' AND m.movement_type = 'assignment_order') = fx.audit_at(5, false)`, 'iii: the filed return must carry the flip stamp')}
${assert(`fx.ev(5) = '2 2 m'`, 'iii: the statistics must count movement_in 2 (the exact order x and the import return) and movement_out 2 (L1 and L2)')}`,
      expect: 'pass' },
    { name: 'iii. THE P1 SCHEDULE CONTROL: PR 3 import body stamps the flip T_imp < T_rpc: y no longer separates x from the return and movement_in is 1',
      payload: payloadPr3Import,
      setup: `SELECT fx.seed_cycle1(6);`,
      check: `${scheduleIII(6)}
${verdict(`${out('rpc')} = 'ok' AND fx.audit_at(6, false) = (SELECT t FROM t_imp) AND fx.audit_at(6, false) < ${movementStamp('rpc')} AND fx.ev(6) = '1 2 m'`,
        'lost movement_in: the old import stamped its flip with the transaction start, before the filing it ran after, as the control predicts',
        `fx.audit(6) || ' ' || fx.ev(6)`)}`,
      expectError: 'lost movement_in: the old import stamped its flip with the transaction start' },

    // ---- iv: AWOL ----
    { name: 'iv. RACE: an awol_notice_sent filing waiting on the import-shaped return answers conflict after the commit: case closed, no movement, the guard stays on_duty',
      setup: `SELECT fx.mk(7, 'awol_confirmed');
INSERT INTO public.awol_cases (employee_id, detachment_id) VALUES (fx.g(7), '${D1}');`,
      check: `${scheduleIV(7)}
${assert(`${out('iv')} = 'ok' AND ${reply('iv')}->>'status' = 'conflict' AND ${reply('iv')}->>'current_status' = 'on_duty'`, 'iv: the notice filing must answer conflict with the returned status')}
${assert(`fx.movements(7) = 0`, 'iv: no movement may be filed')}
${assert(`fx.status(7) = 'on_duty'`, 'iv: the guard must stay on_duty')}
${assert(`(SELECT closed_at IS NOT NULL AND outcome = 'returned' FROM public.awol_cases WHERE employee_id = fx.g(7))`, 'iv: the off-ramp must have closed the case as returned')}`,
      expect: 'pass' },
    { name: 'iv. RACE CONTROL: the stripped RPC files awol_notice_sent against the returned guard (status back in the pipeline, the case already closed)',
      payload: payloadNoLock,
      setup: `SELECT fx.mk(8, 'awol_confirmed');
INSERT INTO public.awol_cases (employee_id, detachment_id) VALUES (fx.g(8), '${D1}');`,
      check: `${scheduleIV(8)}
${verdict(`${out('iv')} = 'ok' AND ${reply('iv')}->>'status' = 'committed' AND fx.status(8) = 'awol_notice_sent'
    AND (SELECT closed_at IS NOT NULL FROM public.awol_cases WHERE employee_id = fx.g(8))`,
        'retry hazard: the stripped filing put a returned guard back to awol_notice_sent with its case closed, as the control predicts',
        `${out('iv')} || ' ' || coalesce(${detail('iv')}, '')`)}`,
      expectError: 'retry hazard: the stripped filing put a returned guard back to awol_notice_sent' },

    // ---- iv-b: the lock wait is bounded ----
    { name: 'iv-b. LOCK TIMEOUT: an RPC waiting on another session\'s guard lock ends in 55P03 about 5 s after it started waiting, nothing written',
      setup: `SELECT fx.seed_cycle1(10);`,
      check: `
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.g(10)));
SELECT fx.send('arm', 'wait', fx.rpc_sql(10, 'on_sick_leave', 'on_duty'));
SELECT fx.wait_blocked('arm', 'holder');
SELECT fx.finish('arm', 'wait');
SELECT fx.exec('holder', 'ROLLBACK');
${assert(`${out('wait')} = '55P03'`, 'iv-b: the waiting RPC must end in 55P03 (lock_not_available)')}
${assert(`${ms('wait')} BETWEEN 4500 AND 20000`, 'iv-b: the wait must have lasted about the 5 s lock_timeout (not instant, not the 8 s statement timeout)')}
${assert(`fx.movements(10) = 2 AND fx.status(10) = 'on_duty' AND fx.audit(10) = ''`, 'iv-b: nothing may be written (only the two fixture movements, no status change)')}`,
      expect: 'pass' },
    { name: 'iv-b. LOCK TIMEOUT CONTROL: without the lock_timeout clause the RPC is still waiting 6.5 s after it started',
      payload: payloadNoTimeout,
      setup: `SELECT fx.seed_cycle1(11);`,
      check: `
${asImport('holder')}
${asAdmin('arm')}
SELECT fx.exec('holder', 'BEGIN');
SELECT fx.call('holder', format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.g(11)));
SELECT fx.send('arm', 'wait', fx.rpc_sql(11, 'on_sick_leave', 'on_duty'));
SELECT fx.wait_blocked('arm', 'holder');
CREATE TEMP TABLE still AS SELECT fx.busy_for('arm', 6500) AS busy;
SELECT fx.exec('holder', 'ROLLBACK');
SELECT fx.finish('arm', 'wait');
${verdict(`(SELECT busy FROM still)`,
        'unbounded wait: the RPC without lock_timeout was still waiting 6.5 s after it was blocked, as the control predicts',
        `${out('wait')} || ' ' || coalesce(${detail('wait')}, '')`)}`,
      expectError: 'unbounded wait: the RPC without lock_timeout was still waiting 6.5 s' },

    // ---- v: THE ORIGINAL WINDOW ----
    { name: 'v. THE ORIGINAL WINDOW: an RPC parked between its INSERT and its UPDATE keeps the guard locked: the import queues behind it, prior = the audit old status, final = the import, stamps admin then import',
      setup: `SELECT fx.seed_on_l1(12);
${barrierSetup(12)}`,
      check: `${scheduleV(12)}
${assert(`${out('rpc')} = 'ok' AND ${reply('rpc')}->>'status' = 'committed' AND ${out('imp')} = 'ok'`, 'v: both sessions must finish ok')}
${assert(`(SELECT prior_status FROM public.guard_movement_reports WHERE id = ${filed('rpc')}) = 'on_sick_leave'`, 'v: the movement must keep the status it replaced as its prior')}
${assert(`fx.audit(12) = 'on_sick_leave>on_vacation_leave/admin on_vacation_leave>on_duty/import'`, 'v: audit ids must run admin then import, each flip from the status the other left')}
${assert(`fx.status(12) = 'on_duty'`, 'v: the guard must end on the import status')}
${assert(`fx.audit_at(12, false) > fx.audit_at(12, true)`, 'v: the import flip must be stamped AFTER the admin flip')}
${assert(`(SELECT prior_status FROM public.guard_movement_reports WHERE guard_id = fx.g(12) AND submitted_by = '00000000-0000-0000-0000-0000000005a5') = 'on_vacation_leave'`, 'v: the import return must name the filed leave as its prior status')}
${assert(`fx.ev(12) ~ '^1 2 '`, 'v: the statistics must count the import return (movement_in 1) and both leaves (movement_out 2)')}`,
      expect: 'pass' },
    { name: 'v. THE ORIGINAL WINDOW CONTROL: the OLD two-step shape (INSERT committed, import between, UPDATE after) lets the admin UPDATE overwrite the import flip and leaves a stale prior',
      setup: `SELECT fx.seed_on_l1(13);`,
      check: `
${beginRun}
${asAdmin('arm')}
${asImport('imp')}
-- the old step 1: the movement row, with the prior the app read (sick leave), committed on its own
SELECT fx.exec('arm', format('INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewer_id, reviewed_at, applied_to_status, prior_status) VALUES (%L, %L, %L, ''on_vacation_leave'', %L, ''acknowledged'', %L, %L, now(), true, ''on_sick_leave'')',
  fx.m(13, 9), fx.g(13), '${D1}', (now() AT TIME ZONE 'Asia/Manila')::date, '${ADMIN}', '${ADMIN}'));
-- the window: the import runs to completion, NOT blocked (nothing holds the guard)
SELECT fx.send('imp', 'imp', fx.import_sql(13, 'on_duty'));
SELECT fx.finish('imp', 'imp');
${assert(`${out('imp')} = 'ok' AND fx.status(13) = 'on_duty'`, 'v control: the import must have flipped the guard inside the window')}
-- the old step 2: the unconditional employees UPDATE
SELECT fx.exec('arm', format('UPDATE public.employees SET status = ''on_vacation_leave'' WHERE id = %L', fx.g(13)));
${endRun}
${verdict(`fx.status(13) = 'on_vacation_leave' AND fx.audit(13) = 'on_sick_leave>on_duty/import on_duty>on_vacation_leave/admin'
    AND (SELECT prior_status FROM public.guard_movement_reports WHERE id = fx.m(13, 9)) = 'on_sick_leave'`,
        'overwritten: the old two-step filing overwrote the import flip and kept a stale prior, as the control predicts',
        `fx.status(13) || ' ' || fx.audit(13)`)}`,
      expectError: 'overwritten: the old two-step filing overwrote the import flip' },

    // ---- vi: THE ACKNOWLEDGE RACE (gm_commit_transition, migration 20261108120200) ----
    { name: 'vi. THE ACKNOWLEDGE RACE: an acknowledge waiting on the import-shaped return of the same guard answers conflict (reason guard_status, the import status) after the commit: movement still pending, no audit row',
      payload: payloadCt,
      setup: `SELECT fx.seed_on_l1(14);
SELECT fx.pending(14, 9, 'on_vacation_leave');`,
      check: `${scheduleVI(14, EXP_VI)}
${assert(`${out('vi')} = 'ok' AND ${reply('vi')}->>'status' = 'conflict' AND ${reply('vi')}->>'reason' = 'guard_status' AND ${reply('vi')}->>'current_status' = 'on_duty' AND ${reply('vi')}->>'current_detachment_id' = '${D1}'`, 'vi: the waiting acknowledge must answer conflict with reason guard_status and the import status')}
${assert(`(SELECT review_status || applied_to_status::text FROM public.guard_movement_reports WHERE id = fx.m(14, 9)) = 'pendingfalse'`, 'vi: the movement must still be pending and unapplied')}
${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 0`, 'vi: no transition-audit row may be written')}
${assert(`fx.status(14) = 'on_duty' AND fx.audit(14) = 'on_sick_leave>on_duty/import'`, 'vi: the guard must stay on_duty with the import flip as its only audit row')}
${assert(`(SELECT proconfig @> ARRAY['lock_timeout=5s', 'search_path=public, pg_temp'] AND NOT prosecdef FROM pg_proc WHERE oid = 'public.gm_commit_transition(jsonb)'::regprocedure)`, 'vi: gm_commit_transition must be INVOKER with lock_timeout and search_path set')}
${assert(`NOT has_function_privilege('anon', 'public.gm_commit_transition(jsonb)', 'EXECUTE') AND has_function_privilege('authenticated', 'public.gm_commit_transition(jsonb)', 'EXECUTE') AND has_function_privilege('service_role', 'public.gm_commit_transition(jsonb)', 'EXECUTE')`, 'vi: grants must be authenticated and service_role only')}`,
      expect: 'pass' },
    { name: 'vi. THE ACKNOWLEDGE RACE CONTROL: the pre-PR-4 function (no lock first, no compare) flips the moved guard and keeps the stale prior L1 although the guard was on_duty when it flipped',
      setup: `SELECT fx.seed_on_l1(15);
SELECT fx.pending(15, 9, 'on_vacation_leave');`,
      check: `${scheduleVI(15, EXP_OLD_CLIENT)}
${verdict(`${out('vi')} = 'ok' AND ${reply('vi')}->>'status' = 'committed'
    AND (SELECT prior_status FROM public.guard_movement_reports WHERE id = fx.m(15, 9)) = 'on_sick_leave'
    AND (SELECT a.old_status FROM public.employees_status_audit a WHERE a.employee_id = fx.g(15) AND a.changed_by IS NOT NULL) = 'on_duty'`,
        'stale prior: the old function stored prior L1 and flipped a guard that was already on_duty, as the control predicts',
        `${out('vi')} || ' ' || coalesce(${detail('vi')}, '')`)}`,
      expectError: 'stale prior: the old function stored prior L1' },

    // ---- vi-b: same status, different detachment ----
    { name: 'vi-b. SAME STATUS, DIFFERENT DETACHMENT: a confirm waiting on an AO-shaped move (detachment only) answers conflict with the new detachment after the commit: movement pending, guard untouched',
      payload: payloadCt,
      setup: `SELECT fx.mk(16, 'on_duty');
SELECT fx.pending(16, 9, 'on_duty_borrowed');`,
      check: `${scheduleVIB(16, EXP_VIB)}
${assert(`(SELECT d FROM moved) = '${D2}'`, 'vi-b: the holder must have moved the guard to D2 inside its open transaction')}
${assert(`${out('vib')} = 'ok' AND ${reply('vib')}->>'status' = 'conflict' AND ${reply('vib')}->>'reason' = 'guard_status' AND ${reply('vib')}->>'current_status' = 'on_duty' AND ${reply('vib')}->>'current_detachment_id' = '${D2}'`, 'vi-b: the waiting confirm must answer conflict with the status unchanged and the NEW detachment')}
${assert(`(SELECT review_status || applied_to_status::text FROM public.guard_movement_reports WHERE id = fx.m(16, 9)) = 'pendingfalse'`, 'vi-b: the movement must still be pending and unapplied')}
${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit) = 0`, 'vi-b: no transition-audit row may be written')}
${assert(`fx.status(16) = 'on_duty' AND fx.det(16) = '${D2}' AND fx.audit(16) = ''`, 'vi-b: the guard must be untouched by the confirm: on_duty at D2, no status flip')}`,
      expect: 'pass' },
    { name: 'vi-b. SAME STATUS, DIFFERENT DETACHMENT CONTROL: with the detachment compare stripped (a status-only compare) the confirm applies and stores A as prior_detachment_id although the guard was at B',
      payload: payloadCtStatusOnly,
      setup: `SELECT fx.mk(17, 'on_duty');
SELECT fx.pending(17, 9, 'on_duty_borrowed');`,
      check: `${scheduleVIB(17, EXP_VIB)}
${verdict(`(SELECT d FROM moved) = '${D2}' AND ${out('vib')} = 'ok' AND ${reply('vib')}->>'status' = 'committed'
    AND (SELECT prior_detachment_id FROM public.guard_movement_reports WHERE id = fx.m(17, 9)) = '${D1}'
    AND fx.status(17) = 'borrowed' AND fx.det(17) = '${D3}'`,
        'stale detachment: the status-only compare stored prior detachment A although the guard was at B, as the control predicts',
        `${out('vib')} || ' ' || coalesce(${detail('vib')}, '')`)}`,
      expectError: 'stale detachment: the status-only compare stored prior detachment A' },

    // ---- vi-c: lock order for reverts ----
    { name: 'vi-c. LOCK ORDER FOR REVERTS: a cancel waiting on a session that holds the guard row holds no movement lock; that session then locks the movement: no deadlock, the cancel commits and restores the guard',
      payload: payloadCt,
      setup: `SELECT fx.mk(18, 'on_vacation_leave');
SELECT fx.mv(18, 1, 'on_vacation_leave', 'on_duty', now() - interval '1 hour');`,
      check: `${scheduleVIC(18, false)}
${assert(`(SELECT r FROM probed) = 'ok'`, 'vi-c: the waiting revert must hold NO movement lock (the NOWAIT probe must succeed)')}
${assert(`${out('rev')} = 'ok' AND ${reply('rev')}->>'status' = 'committed'`, 'vi-c: neither session may see a deadlock; the revert must commit after the holder')}
${assert(`(SELECT review_status FROM public.guard_movement_reports WHERE id = fx.m(18, 1)) = 'cancelled'`, 'vi-c: the movement must be cancelled')}
${assert(`fx.status(18) = 'on_duty' AND fx.det(18) = '${D1}'`, 'vi-c: the guard must be restored to its snapshot')}
${assert(`(SELECT count(*) FROM public.guard_movement_transition_audit WHERE movement_id = fx.m(18, 1)) = 1`, 'vi-c: exactly one transition-audit row')}`,
      expect: 'pass' },
    { name: 'vi-c. LOCK ORDER CONTROL: the pre-PR-4 revert updates the movement BEFORE the guard: the NOWAIT probe fails (55P03) and the holder movement lock closes a cycle (40P01 for one of the two)',
      setup: `SELECT fx.mk(19, 'on_vacation_leave');
SELECT fx.mv(19, 1, 'on_vacation_leave', 'on_duty', now() - interval '1 hour');`,
      check: `${scheduleVIC(19, true)}
${verdict(`(SELECT r FROM probed) = '55P03' AND (${out('rev')} = '40P01' OR ${out('hold')} = '40P01')`,
        'deadlock: the pre-PR-4 revert locked the movement before the guard, so the probe failed and the holder movement lock closed a cycle, as the control predicts',
        `(SELECT r FROM probed) || ' ' || ${out('rev')} || ' ' || ${out('hold')}`)}`,
      expectError: 'deadlock: the pre-PR-4 revert locked the movement before the guard' },
    { name: 'vi-c. LOCK ORDER CONTROL 2: the Rev 2.3 shape (the guard lock only when an expected key is present) still updates a revert movement first: the probe fails and the cycle closes',
      payload: payloadCtLockOnKeys,
      setup: `SELECT fx.mk(20, 'on_vacation_leave');
SELECT fx.mv(20, 1, 'on_vacation_leave', 'on_duty', now() - interval '1 hour');`,
      check: `${scheduleVIC(20, true)}
${verdict(`(SELECT r FROM probed) = '55P03' AND (${out('rev')} = '40P01' OR ${out('hold')} = '40P01')`,
        'deadlock: the lock taken only for apply payloads left the revert holding the movement first, as the control predicts',
        `(SELECT r FROM probed) || ' ' || ${out('rev')} || ' ' || ${out('hold')}`)}`,
      expectError: 'deadlock: the lock taken only for apply payloads left the revert holding the movement first' },
  ],
}
