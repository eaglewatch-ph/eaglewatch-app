// scripts/sql-arms/20261111210000-closed-store-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// PR 3a (#1778, migration 20261111210000_gm_closed_store_conflict.sql, plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md
// Design 1/3/4, task A9): the CROSS-SESSION proofs of the closed-store guard. The functional proof (reply contract, truth table, roles under
// RLS) is the pgTAP files'; this spec holds what one session cannot show: the ORDER of overlapping transactions over a guard, a loan and a store.
//
// WORLD: the one of 20261111210000-closed-store-rollback.mjs (itself the 20261108120000-gm-file-movement-race.mjs world with the two pre-3a
// migrations and the live view), plus the REAL termination guard and set_detachment_status (20261007140000: the trigger, the history table
// and the RPC that locks its stores ORDER BY id with FOR UPDATE), then the 3a migration as the payload. HARNESS: the dblink holder / arm
// pattern of the race spec (fx.conn / fx.send / fx.wait_blocked / fx.finish); nothing is timed by sleeping, every wait is "until blocked" or
// "until finished", and a race that did not happen fails the arm. RLS is NOT modelled except in the last two arms (a plain/SA caller of the
// helper), which enable it on detachments only.
//
//   S1   terminate holds the store (uncommitted, set_detachment_status AND a plain admin UPDATE); a revert onto it waits on the helper's
//        FOR SHARE (seen blocked on the detachments row, guard row held, store lock taken BEFORE the movement lock), then returns
//        store_closed with nothing written.
//        CONTROL: the helper without its FOR SHARE: the revert does not wait and restores the guard onto a store that terminates next.
//   S1b  the wait is bounded by the FUNCTION-level lock_timeout (a session SET of 60 s does not beat it): ALTER FUNCTION ... SET
//        lock_timeout = '500ms' (restored, proconfig asserted equal afterwards) -> 55P03 after ~500 ms, nothing written.
//   S2   the revert locks first (uncommitted): the termination waits, then commits on top of the new assignment (the documented limit).
//   S3   Return now (gm_return_borrowed) vs Cancel of the same loan, both orders, open and closed prior store: serial, no 40P01.
//   S4   set_detachment_status over several stores (locks ORDER BY id) vs reverts onto one of them, three schedules (the revert first, the
//        termination first, and a three-session one with reverts onto the LAST and the FIRST store): no failure at all, serial results.
//   S5   gm_commit_transition lock order (guard -> store share -> movement): a flagged revert onto a closed store vs an ordinary transition
//        of the same movement, an ordinary one with an employee patch in both orders, and a three-way with a termination: no 40P01.
//   S7   the RESTORE HALF of the Guard Request revert (Design 13: the TS probes, then transitionStatus calls gm_revert_request_restoring_guard,
//        which calls gm_restore_guard_after_request_revert first; S9 drives the wrapper itself) vs a termination of the home store: probe
//        clean then terminated (committed) before the restore step -> conflict store_closed, guard and movement untouched (through the
//        wrapper the request keeps its status too and the admin gets the store-closed prompt: S9a); the confirm flag honored -> unassigned
//        (NULL store); the termination uncommitted -> the restore waits on the store (guard row held first) then conflicts; the restore
//        first -> the termination waits, commits on top (documented limit). CONTROL: the helper call skipped inside the restore function:
//        the guard is restored onto the closed store.
//   S8   gm_restore_guard_after_request_revert vs gm_return_borrowed on one guard, both orders: employee-first, serial, no 40P01; and the
//        FUNCTION-level lock_timeout of the restore (500 ms via ALTER FUNCTION, restored, proconfig asserted) -> 55P03, nothing written.
//   S9   the WRAPPER gm_revert_request_restoring_guard (R1-B1: the request's status change and the guard restore in ONE transaction; the
//        world gets minimal guard_requests / guard_request_audit tables): (a) a termination of the home store held uncommitted -> the wrapper
//        waits on the store (guard row held first), then refuses with store_closed: the request stays approved, no audit row, nothing
//        written; (b) two concurrent cancels of one request -> the second waits on the guard row, finds the request already cancelled and
//        answers conflict request_state with ITS restore rolled back (it named a different open store: the guard must not carry it), one
//        audit row, no 40P01 / 55P03. CONTROL: the request_state raise replaced by a plain return (no rollback): the loser's restore survives.
//   S6   the helper called by a denied role (RLS on detachments): an active non-admin who is not an SA of the client takes NO lock (an
//        admin UPDATE of the store is not blocked) but still gets the answer; an SA of the store's client (sa_update) DOES take the lock.
import fs from 'node:fs'
import rollback from './20261111210000-closed-store-rollback.mjs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'
const TERM_MIG = 'supabase/migrations/20261007140000_detachment_termination_guard.sql'
const mig = fs.readFileSync(MIG, 'utf8')

const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const PLAIN = 'a8a8a8a8-0000-4000-8000-0000000000b1'
const SA = 'a8a8a8a8-0000-4000-8000-0000000000c1'
const CLIENT = 'c8c8c8c8-0000-4000-8000-000000000001'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const D3 = 'd8d8d8d8-0000-4000-8000-000000000003'
const CLAIMS = (u) => JSON.stringify({ sub: u, role: 'authenticated' })
const HELPER = 'public.gm_closed_store_conflict(text, uuid, text, uuid, boolean)'

// Each mutation must hit exactly once, or a control could silently become the real migration.
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// S7 control: the restore function no longer asks the helper (v_conf stays NULL): the closed-store answer can never come back
const MIG_RESTORE_NO_HELPER = mutate(mig, /\n  v_conf := public\.gm_closed_store_conflict\(v_cur_status, v_cur_det, 'on_duty', v_new_det\);/, '\n  v_conf := NULL;', 'the restore helper call')
// S9 control: the lost-race raise becomes a plain return, so nothing rolls the restore back
const MIG_NO_ROLLBACK = mutate(mig, /RAISE EXCEPTION 'gm_revert_request_restoring_guard: the request is not in the expected state' USING ERRCODE = 'GM001';/,
  "RETURN jsonb_build_object('status', 'conflict', 'reason', 'request_state');", 'the request_state raise')
const MIG_NO_SHARE = mutate(mig, /\n    PERFORM 1 FROM public\.detachments d WHERE d\.id = p_new_det FOR SHARE;[^\n]*/, '', 'the FOR SHARE')

// ---- the world ---------------------------------------------------------------------------------------------------------------------
const world = `
${rollback.arms[0].setup}
-- the real termination guard + set_detachment_status; its policies and trigger read public.is_admin() (the fixture's one admin)
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(auth.uid() = '${ADMIN}'::uuid, false) $$;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS gapless_store_groups boolean NOT NULL DEFAULT false;
${fs.readFileSync(TERM_MIG, 'utf8')}
-- what the 3a functions read and write that the race world lacks
CREATE OR REPLACE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
GRANT EXECUTE ON FUNCTION public.is_permanent_out_status(text) TO authenticated, service_role;
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS returned_at timestamptz;

-- the Guard Request tables the wrapper writes (the columns of its update allowlist, and the audit insert); RLS is not modelled
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, status text NOT NULL, subject_guard_id uuid, approved_at timestamptz, approved_by uuid,
                                    cancelled_at timestamptz, cancelled_by uuid, cancelled_actor_role text);
CREATE TABLE public.guard_request_audit (id bigserial PRIMARY KEY, request_id uuid NOT NULL, from_status text, to_status text, actor_id uuid,
                                         actor_role text, reason text);
CREATE FUNCTION fx.rq(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('b8b8b8b8-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
CREATE FUNCTION fx.rq_status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.guard_requests WHERE id = fx.rq(n) $f$;
CREATE FUNCTION fx.rq_audit(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_request_audit WHERE request_id = fx.rq(n) $f$;
-- the wrapper as transitionStatus sends it for a cancel of an approved request (p_restore_det = the transfer's home store)
CREATE FUNCTION fx.wrap_sql(n int, p_det uuid, p_flag boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_revert_request_restoring_guard(%L, ''approved'', %L::jsonb, %L::jsonb, %L, %L, true, %L)::text',
    fx.rq(n),
    jsonb_build_object('status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', '${ADMIN}'::uuid, 'cancelled_actor_role', 'admin'),
    jsonb_build_object('actor_id', '${ADMIN}'::uuid, 'actor_role', 'admin', 'reason', NULL),
    fx.g(n), p_det, p_flag) $f$;

-- statements the sessions send
CREATE FUNCTION fx.term_sql(p_ids uuid[]) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT changed::text FROM public.set_detachment_status(%L::uuid[], ''terminated'', public.detachment_today_pht())', p_ids::text) $f$;
CREATE FUNCTION fx.term_plain_sql(p_id uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT format('UPDATE public.detachments SET status = ''terminated'', end_date = public.detachment_today_pht() WHERE id = %L RETURNING id::text', p_id) $f$;
-- a revert (cancel of an acknowledged / borrowed movement) restoring p_status at p_det; p_flag = the confirm flag
CREATE FUNCTION fx.revert_plan(n int, k int, p_from text, p_status text, p_det uuid, p_flag boolean) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object(
    'id', fx.m(n, k), 'from', p_from,
    'update', jsonb_build_object('review_status', 'cancelled', 'cancelled_at', now(), 'cancelled_by', '${ADMIN}'::uuid, 'cancel_reason', NULL),
    'employee', jsonb_build_object('id', fx.g(n), 'status', p_status, 'detachment_id', p_det)
                || CASE WHEN p_flag THEN jsonb_build_object('unassign_if_store_closed', true) ELSE '{}'::jsonb END,
    'linked', NULL,
    'audit', jsonb_build_object('from_status', p_from, 'to_status', 'cancelled', 'actor_id', '${ADMIN}'::uuid, 'actor_role', 'admin', 'reason', NULL)) $f$;
-- an ordinary transition of a movement with NO employee patch (acknowledged -> flagged)
CREATE FUNCTION fx.flag_plan(n int, k int) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('id', fx.m(n, k), 'from', 'acknowledged', 'update', jsonb_build_object('review_status', 'flagged'),
    'audit', jsonb_build_object('from_status', 'acknowledged', 'to_status', 'flagged', 'actor_id', '${ADMIN}'::uuid, 'actor_role', 'admin', 'reason', NULL)) $f$;
CREATE FUNCTION fx.revert_sql(n int, k int, p_from text, p_status text, p_det uuid, p_flag boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT fx.ct_sql(fx.revert_plan(n, k, p_from, p_status, p_det, p_flag)) $f$;
CREATE FUNCTION fx.return_sql(n int, k int, p_flag boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_return_borrowed(%L, %L)::text', fx.m(n, k), p_flag) $f$;
-- a guard on loan: borrowed at D3, the loan an unreturned on_duty_borrowed row whose prior store is p_prior
CREATE FUNCTION fx.loan(n int, k int, p_prior uuid) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO public.employees (id, employee_type, guard_code, full_name, status, detachment_id, start_date)
  VALUES (fx.g(n), 'guard', fx.code(n), 'gfm guard ' || n, 'borrowed', '${D3}', '2025-01-01');
  INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at,
                                             applied_to_status, prior_status, prior_detachment_id, notes)
  VALUES (fx.m(n, k), fx.g(n), '${D3}', 'on_duty_borrowed', (now() AT TIME ZONE 'Asia/Manila')::date, 'borrowed', '${ADMIN}', now(), true, 'on_duty', p_prior, 'closed-store race loan');
END $f$;
CREATE FUNCTION fx.mv_status(n int, k int) RETURNS text LANGUAGE sql AS $f$ SELECT review_status FROM public.guard_movement_reports WHERE id = fx.m(n, k) $f$;
CREATE FUNCTION fx.returned(n int, k int) RETURNS boolean LANGUAGE sql AS $f$ SELECT returned_at IS NOT NULL FROM public.guard_movement_reports WHERE id = fx.m(n, k) $f$;
CREATE FUNCTION fx.taudit(n int, k int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_movement_transition_audit WHERE movement_id = fx.m(n, k) $f$;
-- the Guard Request restore (Design 13), the inner function the wrapper calls first: p_restore_det / p_restore_det_given for a transfer, p_unassign_if_store_closed = the confirm flag
CREATE FUNCTION fx.restore_sql(n int, p_det uuid, p_given boolean, p_flag boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT public.gm_restore_guard_after_request_revert(%L, %L, %L, %L)::text', fx.g(n), p_det, p_given, p_flag) $f$;
CREATE FUNCTION fx.store_status(p_id uuid) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.detachments WHERE id = p_id $f$;
`

// the restore half as gm_revert_request_restoring_guard calls it (the TS sends the wrapper, see fx.wrap_sql)
const restoreSql = (n, det, given, flag) => `fx.restore_sql(${n}, ${det ? `'${det}'::uuid` : 'NULL::uuid'}, ${given}, ${flag})`
// the probe step of the TS (p_lock := false), answered for the guard's current status/store and the target store
const probeSql = (curStatus, curDet, newDet) => `format('SELECT public.gm_closed_store_conflict(%L, %L, ''on_duty'', %L, false)::text', '${curStatus}', '${curDet}', '${newDet}')`
const close = (store) => `UPDATE public.detachments SET status = 'terminated', end_date = public.detachment_today_pht() WHERE id = '${store}';`

// ---- session shorthands -------------------------------------------------------------------------------------------------------------
const as = (label, uid = ADMIN) => `SELECT fx.conn('${label}', '${CLAIMS(uid)}');`
const begin = (label) => `SELECT fx.exec('${label}', 'BEGIN');`
const commit = (label) => `SELECT fx.exec('${label}', 'COMMIT');`
const rollbackTx = (label) => `SELECT fx.exec('${label}', 'ROLLBACK');`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const ms = (step) => `(SELECT ms FROM fx.out WHERE step = '${step}')`
const reply = (step) => `(${detail(step)})::jsonb`
const NO_DEADLOCK = (...steps) => steps.map((s) => assert(`${out(s)} IS DISTINCT FROM '40P01' AND ${out(s)} IS DISTINCT FROM '55P03'`, `no session may fail with a deadlock or a lock timeout: ${s}`)).join('\n')
// the arm is blocked on a row of p_rel behind p_holder (proved, not slept)
const blockedOn = (waiter, holder, rel, what) => `SELECT fx.wait_blocked('${waiter}', '${holder}');
${assert(`fx.waits_on_row('${waiter}', '${rel}')`, `race did not happen: ${what}`)}`
// the guard's employees row / a movement row is held by somebody else right now (a NOWAIT probe from a third session says 55P03)
const probe = (label, tbl, id) => `fx.try_lock('${label}', format('SELECT id::text FROM public.${tbl} WHERE id = %L FOR UPDATE NOWAIT', ${id}))`

// ---- S1: terminate holds the store, a revert onto it waits, then store_closed ------------------------------------------------------
// how = 'sds' (set_detachment_status, FOR UPDATE on the store) or 'plain' (a direct admin UPDATE, FOR NO KEY UPDATE)
const scheduleS1 = (n, store, how, sfx, { control = false } = {}) => `
${as(`t${sfx}`)}
${as(`r${sfx}`)}
${as(`p${sfx}`)}
${begin(`t${sfx}`)}
SELECT fx.call('t${sfx}', ${how === 'sds' ? `fx.term_sql(ARRAY['${store}']::uuid[])` : `fx.term_plain_sql('${store}')`});
SELECT fx.send('r${sfx}', 'rev${sfx}', fx.revert_sql(${n}, 1, 'acknowledged', 'on_duty', '${store}', false));
${control
    ? `SELECT fx.finish('r${sfx}', 'rev${sfx}');
${commit(`t${sfx}`)}`
    : `${blockedOn(`r${sfx}`, `t${sfx}`, 'public.detachments', 'the revert is not waiting on the store row of detachments')}
-- the waiting revert already holds the guard row (guard first), and has not touched the movement (the store share lock is taken in step 0b)
CREATE TEMP TABLE gprobe${sfx} AS SELECT ${probe(`p${sfx}`, 'employees', `fx.g(${n})`)} AS r;
CREATE TEMP TABLE mprobe${sfx} AS SELECT ${probe(`p${sfx}`, 'guard_movement_reports', `fx.m(${n}, 1)`)} AS r;
${commit(`t${sfx}`)}
SELECT fx.finish('r${sfx}', 'rev${sfx}');`}`

const checkS1 = (n, store, sfx) => `
${assert(`(SELECT r FROM gprobe${sfx}) = '55P03'`, 'S1: the waiting revert must hold the guard employees row (guard first)')}
${assert(`(SELECT r FROM mprobe${sfx}) = 'ok'`, 'S1: gm_commit_transition takes the store share lock BEFORE the movement lock (A3 order): the waiting revert must hold no movement lock')}
${assert(`${out(`rev${sfx}`)} = 'ok' AND ${reply(`rev${sfx}`)}->>'status' = 'conflict' AND ${reply(`rev${sfx}`)}->>'reason' = 'store_closed' AND ${reply(`rev${sfx}`)}->>'detachment_id' = '${store}'`, 'S1: the revert must answer conflict store_closed for the store that terminated while it waited')}
${assert(`${reply(`rev${sfx}`)}->>'end_date' = public.detachment_today_pht()::text`, 'S1: the reply must carry the end date the termination committed')}
${assert(`fx.store_status('${store}') = 'terminated'`, 'S1: the termination must have committed')}
${assert(`fx.mv_status(${n}, 1) = 'acknowledged' AND fx.taudit(${n}, 1) = 0`, 'S1: the movement must be untouched and no transition-audit row written')}
${assert(`fx.status(${n}) = 'on_duty' AND fx.det(${n}) = '${D1}' AND fx.audit(${n}) = ''`, 'S1: the guard must be untouched')}`

const seedS1 = (n) => `SELECT fx.mk(${n}, 'on_duty'); SELECT fx.mv(${n}, 1, 'assignment_order', 'on_duty', now() - interval '1 hour');`

// a guard on sick leave at D1 (the state a Guard Request approval leaves for the restore to undo) with its materialized movement
const seedRq = (n) => `SELECT fx.mk(${n}, 'on_sick_leave'); SELECT fx.mv(${n}, 1, 'assignment_order', 'on_duty', now() - interval '1 hour');
INSERT INTO public.guard_requests (id, status, subject_guard_id) VALUES (fx.rq(${n}), 'approved', fx.g(${n}));`
const seedR = (n) => `SELECT fx.mk(${n}, 'on_sick_leave'); SELECT fx.mv(${n}, 1, 'assignment_order', 'on_duty', now() - interval '1 hour');`

// ---- S1b: the lock wait is bounded by the FUNCTION-level lock_timeout ---------------------------------------------------------------
const scheduleS1b = (n) => `
CREATE TEMP TABLE cfg0 AS SELECT proconfig::text AS c FROM pg_proc WHERE oid = '${HELPER}'::regprocedure;
${assert(`(SELECT c FROM cfg0) LIKE '%lock_timeout=5s%'`, 'S1b: precondition: the helper carries lock_timeout 5s')}
ALTER FUNCTION ${HELPER} SET lock_timeout = '500ms';
${as('tb')}
${as('rb')}
SELECT fx.exec('rb', 'SET lock_timeout = ''60s''');   -- a session setting; the function-level 500ms (helper) and 5s (writer) must still win
${begin('tb')}
SELECT fx.call('tb', fx.term_sql(ARRAY['${D2}']::uuid[]));
SELECT fx.send('rb', 'revb', fx.revert_sql(${n}, 1, 'acknowledged', 'on_duty', '${D2}', false));
SELECT fx.wait_blocked('rb', 'tb');
SELECT fx.finish('rb', 'revb');
${rollbackTx('tb')}
ALTER FUNCTION ${HELPER} SET lock_timeout = '5s';`

const checkS1b = (n) => `
${assert(`${out('revb')} = '55P03'`, 'S1b: the revert must end in 55P03 (lock_timeout) while the termination still holds the store')}
${assert(`${ms('revb')} BETWEEN 400 AND 4000`, 'S1b: it must give up at the helper function-level 500ms, not at the writer 5s or the session 60s')}
${assert(`(SELECT proconfig::text FROM pg_proc WHERE oid = '${HELPER}'::regprocedure) = (SELECT c FROM cfg0)`, 'S1b: the helper settings must be restored exactly')}
${assert(`fx.store_status('${D2}') = 'operational'`, 'S1b: the termination was rolled back')}
${assert(`fx.mv_status(${n}, 1) = 'acknowledged' AND fx.taudit(${n}, 1) = 0 AND fx.status(${n}) = 'on_duty' AND fx.det(${n}) = '${D1}' AND fx.audit(${n}) = ''`, 'S1b: nothing may be written by the timed-out revert')}`

// ---- S2: the revert locks first, the termination waits and commits on top ------------------------------------------------------------
const scheduleS2 = (n) => `
${as('r2')}
${as('t2')}
${begin('r2')}
SELECT fx.call('r2', fx.revert_sql(${n}, 1, 'acknowledged', 'on_duty', '${D2}', false));
SELECT fx.send('t2', 'term2', fx.term_sql(ARRAY['${D2}']::uuid[]));
${blockedOn('t2', 'r2', 'public.detachments', 'the termination is not waiting on the store row held by the revert FOR SHARE')}
${commit('r2')}
SELECT fx.finish('t2', 'term2');`

const checkS2 = (n) => `
${assert(`${out('term2')} = 'ok'`, 'S2: the termination must commit after the revert')}
${assert(`fx.store_status('${D2}') = 'terminated'`, 'S2: the store must be terminated')}
${assert(`fx.mv_status(${n}, 1) = 'cancelled' AND fx.status(${n}) = 'on_duty' AND fx.det(${n}) = '${D2}'`, 'S2: the documented limit: the guard stays on the store the termination committed on top of')}`

// ---- S3: Return now vs Cancel of the same loan -------------------------------------------------------------------------------------
// first = 'return' | 'cancel': who holds the guard (uncommitted) while the other waits on the guard row
const scheduleS3 = (n, first, sfx) => {
  const ret = `fx.return_sql(${n}, 1, false)`
  const can = `fx.revert_sql(${n}, 1, 'borrowed', 'on_duty', (SELECT prior_detachment_id FROM public.guard_movement_reports WHERE id = fx.m(${n}, 1)), false)`
  const [hold, wait] = first === 'return' ? [ret, can] : [can, ret]
  return `
${as(`h${sfx}`)}
${as(`w${sfx}`)}
${begin(`h${sfx}`)}
CREATE TEMP TABLE hold${sfx} AS SELECT fx.call('h${sfx}', ${hold}) AS r;
SELECT fx.send('w${sfx}', 'w${sfx}', ${wait});
${blockedOn(`w${sfx}`, `h${sfx}`, 'public.employees', 'the second session is not waiting on the guard row of employees')}
${commit(`h${sfx}`)}
SELECT fx.finish('w${sfx}', 'w${sfx}');
${NO_DEADLOCK(`w${sfx}`)}`
}
const loanSeed = (n, prior) => `SELECT fx.loan(${n}, 1, ${prior ? `'${prior}'` : 'NULL'});`

// ---- S4: set_detachment_status over several stores (locks ORDER BY id) vs reverts ------------------------------------------------------
const ALL = `ARRAY['${D1}','${D2}','${D3}']::uuid[]`

// ---- S6: the helper called by a denied role ------------------------------------------------------------------------------------------
const rlsWorld = `
CREATE OR REPLACE FUNCTION public.sa_supervised_client_ids() RETURNS SETOF uuid LANGUAGE sql STABLE
  AS $$ SELECT '${CLIENT}'::uuid WHERE auth.uid() = '${SA}'::uuid $$;
GRANT EXECUTE ON FUNCTION public.sa_supervised_client_ids() TO authenticated;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
GRANT SELECT, UPDATE ON public.detachments TO authenticated;
DROP POLICY IF EXISTS d_read ON public.detachments; DROP POLICY IF EXISTS d_admin_upd ON public.detachments; DROP POLICY IF EXISTS d_sa_upd ON public.detachments;
ALTER TABLE public.detachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY d_read ON public.detachments FOR SELECT TO authenticated USING (public.is_active_user());
CREATE POLICY d_admin_upd ON public.detachments FOR UPDATE TO authenticated
  USING (public.is_active_user() AND public.is_admin_tier()) WITH CHECK (public.is_active_user() AND public.is_admin_tier());
CREATE POLICY d_sa_upd ON public.detachments FOR UPDATE TO authenticated
  USING (public.is_active_user() AND client_id IN (SELECT public.sa_supervised_client_ids()))
  WITH CHECK (public.is_active_user() AND client_id IN (SELECT public.sa_supervised_client_ids()));
${close(D2)}`

// the caller (role authenticated, claims uid) asks the helper about the closed D2 inside an open transaction; an admin then UPDATEs that store
const scheduleS6 = (uid, sfx) => `
${as(`c${sfx}`, uid)}
${as(`a${sfx}`)}
SELECT fx.exec('c${sfx}', 'SET ROLE authenticated');
SELECT fx.exec('a${sfx}', 'SET ROLE authenticated');
${begin(`c${sfx}`)}
CREATE TEMP TABLE ans${sfx} AS SELECT fx.call('c${sfx}', format('SELECT public.gm_closed_store_conflict(''on_duty'', NULL, ''on_duty'', %L)::text', '${D2}')) AS r;
${assert(`(SELECT r FROM ans${sfx})::jsonb->>'detachment_id' = '${D2}'`, 'S6: the caller must get the answer (the store is terminated), lock or no lock')}
SELECT fx.send('a${sfx}', 'adm${sfx}', format('UPDATE public.detachments SET city = ''Other City'' WHERE id = %L RETURNING id::text', '${D2}'));`

// ---- the arms ------------------------------------------------------------------------------------------------------------------------
export default {
  fixture: race.fixture,
  template: race.template,
  payload: mig,
  arms: [
    {
      name: 'S1. terminate first: a revert onto the store waits on the FOR SHARE (guard held, no movement lock), then answers store_closed, nothing written (set_detachment_status AND a plain UPDATE)',
      setup: `${world}\n${seedS1(1)}\n${seedS1(2)}`,
      check: `${scheduleS1(1, D2, 'sds', 'a')}
${checkS1(1, D2, 'a')}
${scheduleS1(2, D3, 'plain', 'b')}
${checkS1(2, D3, 'b')}`,
      expect: 'pass',
    },
    {
      name: 'S1 CONTROL: without the helper FOR SHARE the revert does not wait and restores the guard onto a store that terminates right after',
      setup: `${world}\n${seedS1(3)}`,
      payload: MIG_NO_SHARE,
      check: `${scheduleS1(3, D3, 'plain', 'c', { control: true })}
DO $t$ BEGIN
  IF (SELECT outcome FROM fx.out WHERE step = 'revc') = 'ok' AND ((SELECT detail FROM fx.out WHERE step = 'revc')::jsonb)->>'status' = 'committed'
     AND fx.det(3) = '${D3}' AND fx.store_status('${D3}') = 'terminated' THEN
    RAISE EXCEPTION 'restored onto closed: the revert committed the guard onto a store that terminated, as the control predicts';
  END IF;
  RAISE EXCEPTION 'control did not bite: % %', (SELECT outcome FROM fx.out WHERE step = 'revc'), (SELECT detail FROM fx.out WHERE step = 'revc');
END $t$;`,
      expectError: 'restored onto closed: the revert committed the guard onto a store that terminated',
    },
    {
      name: 'S1b. the wait is bounded by the FUNCTION-level lock_timeout: 500ms (ALTER FUNCTION, restored) beats a 60 s session setting; 55P03, nothing written, settings back to 5s',
      setup: `${world}\n${seedS1(4)}`,
      check: `${scheduleS1b(4)}\n${checkS1b(4)}`,
      expect: 'pass',
    },
    {
      name: 'S2. revert first: the termination waits on the revert, then commits on top of the new assignment (the documented limit)',
      setup: `${world}\n${seedS1(5)}`,
      check: `${scheduleS2(5)}\n${checkS2(5)}`,
      expect: 'pass',
    },
    {
      name: 'S3a. Return now first, then Cancel of the same loan (prior store open): serial, the cancel commits after the return, no 40P01',
      setup: `${world}\n${loanSeed(6, D1)}`,
      check: `${scheduleS3(6, 'return', 'a')}
${assert(`(SELECT r FROM holda)::jsonb->>'status' = 'returned'`, 'S3a: the return must have committed first')}
${assert(`${reply('wa')}->>'status' = 'committed'`, 'S3a: the cancel must commit after the return')}
${assert(`fx.status(6) = 'on_duty' AND fx.det(6) = '${D1}' AND fx.mv_status(6, 1) = 'cancelled' AND fx.returned(6, 1) AND fx.taudit(6, 1) = 1`, 'S3a: serial result: on duty at the prior store, loan returned then cancelled')}`,
      expect: 'pass',
    },
    {
      name: 'S3b. Cancel first, then Return now (prior store open): the return answers not_borrowed, no 40P01',
      setup: `${world}\n${loanSeed(7, D1)}`,
      check: `${scheduleS3(7, 'cancel', 'b')}
${assert(`(SELECT r FROM holdb)::jsonb->>'status' = 'committed'`, 'S3b: the cancel must have committed first')}
${assert(`${reply('wb')}->>'status' = 'not_borrowed'`, 'S3b: the return must find the loan cancelled')}
${assert(`fx.status(7) = 'on_duty' AND fx.det(7) = '${D1}' AND fx.mv_status(7, 1) = 'cancelled' AND NOT fx.returned(7, 1) AND fx.taudit(7, 1) = 1`, 'S3b: serial result: cancelled, never marked returned')}`,
      expect: 'pass',
    },
    {
      name: 'S3c. Return now first, then Cancel, prior store CLOSED: both answer store_closed, nothing written, no 40P01',
      setup: `${world}\n${close(D2)}\n${loanSeed(8, D2)}`,
      check: `${scheduleS3(8, 'return', 'c')}
${assert(`(SELECT r FROM holdc)::jsonb->>'reason' = 'store_closed' AND ${reply('wc')}->>'reason' = 'store_closed'`, 'S3c: both must answer store_closed')}
${assert(`fx.status(8) = 'borrowed' AND fx.det(8) = '${D3}' AND fx.mv_status(8, 1) = 'borrowed' AND NOT fx.returned(8, 1) AND fx.taudit(8, 1) = 0 AND fx.audit(8) = ''`, 'S3c: nothing may be written')}`,
      expect: 'pass',
    },
    {
      name: 'S3d. Cancel first, then Return now, prior store CLOSED: both answer store_closed, nothing written, no 40P01',
      setup: `${world}\n${close(D2)}\n${loanSeed(9, D2)}`,
      check: `${scheduleS3(9, 'cancel', 'd')}
${assert(`(SELECT r FROM holdd)::jsonb->>'reason' = 'store_closed' AND ${reply('wd')}->>'reason' = 'store_closed'`, 'S3d: both must answer store_closed')}
${assert(`fx.status(9) = 'borrowed' AND fx.det(9) = '${D3}' AND fx.mv_status(9, 1) = 'borrowed' AND NOT fx.returned(9, 1) AND fx.taudit(9, 1) = 0 AND fx.audit(9) = ''`, 'S3d: nothing may be written')}`,
      expect: 'pass',
    },
    {
      name: 'S4a. a revert onto D2 locks first: set_detachment_status over D1, D2, D3 (locked ORDER BY id) waits on it at D2, then terminates all three; the guard stays (documented limit); no failure',
      setup: `${world}\n${seedS1(10)}`,
      check: `${as('r4a')}
${as('t4a')}
${begin('r4a')}
SELECT fx.call('r4a', fx.revert_sql(10, 1, 'acknowledged', 'on_duty', '${D2}', false));
SELECT fx.send('t4a', 'term4a', fx.term_sql(${ALL}));
${blockedOn('t4a', 'r4a', 'public.detachments', 'the bulk termination is not waiting on the store row held by the revert')}
${commit('r4a')}
SELECT fx.finish('t4a', 'term4a');
${NO_DEADLOCK('term4a')}
${assert(`${out('term4a')} = 'ok' AND fx.store_status('${D1}') = 'terminated' AND fx.store_status('${D2}') = 'terminated' AND fx.store_status('${D3}') = 'terminated'`, 'S4a: the bulk termination must commit all three stores')}
${assert(`fx.mv_status(10, 1) = 'cancelled' AND fx.det(10) = '${D2}' AND fx.status(10) = 'on_duty'`, 'S4a: the revert committed before the termination')}`,
      expect: 'pass',
    },
    {
      name: 'S4b. the bulk termination locks first: a revert onto D2 waits on it, then answers store_closed with nothing written; no failure',
      setup: `${world}\n${seedS1(11)}`,
      check: `${as('t4b')}
${as('r4b')}
${begin('t4b')}
SELECT fx.call('t4b', fx.term_sql(${ALL}));
SELECT fx.send('r4b', 'rev4b', fx.revert_sql(11, 1, 'acknowledged', 'on_duty', '${D2}', false));
${blockedOn('r4b', 't4b', 'public.detachments', 'the revert is not waiting on the store row held by the bulk termination')}
${commit('t4b')}
SELECT fx.finish('r4b', 'rev4b');
${NO_DEADLOCK('rev4b')}
${assert(`${reply('rev4b')}->>'reason' = 'store_closed' AND ${reply('rev4b')}->>'detachment_id' = '${D2}'`, 'S4b: the revert must answer store_closed')}
${assert(`fx.mv_status(11, 1) = 'acknowledged' AND fx.taudit(11, 1) = 0 AND fx.det(11) = '${D1}' AND fx.audit(11) = ''`, 'S4b: nothing may be written')}`,
      expect: 'pass',
    },
    {
      name: 'S4c. three sessions: a revert onto the LAST store (D3) holds its share, the bulk termination holds D1 and D2 and waits at D3, a revert onto the FIRST store (D1) waits at D1: no cycle, serial results',
      setup: `${world}\n${seedS1(12)}\n${seedS1(13)}\nUPDATE public.employees SET detachment_id = '${D3}' WHERE id = fx.g(13);`,
      check: `${as('r1')}
${as('t4c')}
${as('r2')}
${begin('r1')}
SELECT fx.call('r1', fx.revert_sql(12, 1, 'acknowledged', 'on_duty', '${D3}', false));
SELECT fx.send('t4c', 'term4c', fx.term_sql(${ALL}));
SELECT fx.wait_blocked('t4c', 'r1');
SELECT fx.send('r2', 'rev4c2', fx.revert_sql(13, 1, 'acknowledged', 'on_duty', '${D1}', false));
${blockedOn('r2', 't4c', 'public.detachments', 'the revert onto D1 is not waiting on the store row held by the bulk termination')}
${commit('r1')}
SELECT fx.finish('t4c', 'term4c');
SELECT fx.finish('r2', 'rev4c2');
${NO_DEADLOCK('term4c', 'rev4c2')}
${assert(`${out('term4c')} = 'ok' AND fx.store_status('${D1}') = 'terminated' AND fx.store_status('${D3}') = 'terminated'`, 'S4c: the bulk termination must commit')}
${assert(`fx.mv_status(12, 1) = 'cancelled' AND fx.det(12) = '${D3}'`, 'S4c: the first revert committed before the termination')}
${assert(`${reply('rev4c2')}->>'reason' = 'store_closed' AND ${reply('rev4c2')}->>'detachment_id' = '${D1}' AND fx.mv_status(13, 1) = 'acknowledged' AND fx.det(13) = '${D3}' AND fx.taudit(13, 1) = 0`, 'S4c: the revert onto D1 must be refused after the termination, nothing written')}`,
      expect: 'pass',
    },
    {
      name: 'S5a. lock order: a flagged revert onto a closed store waits on the movement lock of an ordinary transition (no employee patch), then answers a bare conflict, nothing written, no 40P01',
      setup: `${world}\n${close(D2)}\n${seedS1(14)}`,
      check: `${as('h5a')}
${as('x5a')}
${begin('h5a')}
SELECT fx.call('h5a', fx.ct_sql(fx.flag_plan(14, 1)));
SELECT fx.send('x5a', 'x5a', fx.revert_sql(14, 1, 'acknowledged', 'on_duty', '${D2}', true));
${blockedOn('x5a', 'h5a', 'public.guard_movement_reports', 'the revert is not waiting on the movement row')}
${commit('h5a')}
SELECT fx.finish('x5a', 'x5a');
${NO_DEADLOCK('x5a')}
${assert(`${reply('x5a')}->>'status' = 'conflict' AND ${reply('x5a')}->>'reason' IS NULL`, 'S5a: the revert must lose to the committed flag with a bare conflict')}
${assert(`fx.mv_status(14, 1) = 'flagged' AND fx.taudit(14, 1) = 1 AND fx.status(14) = 'on_duty' AND fx.det(14) = '${D1}' AND fx.audit(14) = ''`, 'S5a: only the flag is written; the guard keeps its store')}`,
      expect: 'pass',
    },
    {
      name: 'S5b. lock order: an ordinary revert (with an employee patch) holds the guard, a revert onto a closed store waits on the guard row, then answers store_closed; no 40P01',
      setup: `${world}\n${close(D2)}\n${seedS1(15)}\nSELECT fx.mv(15, 2, 'assignment_order', 'on_duty', now() - interval '2 hours');`,
      check: `${as('h5b')}
${as('x5b')}
${begin('h5b')}
SELECT fx.call('h5b', fx.revert_sql(15, 2, 'acknowledged', 'on_duty', '${D1}', false));
SELECT fx.send('x5b', 'x5b', fx.revert_sql(15, 1, 'acknowledged', 'on_duty', '${D2}', false));
${blockedOn('x5b', 'h5b', 'public.employees', 'the revert is not waiting on the guard row')}
${commit('h5b')}
SELECT fx.finish('x5b', 'x5b');
${NO_DEADLOCK('x5b')}
${assert(`${reply('x5b')}->>'reason' = 'store_closed' AND fx.mv_status(15, 1) = 'acknowledged' AND fx.mv_status(15, 2) = 'cancelled' AND fx.det(15) = '${D1}' AND fx.taudit(15, 1) = 0 AND fx.taudit(15, 2) = 1`, 'S5b: serial: the ordinary revert committed, the closed-store one was refused')}`,
      expect: 'pass',
    },
    {
      name: 'S5c. lock order, reversed: the closed-store revert holds the guard (refused, transaction open), an ordinary revert waits on the guard row, then commits; no 40P01',
      setup: `${world}\n${close(D2)}\n${seedS1(16)}\nSELECT fx.mv(16, 2, 'assignment_order', 'on_duty', now() - interval '2 hours');`,
      check: `${as('h5c')}
${as('y5c')}
${begin('h5c')}
CREATE TEMP TABLE hold5c AS SELECT fx.call('h5c', fx.revert_sql(16, 1, 'acknowledged', 'on_duty', '${D2}', false)) AS r;
SELECT fx.send('y5c', 'y5c', fx.revert_sql(16, 2, 'acknowledged', 'on_duty', '${D1}', false));
${blockedOn('y5c', 'h5c', 'public.employees', 'the ordinary revert is not waiting on the guard row')}
${commit('h5c')}
SELECT fx.finish('y5c', 'y5c');
${NO_DEADLOCK('y5c')}
${assert(`(SELECT r FROM hold5c)::jsonb->>'reason' = 'store_closed' AND ${reply('y5c')}->>'status' = 'committed'`, 'S5c: the closed-store revert is refused, the ordinary one commits')}
${assert(`fx.mv_status(16, 1) = 'acknowledged' AND fx.mv_status(16, 2) = 'cancelled' AND fx.det(16) = '${D1}' AND fx.taudit(16, 1) = 0 AND fx.taudit(16, 2) = 1`, 'S5c: serial result')}`,
      expect: 'pass',
    },
    {
      name: 'S5d. three-way: a termination holds D3, a confirmed (flagged) revert onto D3 waits on the store holding the guard, an ordinary revert waits on the guard: all commit in order, no 40P01',
      setup: `${world}\n${seedS1(17)}\nSELECT fx.mv(17, 2, 'assignment_order', 'on_duty', now() - interval '2 hours');`,
      check: `${as('t5d')}
${as('x5d')}
${as('y5d')}
${begin('t5d')}
SELECT fx.call('t5d', fx.term_sql(ARRAY['${D3}']::uuid[]));
SELECT fx.send('x5d', 'x5d', fx.revert_sql(17, 1, 'acknowledged', 'on_duty', '${D3}', true));
${blockedOn('x5d', 't5d', 'public.detachments', 'the confirmed revert is not waiting on the store row')}
SELECT fx.send('y5d', 'y5d', fx.revert_sql(17, 2, 'acknowledged', 'on_duty', '${D1}', false));
${blockedOn('y5d', 'x5d', 'public.employees', 'the ordinary revert is not waiting on the guard row held by the confirmed revert')}
${commit('t5d')}
SELECT fx.finish('x5d', 'x5d');
SELECT fx.finish('y5d', 'y5d');
${NO_DEADLOCK('x5d', 'y5d')}
${assert(`${reply('x5d')}->>'status' = 'committed' AND ${reply('x5d')}->>'store_closed_unassigned' = '${D3}' AND ${reply('y5d')}->>'status' = 'committed'`, 'S5d: the confirmed revert commits unassigned, then the ordinary one commits')}
${assert(`fx.mv_status(17, 1) = 'cancelled' AND fx.mv_status(17, 2) = 'cancelled' AND fx.det(17) = '${D1}' AND fx.status(17) = 'on_duty' AND fx.taudit(17, 1) = 1 AND fx.taudit(17, 2) = 1`, 'S5d: serial result: both movements cancelled, the guard ends at the ordinary revert store')}`,
      expect: 'pass',
    },
    {
      name: 'S7a. Guard Request restore, probe clean then the home store terminates (committed) before the restore step: conflict store_closed, guard and movement untouched (through the wrapper: S9a)',
      setup: `${world}\n${seedR(18)}\n${seedR(19)}\nUPDATE public.employees SET detachment_id = '${D2}' WHERE id = fx.g(19);`,
      check: `${as('pa')}
${as('ta')}
${as('ra')}
-- transfer request (n=18): the guard is at D1, the requester's home store D2 is open: the probe is clean
CREATE TEMP TABLE pr18 AS SELECT fx.call('pa', ${probeSql('on_sick_leave', D1, D2)}) AS r;
${assert(`(SELECT r FROM pr18) IS NULL`, 'S7a: precondition: the no-lock probe is clean while D2 is open')}
SELECT fx.call('ta', fx.term_sql(ARRAY['${D2}']::uuid[]));
SELECT fx.send('ra', 'rst18', ${restoreSql(18, D2, true, false)});
SELECT fx.finish('ra', 'rst18');
${NO_DEADLOCK('rst18')}
${assert(`${out('rst18')} = 'ok' AND ${reply('rst18')}->>'status' = 'conflict' AND ${reply('rst18')}->>'reason' = 'store_closed' AND ${reply('rst18')}->>'detachment_id' = '${D2}' AND ${reply('rst18')}->>'end_date' = public.detachment_today_pht()::text`, 'S7a: the restore must answer conflict store_closed for D2 (the wrapper passes it on with nothing written, S9a)')}
${assert(`fx.status(18) = 'on_sick_leave' AND fx.det(18) = '${D1}' AND fx.audit(18) = '' AND fx.det(18) IS DISTINCT FROM '${D2}'`, 'S7a: the guard stays where they are (never moved onto the closed store), nothing written')}
${assert(`fx.mv_status(18, 1) = 'acknowledged' AND fx.taudit(18, 1) = 0`, 'S7a: the materialized movement is untouched (the TS only deletes it after a restored reply): nothing silently lost')}
-- non-transfer request (n=19): the guard keeps their own store, now terminated; that is not a NEW placement, so the restore commits (the A10 anomaly lists them)
SELECT fx.send('ra', 'rst19', ${restoreSql(19, null, false, false)});
SELECT fx.finish('ra', 'rst19');
${assert(`${out('rst19')} = 'ok' AND ${reply('rst19')}->>'status' = 'restored' AND ${reply('rst19')}->>'store_closed_unassigned' IS NULL`, 'S7a: a non-transfer restore keeps the guard own store: it is restored, no conflict')}
${assert(`fx.status(19) = 'on_duty' AND fx.det(19) = '${D2}'`, 'S7a: status restored, store unchanged')}`,
      expect: 'pass',
    },
    {
      name: 'S7b. the confirm flag honored after the home store terminated: restored, store NULL, store_closed_unassigned = the closed store (the TS then reports restoredWithoutStore)',
      setup: `${world}\n${seedR(20)}`,
      check: `${as('ta')}
${as('rb')}
SELECT fx.call('ta', fx.term_sql(ARRAY['${D2}']::uuid[]));
SELECT fx.send('rb', 'rst20', ${restoreSql(20, D2, true, true)});
SELECT fx.finish('rb', 'rst20');
${assert(`${out('rst20')} = 'ok' AND ${reply('rst20')}->>'status' = 'restored' AND ${reply('rst20')}->>'store_closed_unassigned' = '${D2}'`, 'S7b: the confirmed restore must report the closed store it took the guard off')}
${assert(`fx.status(20) = 'on_duty' AND fx.det(20) IS NULL`, 'S7b: restored on duty with NO store, never on the closed one')}`,
      expect: 'pass',
    },
    {
      name: 'S7c. the termination of the home store is uncommitted when the restore runs: the restore (guard row held first) waits on the store, then answers store_closed; nothing written',
      setup: `${world}\n${seedR(22)}`,
      check: `${as('tc')}
${as('rc')}
${as('pc')}
${begin('tc')}
SELECT fx.call('tc', fx.term_sql(ARRAY['${D2}']::uuid[]));
SELECT fx.send('rc', 'rst22', ${restoreSql(22, D2, true, false)});
${blockedOn('rc', 'tc', 'public.detachments', 'the restore is not waiting on the store row held by the termination')}
CREATE TEMP TABLE gprobe22 AS SELECT ${probe('pc', 'employees', 'fx.g(22)')} AS r;
${commit('tc')}
SELECT fx.finish('rc', 'rst22');
${NO_DEADLOCK('rst22')}
${assert(`(SELECT r FROM gprobe22) = '55P03'`, 'S7c: the waiting restore must hold the guard row (guard first, then the store)')}
${assert(`${reply('rst22')}->>'status' = 'conflict' AND ${reply('rst22')}->>'reason' = 'store_closed' AND ${reply('rst22')}->>'detachment_id' = '${D2}'`, 'S7c: the restore must answer store_closed after the termination commits')}
${assert(`fx.status(22) = 'on_sick_leave' AND fx.det(22) = '${D1}' AND fx.audit(22) = '' AND fx.mv_status(22, 1) = 'acknowledged'`, 'S7c: nothing written')}`,
      expect: 'pass',
    },
    {
      name: 'S7d. the restore locks first (uncommitted): the termination of the home store waits on it, then commits on top of the restored assignment (the documented limit)',
      setup: `${world}\n${seedR(21)}`,
      check: `${as('rd')}
${as('td')}
${begin('rd')}
CREATE TEMP TABLE hold21 AS SELECT fx.call('rd', ${restoreSql(21, D2, true, false)}) AS r;
SELECT fx.send('td', 'term21', fx.term_sql(ARRAY['${D2}']::uuid[]));
${blockedOn('td', 'rd', 'public.detachments', 'the termination is not waiting on the store row held FOR SHARE by the restore')}
${commit('rd')}
SELECT fx.finish('td', 'term21');
${NO_DEADLOCK('term21')}
${assert(`(SELECT r FROM hold21)::jsonb->>'status' = 'restored' AND ${out('term21')} = 'ok'`, 'S7d: the restore commits, then the termination')}
${assert(`fx.store_status('${D2}') = 'terminated' AND fx.status(21) = 'on_duty' AND fx.det(21) = '${D2}'`, 'S7d: the documented limit: the guard stays on the store the termination committed on top of')}`,
      expect: 'pass',
    },
    {
      name: 'S7 CONTROL: with the helper call skipped inside gm_restore_guard_after_request_revert the restore puts the guard onto the closed store (S7a bites)',
      setup: `${world}\n${seedR(26)}`,
      payload: MIG_RESTORE_NO_HELPER,
      check: `${as('ta')}
${as('rx')}
SELECT fx.call('ta', fx.term_sql(ARRAY['${D2}']::uuid[]));
SELECT fx.send('rx', 'rst26', ${restoreSql(26, D2, true, false)});
SELECT fx.finish('rx', 'rst26');
DO $t$ BEGIN
  IF (SELECT outcome FROM fx.out WHERE step = 'rst26') = 'ok' AND ((SELECT detail FROM fx.out WHERE step = 'rst26')::jsonb)->>'status' = 'restored'
     AND fx.det(26) = '${D2}' AND fx.store_status('${D2}') = 'terminated' THEN
    RAISE EXCEPTION 'S7a would fail: the restore committed the guard onto a closed store, as the control predicts';
  END IF;
  RAISE EXCEPTION 'control did not bite: % %', (SELECT outcome FROM fx.out WHERE step = 'rst26'), (SELECT detail FROM fx.out WHERE step = 'rst26');
END $t$;`,
      expectError: 'S7a would fail: the restore committed the guard onto a closed store',
    },
    {
      name: 'S8a. restore first (uncommitted), Return now waits on the guard row: serial, the return answers not_borrowed (the guard is no longer borrowed), no 40P01 / 55P03',
      setup: `${world}\n${loanSeed(23, D1)}`,
      check: `${as('h8a')}
${as('w8a')}
${begin('h8a')}
CREATE TEMP TABLE hold8a AS SELECT fx.call('h8a', ${restoreSql(23, null, false, false)}) AS r;
SELECT fx.send('w8a', 'ret8a', fx.return_sql(23, 1, false));
${blockedOn('w8a', 'h8a', 'public.employees', 'the return is not waiting on the guard row held by the restore')}
${commit('h8a')}
SELECT fx.finish('w8a', 'ret8a');
${NO_DEADLOCK('ret8a')}
${assert(`(SELECT r FROM hold8a)::jsonb->>'status' = 'restored' AND ${reply('ret8a')}->>'status' = 'not_borrowed'`, 'S8a: restore first, then the return finds the guard no longer borrowed')}
${assert(`fx.status(23) = 'on_duty' AND fx.det(23) = '${D3}' AND NOT fx.returned(23, 1) AND fx.taudit(23, 1) = 0`, 'S8a: serial result: the loan is never marked returned by the second writer')}`,
      expect: 'pass',
    },
    {
      name: 'S8b. Return now first (uncommitted), the restore waits on the guard row: serial, both commit, the guard ends on duty at the prior store, no 40P01 / 55P03',
      setup: `${world}\n${loanSeed(24, D1)}`,
      check: `${as('h8b')}
${as('w8b')}
${begin('h8b')}
CREATE TEMP TABLE hold8b AS SELECT fx.call('h8b', fx.return_sql(24, 1, false)) AS r;
SELECT fx.send('w8b', 'rst8b', ${restoreSql(24, null, false, false)});
${blockedOn('w8b', 'h8b', 'public.employees', 'the restore is not waiting on the guard row held by the return')}
${commit('h8b')}
SELECT fx.finish('w8b', 'rst8b');
${NO_DEADLOCK('rst8b')}
${assert(`(SELECT r FROM hold8b)::jsonb->>'status' = 'returned' AND ${reply('rst8b')}->>'status' = 'restored'`, 'S8b: the return commits, then the restore')}
${assert(`fx.status(24) = 'on_duty' AND fx.det(24) = '${D1}' AND fx.returned(24, 1)`, 'S8b: serial result: on duty at the loan prior store, loan returned')}`,
      expect: 'pass',
    },
    {
      name: 'S8c. the restore waits on a held guard row past its FUNCTION-level lock_timeout (500ms via ALTER FUNCTION, restored): 55P03, nothing written, proconfig back to 5s',
      setup: `${world}\n${loanSeed(25, D1)}`,
      check: `CREATE TEMP TABLE cfg8 AS SELECT proconfig::text AS c FROM pg_proc WHERE oid = 'public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)'::regprocedure;
${assert(`(SELECT c FROM cfg8) LIKE '%lock_timeout=5s%'`, 'S8c: precondition: the restore carries lock_timeout 5s')}
ALTER FUNCTION public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean) SET lock_timeout = '500ms';
${as('h8c')}
${as('w8c')}
SELECT fx.exec('w8c', 'SET lock_timeout = ''60s''');   -- a session setting: the function-level 500ms must still win
${begin('h8c')}
SELECT fx.call('h8c', fx.return_sql(25, 1, false));
SELECT fx.send('w8c', 'rst8c', ${restoreSql(25, null, false, false)});
SELECT fx.wait_blocked('w8c', 'h8c');
SELECT fx.finish('w8c', 'rst8c');
${rollbackTx('h8c')}
ALTER FUNCTION public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean) SET lock_timeout = '5s';
${assert(`${out('rst8c')} = '55P03'`, 'S8c: the restore must end in 55P03 while the return holds the guard')}
${assert(`${ms('rst8c')} BETWEEN 400 AND 4000`, 'S8c: it must give up at the function-level 500ms, not the 5s default or the 60 s session setting')}
${assert(`(SELECT proconfig::text FROM pg_proc WHERE oid = 'public.gm_restore_guard_after_request_revert(uuid, uuid, boolean, boolean)'::regprocedure) = (SELECT c FROM cfg8)`, 'S8c: the restore settings must be restored exactly')}
${assert(`fx.status(25) = 'borrowed' AND fx.det(25) = '${D3}' AND NOT fx.returned(25, 1) AND fx.audit(25) = ''`, 'S8c: nothing committed by either session')}`,
      expect: 'pass',
    },
    {
      name: 'S9a. the wrapper vs a termination of the home store held uncommitted: it waits on the store (guard row held first), then refuses with store_closed; the request stays approved, no audit row, guard untouched',
      setup: `${world}\n${seedRq(30)}`,
      check: `${as('t9a')}
${as('w9a')}
${as('p9a')}
${begin('t9a')}
SELECT fx.call('t9a', fx.term_sql(ARRAY['${D2}']::uuid[]));
SELECT fx.send('w9a', 'wrap30', fx.wrap_sql(30, '${D2}', false));
${blockedOn('w9a', 't9a', 'public.detachments', 'the wrapper is not waiting on the store row held by the termination')}
CREATE TEMP TABLE gprobe9a AS SELECT ${probe('p9a', 'employees', 'fx.g(30)')} AS r;
${commit('t9a')}
SELECT fx.finish('w9a', 'wrap30');
${NO_DEADLOCK('wrap30')}
${assert(`(SELECT r FROM gprobe9a) = '55P03'`, 'S9a: the waiting wrapper must hold the guard row (guard first, then the store)')}
${assert(`${out('wrap30')} = 'ok' AND ${reply('wrap30')}->>'status' = 'conflict' AND ${reply('wrap30')}->>'reason' = 'store_closed' AND ${reply('wrap30')}->>'detachment_id' = '${D2}'`, 'S9a: the wrapper must answer store_closed for the store that terminated while it waited')}
${assert(`fx.rq_status(30) = 'approved' AND fx.rq_audit(30) = 0`, 'S9a: the request must keep its status and get no audit row (the admin can retry after the prompt)')}
${assert(`fx.status(30) = 'on_sick_leave' AND fx.det(30) = '${D1}' AND fx.audit(30) = '' AND fx.mv_status(30, 1) = 'acknowledged'`, 'S9a: the guard and the movement are untouched')}`,
      expect: 'pass',
    },
    {
      name: 'S9b. two concurrent cancels of one approved request: the second waits on the guard row, finds the request cancelled and answers request_state with its restore rolled back; one audit row, no 40P01 / 55P03',
      setup: `${world}\n${seedRq(31)}`,
      check: `${as('a9b')}
${as('b9b')}
${begin('a9b')}
CREATE TEMP TABLE hold9b AS SELECT fx.call('a9b', fx.wrap_sql(31, '${D2}', false)) AS r;
-- the loser names ANOTHER open store (D3): were its restore to survive the lost race, the guard would end on D3
SELECT fx.send('b9b', 'wrap31b', fx.wrap_sql(31, '${D3}', false));
${blockedOn('b9b', 'a9b', 'public.employees', 'the second cancel is not waiting on the guard row held by the first')}
${commit('a9b')}
SELECT fx.finish('b9b', 'wrap31b');
${NO_DEADLOCK('wrap31b')}
${assert(`(SELECT r FROM hold9b)::jsonb->>'status' = 'restored'`, 'S9b: the first cancel commits its restore')}
${assert(`${out('wrap31b')} = 'ok' AND ${reply('wrap31b')}->>'status' = 'conflict' AND ${reply('wrap31b')}->>'reason' = 'request_state'`, 'S9b: the second cancel must answer conflict request_state (the request already left approved)')}
${assert(`fx.rq_status(31) = 'cancelled' AND fx.rq_audit(31) = 1`, 'S9b: exactly one commit: cancelled once, one audit row')}
${assert(`fx.status(31) = 'on_duty' AND fx.det(31) = '${D2}'`, 'S9b: the loser restore was rolled back: the guard carries the winner store (D2), never the loser one (D3)')}`,
      expect: 'pass',
    },
    {
      name: 'S9 CONTROL: the request_state raise replaced by a plain return: the losing cancel leaves its restore behind (S9b bites)',
      setup: `${world}\n${seedRq(32)}`,
      payload: MIG_NO_ROLLBACK,
      check: `${as('a9c')}
${as('b9c')}
${begin('a9c')}
CREATE TEMP TABLE hold9c AS SELECT fx.call('a9c', fx.wrap_sql(32, '${D2}', false)) AS r;
SELECT fx.send('b9c', 'wrap32b', fx.wrap_sql(32, '${D3}', false));
${blockedOn('b9c', 'a9c', 'public.employees', 'the second cancel is not waiting on the guard row held by the first')}
${commit('a9c')}
SELECT fx.finish('b9c', 'wrap32b');
DO $t$ BEGIN
  IF fx.det(32) = '${D3}' AND fx.rq_audit(32) = 1 THEN
    RAISE EXCEPTION 'S9b would fail: the losing cancel left its restore behind, as the control predicts';
  END IF;
  RAISE EXCEPTION 'control did not bite: det % audit %', fx.det(32), fx.rq_audit(32);
END $t$;`,
      expectError: 'S9b would fail: the losing cancel left its restore behind',
    },
    {
      name: 'S6a. the helper called by an active non-admin who is NOT an SA of the client: answers, takes NO lock (an admin UPDATE of the store is not blocked)',
      setup: `${world}\n${rlsWorld}`,
      check: `${scheduleS6(PLAIN, 'p')}
${assert(`NOT fx.busy_for('ap', 3000)`, 'S6a: the admin UPDATE must not wait for the plain caller (a denied FOR SHARE locks nothing under RLS)')}
SELECT fx.finish('ap', 'admp');
${commit('cp')}
${assert(`${out('admp')} = 'ok'`, 'S6a: the admin UPDATE must have committed')}`,
      expect: 'pass',
    },
    {
      name: 'S6b. the helper called by an SA of the store client (sa_update policy): answers AND takes the lock (an admin UPDATE of the store waits until the SA transaction ends)',
      setup: `${world}\n${rlsWorld}`,
      check: `${scheduleS6(SA, 's')}
${blockedOn('as', 'cs', 'public.detachments', 'the admin UPDATE is not waiting on the share lock of the SA caller')}
${commit('cs')}
SELECT fx.finish('as', 'adms');
${assert(`${out('adms')} = 'ok'`, 'S6b: the admin UPDATE must commit once the SA transaction ended')}`,
      expect: 'pass',
    },
  ],
}
