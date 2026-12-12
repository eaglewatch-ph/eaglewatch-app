// scripts/sql-arms/20261206100000-materialize-request-recheck-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Guard Request materialize: the request re-read under its row lock (#2131), the busy-store answer (EWT04) and the per-request catch in the
// nightly loop (#2132); migration 20261206100000_materialize_request_recheck.sql. The functional proof (reply contract, grants, text tripwires)
// is supabase/tests/closed_store_request_materialize.test.sql; this spec holds what one session cannot show: overlapping transactions.
//
// WORLD: the pre-3a world of 20261111210000-closed-store-rollback.mjs (imported) + the 3a migration (gm_closed_store_conflict) + a
// guard_requests / guard_request_audit pair carrying every column the two functions read or write; the payload is the migration. HARNESS: the
// dblink holder / arm pattern of 20261108120000-gm-file-movement-race.mjs (fx.conn / fx.send / fx.wait_blocked / fx.finish): every wait is
// "until blocked" or "until finished", and a race that did not happen fails the arm. Each proof has a CONTROL that runs the SAME check against
// the body this migration replaces (20261128100100) and must fail it, so the arm cannot pass vacuously. RLS is not modelled (the sessions are
// the table owner): row locks and ordering do not depend on it.
//
//   A   #2131: session h holds the guard row FOR UPDATE; the materialize (session w) reads the request approved, then blocks on the guard; h
//       cancels the request and commits -> w raises EWT03; no movement, the guard untouched, the request still cancelled and unlinked.
//   B   #2131: two materialize calls on one approved request (h finishes first and stays uncommitted, w reads the request unmaterialized and
//       queues on the guard) -> w raises EWT03; exactly one movement exists and the request links to it.
//   C   #2132: session h holds the target store of one due transfer FOR UPDATE (an unfinished termination); the nightly run (session c, three
//       due requests, one of them that transfer in the MIDDLE of the loop, plus a blocked breadcrumb and a swap day-off auto-return) ends
//       normally after the 5 s bound: the other two materialize, the transfer stays approved and unmaterialized, the breadcrumb and the
//       auto-return are kept.
//   F   R1-B2: a transfer deferred (held store) in two runs on its last window day gets ONE deferral row (defer_count 2) and ONE informational
//       'materialization deferred:' audit row; the next night, out of the 3-day window, the free store lets it materialize and the deferral
//       row is deleted (item f). Controls: no deferral eligibility, no once-only audit guard, the old pair.
//   G   R2-B1: deferred requests older than the window are applied only while their period is not over (items c, d, e, f): swap day-off at
//       today-5 is expired (ONE 'materialization expired:' row, deferral row gone, guard untouched, a second run adds nothing), at today-4 applied
//       and auto-returned in the same run; consecutive day-off today-6 expired / today-5 applied and returned; vacation leave ended
//       (end_date < today) expired / end_date = today applied; a transfer is applied past the window. Controls: bounds one day wider, no end_date bound.
//   H   trust (item a): a 'materialization deferred:' row planted in guard_request_audit (any active user could insert one until 20261208100000; a
//       historical planted row can still exist) does NOT make an old
//       approved request eligible. Control: an eligibility that reads the audit table (the previous body of this PR) materializes it.
//       (Real-role denial on the deferral table itself: supabase/tests/closed_store_request_materialize.test.sql.)
//   I   R1-F2: session h holds FOR KEY SHARE on the request row (what the FK check of any child insert, e.g. the cron's breadcrumb audit row,
//       keeps until its transaction ends); the materialize (session w) must NOT wait for it: the request re-read is FOR NO KEY UPDATE. Control:
//       the same body with the re-read back to FOR UPDATE blocks behind h.
//   J   R3-B1: session h holds the request's deferral row FOR UPDATE (what the nightly run's stale / expiry DELETE or handler upsert keeps until
//       its run commits); the materialize (session w) already holds the guard and must NOT wait for that row: it completes, the row it could
//       not lock is left, and the cron's next stale pass removes it. Control: the plain `DELETE ... WHERE request_id = r.id` (the previous body
//       of this PR) blocks behind h (it would close the guard -> deferral / deferral -> guard cycle with the cron).
//   D   store busy: the same hold, one materialize_one_request call -> EWT04 after ~5 s, nothing written.
import fs from 'node:fs'
import rollback3a from './20261111210000-closed-store-rollback.mjs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261206100000_materialize_request_recheck.sql'
const MIG_3A = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'
const MIG_OLD = 'supabase/migrations/20261128100100_closed_store_request_awol_dmc.sql'
const mig = fs.readFileSync(MIG, 'utf8')

// the bodies this migration replaces, for the controls
const OLD_MAT = slice(MIG_OLD, 'CREATE OR REPLACE FUNCTION public.materialize_one_request(', "a permanently-out guard raises EWT01.';")
const OLD_CRON = slice(MIG_OLD, 'CREATE FUNCTION public.cron_materialize_due_requests(', "(EWT02, same run).';")
// a mutant of this migration for a control: `from` must occur (so a reworded migration cannot turn the control into a no-op)
const mutate = (text, from, to) => {
  if (!text.includes(from)) throw new Error(`the control mutation target is gone from the migration: ${from}`)
  return text.split(from).join(to)
}
// the previous deferral DELETE of materialize_one_request (a plain keyed DELETE that waits for a locked row), for the J control
const SKIP_DELETE = /  WHERE  ctid = ANY \(ARRAY\([\s\S]*?FOR UPDATE SKIP LOCKED\)\);/
if (!SKIP_DELETE.test(mig)) throw new Error('the skip-locked deferral DELETE is gone from the migration (the J control would be a no-op)')
// (the closing postcondition names the skip-locked text too: the mutant drops that needle so only the lock behaviour differs)
const payloadPlainDelete = mutate(mig.replace(SKIP_DELETE, () => '  WHERE  request_id = r.id;'), ", 'SKIP LOCKED']", ']')
const payloadOldMat = OLD_MAT
const payloadOldBoth = `${OLD_MAT}\n${OLD_CRON}`

const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'
const CLAIMS = JSON.stringify({ sub: ADMIN, role: 'authenticated' })
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const world = `
${rollback3a.arms[0].setup}
${fs.readFileSync(MIG_3A, 'utf8')}
CREATE OR REPLACE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
GRANT EXECUTE ON FUNCTION public.is_permanent_out_status(text) TO authenticated, service_role;
-- the Guard Request tables with every column the two functions read or write; RLS is not modelled
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, request_type text NOT NULL, subject_guard_id uuid NOT NULL, detachment_id uuid,
                                    admin_assigned_detachment_id uuid, start_date date NOT NULL, end_date date, reason text, status text NOT NULL,
                                    approved_by uuid, filing_supervisor_id uuid,
                                    materialized_movement_id uuid REFERENCES public.guard_movement_reports(id) ON DELETE SET NULL);
CREATE TABLE public.guard_request_audit (id bigserial PRIMARY KEY, request_id uuid NOT NULL, from_status text, to_status text, actor_id uuid, actor_role text, reason text);
CREATE FUNCTION fx.rq(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('b9b9b9b9-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
-- request n for guard n: approved by default, starting p_off days from today (PHT)
CREATE FUNCTION fx.rq_mk(n int, p_type text, p_off int, p_target uuid, p_status text DEFAULT 'approved') RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.guard_requests (id, request_type, subject_guard_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, reason, status, approved_by, filing_supervisor_id)
  VALUES (fx.rq(n), p_type, fx.g(n), '${D1}', p_target, ${TODAY} + p_off, ${TODAY} + p_off + 3, 'materialize race fixture', p_status, '${ADMIN}', '${ADMIN}') $f$;
CREATE FUNCTION fx.rq_status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status FROM public.guard_requests WHERE id = fx.rq(n) $f$;
CREATE FUNCTION fx.rq_link(n int) RETURNS uuid LANGUAGE sql AS $f$ SELECT materialized_movement_id FROM public.guard_requests WHERE id = fx.rq(n) $f$;
CREATE FUNCTION fx.rq_audit(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_request_audit WHERE request_id = fx.rq(n) $f$;
CREATE FUNCTION fx.deferred(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_request_audit WHERE request_id = fx.rq(n) AND reason LIKE 'materialization deferred:%' $f$;
CREATE FUNCTION fx.expired(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_request_audit WHERE request_id = fx.rq(n) AND reason = 'materialization expired: period over while deferred' $f$;
-- plpgsql: the table is created by the payload, after this world
CREATE FUNCTION fx.defer_rows(n int) RETURNS int LANGUAGE plpgsql AS $f$
DECLARE v int; BEGIN SELECT count(*)::int INTO v FROM public.guard_request_materialize_deferrals WHERE request_id = fx.rq(n); RETURN v; END $f$;
CREATE FUNCTION fx.defer_count(n int) RETURNS int LANGUAGE plpgsql AS $f$
DECLARE v int; BEGIN SELECT defer_count INTO v FROM public.guard_request_materialize_deferrals WHERE request_id = fx.rq(n); RETURN v; END $f$;
CREATE FUNCTION fx.mat_sql(n int) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT public.materialize_one_request(%L, ''admin'')::text', fx.rq(n)) $f$;
CREATE FUNCTION fx.cron_sql() RETURNS text LANGUAGE sql AS $f$
  SELECT 'SELECT string_agg(out_event || '':'' || out_request_id::text, '','' ORDER BY out_event, out_request_id)::text FROM public.cron_materialize_due_requests(true)' $f$;
CREATE FUNCTION fx.hold_guard_sql(n int) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT id::text FROM public.employees WHERE id = %L FOR UPDATE', fx.g(n)) $f$;
CREATE FUNCTION fx.hold_store_sql(p_id uuid) RETURNS text LANGUAGE sql AS $f$ SELECT format('SELECT id::text FROM public.detachments WHERE id = %L FOR UPDATE', p_id) $f$;
`

const as = (label, claims = CLAIMS) => `SELECT fx.conn('${label}', ${claims === null ? 'NULL' : `'${claims}'`});`
const begin = (label) => `SELECT fx.exec('${label}', 'BEGIN');`
const commit = (label) => `SELECT fx.exec('${label}', 'COMMIT');`
const rollbackTx = (label) => `SELECT fx.exec('${label}', 'ROLLBACK');`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`
const ms = (step) => `(SELECT ms FROM fx.out WHERE step = '${step}')`

// ---- A: cancelled while the materialize waited on the guard -------------------------------------------------------------------------
const checkA = `
${as('h')}
${as('w')}
${begin('h')}
SELECT fx.call('h', fx.hold_guard_sql(1));
SELECT fx.send('w', 'w', fx.mat_sql(1));
SELECT fx.wait_blocked('w', 'h');
SELECT fx.exec('h', 'UPDATE public.guard_requests SET status = ''cancelled'' WHERE id = ''' || fx.rq(1) || '''');
${commit('h')}
SELECT fx.finish('w', 'w');
${assert(`${out('w')} = 'EWT03'`, 'A: a request cancelled while the materialize waited for the guard lock must make it raise EWT03')}
${assert(`fx.movements(1) = 0 AND fx.status(1) = 'on_duty' AND fx.det(1) = '${D1}'`, 'A: nothing may be written: no movement, the guard untouched')}
${assert(`fx.rq_status(1) = 'cancelled' AND fx.rq_link(1) IS NULL AND fx.rq_audit(1) = 0`, 'A: the request stays cancelled, unlinked, with no audit row')}`

// ---- B: two materializes of one request ---------------------------------------------------------------------------------------------
const checkB = `
${as('h')}
${as('w')}
${begin('h')}
CREATE TEMP TABLE first_id AS SELECT fx.call('h', fx.mat_sql(2)) AS id;
SELECT fx.send('w', 'w', fx.mat_sql(2));
SELECT fx.wait_blocked('w', 'h');
${commit('h')}
SELECT fx.finish('w', 'w');
${assert(`${out('w')} = 'EWT03'`, 'B: the second materialize of one request must raise EWT03')}
${assert(`fx.movements(2) = 1`, 'B: exactly one movement may exist')}
${assert(`fx.rq_link(2) = (SELECT id::uuid FROM first_id) AND fx.status(2) = 'on_vacation_leave'`, 'B: the request links to the FIRST movement and the guard is on leave once')}
${assert(`fx.rq_audit(2) = 1`, 'B: exactly one audit row')}`

// ---- C: the nightly run with one request stuck behind a held store -------------------------------------------------------------------
const seedC = `
SELECT fx.mk(10, 'on_duty'); SELECT fx.rq_mk(10, 'vacation_leave', -3, NULL);
SELECT fx.mk(11, 'on_duty'); SELECT fx.rq_mk(11, 'transfer', -2, '${D2}');
SELECT fx.mk(12, 'on_duty'); SELECT fx.rq_mk(12, 'vacation_leave', -1, NULL);
SELECT fx.mk(13, 'swap_day_off'); SELECT fx.rq_mk(13, 'swap_day_off', -4, NULL);
SELECT fx.mk(14, 'dismissed'); SELECT fx.rq_mk(14, 'vacation_leave', -1, NULL);`
const checkC = `
${as('h')}
${as('c', null)}
${begin('h')}
SELECT fx.call('h', fx.hold_store_sql('${D2}'));
SELECT fx.send('c', 'c', fx.cron_sql());
SELECT fx.wait_blocked('c', 'h');
SELECT fx.finish('c', 'c');
${rollbackTx('h')}
${assert(`${out('c')} = 'ok'`, 'C: one busy store must not abort the nightly run (the call must end normally; it ended in the SQLSTATE of the lock timeout)')}
${assert(`${ms('c')} BETWEEN 4000 AND 15000`, 'C: the stuck request must be given up at about the 5 s bound')}
${assert(`${detail('c')} LIKE '%materialized:' || fx.rq(10) || '%' AND ${detail('c')} LIKE '%materialized:' || fx.rq(12) || '%'`, 'C: the other two due requests must materialize in the same run')}
${assert(`${detail('c')} NOT LIKE '%' || fx.rq(11) || '%'`, 'C: the stuck transfer must be neither materialized nor reported')}
${assert(`fx.rq_status(11) = 'approved' AND fx.rq_link(11) IS NULL AND fx.movements(11) = 0 AND fx.det(11) = '${D1}'`, 'C: the stuck transfer stays approved and unmaterialized, the guard untouched')}
${assert(`fx.rq_audit(11) = 1 AND fx.deferred(11) = 1`, 'C: the stuck transfer carries exactly ONE audit row, the deferral breadcrumb (R1-B2)')}
${assert(`fx.defer_rows(11) = 1 AND fx.defer_rows(10) = 0 AND fx.defer_rows(12) = 0`, 'C: only the stuck transfer has a deferral row')}
${assert(`fx.rq_link(10) IS NOT NULL AND fx.rq_link(12) IS NOT NULL AND fx.status(10) = 'on_vacation_leave' AND fx.status(12) = 'on_vacation_leave'`, 'C: the two other requests are materialized and their guards on leave')}
${assert(`${detail('c')} LIKE '%blocked:' || fx.rq(14) || '%' AND fx.rq_audit(14) = 1`, 'C: the blocked breadcrumb written before the loop must survive')}
${assert(`${detail('c')} LIKE '%auto_returned:' || fx.rq(13) || '%' AND fx.status(13) = 'on_duty'`, 'C: the swap day-off auto-return after the loop must survive')}`

// ---- D: the helper's bounded store lock surfaces as EWT04 ----------------------------------------------------------------------------
const checkD = `
${as('h')}
${as('w')}
${begin('h')}
SELECT fx.call('h', fx.hold_store_sql('${D2}'));
SELECT fx.send('w', 'w', fx.mat_sql(3));
SELECT fx.wait_blocked('w', 'h');
SELECT fx.finish('w', 'w');
${rollbackTx('h')}
${assert(`${out('w')} = 'EWT04'`, 'D: a target store still locked after the 5 s bound must surface as EWT04 (busy, retry)')}
${assert(`${ms('w')} BETWEEN 4000 AND 15000`, 'D: it must give up at about 5 s')}
${assert(`fx.movements(3) = 0 AND fx.status(3) = 'on_duty' AND fx.det(3) = '${D1}' AND fx.rq_status(3) = 'approved' AND fx.rq_link(3) IS NULL AND fx.rq_audit(3) = 0`, 'D: nothing may be written')}`

// ---- E: the request re-pointed at another guard while the materialize waited ---------------------------------------------------------
const checkE = `
${as('h')}
${as('w')}
${begin('h')}
SELECT fx.call('h', fx.hold_guard_sql(20));
SELECT fx.send('w', 'w', fx.mat_sql(20));
SELECT fx.wait_blocked('w', 'h');
SELECT fx.exec('h', 'UPDATE public.guard_requests SET subject_guard_id = ''' || fx.g(21) || ''' WHERE id = ''' || fx.rq(20) || '''');
${commit('h')}
SELECT fx.finish('w', 'w');
${assert(`${out('w')} = 'EWT03'`, 'E: a request re-pointed at another guard while the materialize waited must make it raise EWT03')}
${assert(`fx.movements(20) = 0 AND fx.movements(21) = 0 AND fx.status(20) = 'on_duty' AND fx.status(21) = 'on_duty'`, 'E: nothing may be written for either guard')}
${assert(`fx.rq_status(20) = 'approved' AND fx.rq_link(20) IS NULL AND fx.rq_audit(20) = 0`, 'E: the request stays approved, unlinked, with no audit row')}`
const seedE = `SELECT fx.mk(20, 'on_duty'); SELECT fx.mk(21, 'on_duty'); SELECT fx.rq_mk(20, 'vacation_leave', 0, NULL);`

// ---- F: a deferral on the LAST window day is not lost (R1-B2) ------------------------------------------------------------------------
// A transfer whose start_date is today - 3 (the last day the 3-day catch-up window still selects) meets a held target store in TWO nightly
// runs: each ends normally, the request stays approved, and exactly ONE 'materialization deferred:' breadcrumb exists. The next night
// (start_date moved one more day back, out of the window) the store is free: the breadcrumb keeps the request eligible and it materializes.
const seedF = `SELECT fx.mk(30, 'on_duty'); SELECT fx.rq_mk(30, 'transfer', -3, '${D2}');`
const checkF = `
${as('h')}
${as('c1', null)}
${as('c2', null)}
${as('c3', null)}
${begin('h')}
SELECT fx.call('h', fx.hold_store_sql('${D2}'));
SELECT fx.send('c1', 'c1', fx.cron_sql());
SELECT fx.wait_blocked('c1', 'h');
SELECT fx.finish('c1', 'c1');
SELECT fx.send('c2', 'c2', fx.cron_sql());
SELECT fx.wait_blocked('c2', 'h');
SELECT fx.finish('c2', 'c2');
${rollbackTx('h')}
${assert(`${out('c1')} = 'ok' AND ${out('c2')} = 'ok'`, 'F: a busy store must not abort either nightly run')}
${assert(`fx.rq_status(30) = 'approved' AND fx.rq_link(30) IS NULL AND fx.movements(30) = 0 AND fx.det(30) = '${D1}'`, 'F: the deferred transfer stays approved and unmaterialized')}
${assert(`fx.rq_audit(30) = 1 AND fx.deferred(30) = 1`, 'F: exactly ONE deferral breadcrumb after two deferrals, never a second one')}
${assert(`fx.defer_rows(30) = 1 AND fx.defer_count(30) = 2`, 'F: exactly ONE deferral row, counted twice, after two deferrals')}
${assert(`(SELECT reason FROM public.guard_request_audit WHERE request_id = fx.rq(30)) = 'materialization deferred: record busy or request changed (SQLSTATE EWT04)' AND (SELECT actor_role || ':' || from_status || ':' || to_status || ':' || coalesce(actor_id::text, 'null') FROM public.guard_request_audit WHERE request_id = fx.rq(30)) = 'cron:approved:approved:null'`, 'F: the breadcrumb is the constant sentence with the SQLSTATE, written by cron with the request status on both sides')}
-- the next night: start_date is now today - 4, out of the 3-day window, and the store is free
UPDATE public.guard_requests SET start_date = start_date - 1, end_date = end_date - 1 WHERE id = fx.rq(30);
CREATE TEMP TABLE run3 AS SELECT fx.call('c3', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run3) LIKE '%materialized:' || fx.rq(30) || '%' AND fx.rq_link(30) IS NOT NULL AND fx.det(30) = '${D2}'`, 'F: the next run must materialize the deferred request even though its start_date has left the 3-day window')}
${assert(`fx.deferred(30) = 1 AND fx.movements(30) = 1`, 'F: still one breadcrumb, exactly one movement')}
${assert(`fx.defer_rows(30) = 0`, 'F: the deferral row must be deleted when the request materializes')}`

// ---- G: deferred requests past the window are applied only while their period is not over (R2-B1) --------------------------------------
// Seven deferred requests, all older than the 3-day window, the store free: the deferral rows are planted the way the handler leaves them.
const seedG = `
SELECT fx.mk(40, 'on_duty'); SELECT fx.rq_mk(40, 'swap_day_off', -5, NULL);          -- one day past its auto-return window: expired
SELECT fx.mk(41, 'on_duty'); SELECT fx.rq_mk(41, 'swap_day_off', -4, NULL);          -- the oldest applicable day: applied, auto-returned in the same run
SELECT fx.mk(42, 'on_duty'); SELECT fx.rq_mk(42, 'vacation_leave', -10, NULL);       -- end_date = start + 3 = today - 7: the leave is over, expired
SELECT fx.mk(43, 'on_duty'); SELECT fx.rq_mk(43, 'vacation_leave', -10, NULL);
UPDATE public.guard_requests SET end_date = ${TODAY} WHERE id = fx.rq(43);          -- last day is today: still applies
SELECT fx.mk(44, 'on_duty'); SELECT fx.rq_mk(44, 'transfer', -10, '${D2}');          -- transfers never expire
SELECT fx.mk(45, 'on_duty'); SELECT fx.rq_mk(45, 'consecutive_day_off', -5, NULL);   -- oldest applicable day: applied, auto-returned in the same run
SELECT fx.mk(46, 'on_duty'); SELECT fx.rq_mk(46, 'consecutive_day_off', -6, NULL);   -- one day past: expired`
const checkG = `
${as('c', null)}
INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate) SELECT fx.rq(n), 'EWT04' FROM generate_series(40, 46) AS n;
CREATE TEMP TABLE run1 AS SELECT fx.call('c', fx.cron_sql()) AS r;
${assert(`(SELECT r FROM run1) LIKE '%materialized:' || fx.rq(41) || '%' AND fx.movements(41) = 1`, 'G swap: a deferred swap day-off at today-4 must be applied')}
${assert(`(SELECT r FROM run1) LIKE '%auto_returned:' || fx.rq(41) || '%' AND fx.status(41) = 'on_duty'`, 'G swap: ... and auto-returned in the same run')}
${assert(`(SELECT r FROM run1) NOT LIKE '%' || fx.rq(40) || '%' AND fx.movements(40) = 0 AND fx.status(40) = 'on_duty' AND fx.rq_link(40) IS NULL AND fx.rq_status(40) = 'approved'`, 'G swap: a deferred swap day-off at today-5 must NOT be applied (nothing would return it)')}
${assert(`fx.expired(40) = 1 AND fx.rq_audit(40) = 1 AND fx.defer_rows(40) = 0`, 'G swap: ... it gets ONE expired breadcrumb and its deferral row is deleted')}
${assert(`(SELECT r FROM run1) LIKE '%materialized:' || fx.rq(45) || '%' AND (SELECT r FROM run1) LIKE '%auto_returned:' || fx.rq(45) || '%' AND fx.status(45) = 'on_duty' AND fx.movements(45) = 1`, 'G consec: a deferred consecutive day-off at today-5 must be applied and auto-returned in the same run')}
${assert(`(SELECT r FROM run1) NOT LIKE '%' || fx.rq(46) || '%' AND fx.movements(46) = 0 AND fx.status(46) = 'on_duty' AND fx.expired(46) = 1 AND fx.defer_rows(46) = 0`, 'G consec: a deferred consecutive day-off at today-6 must NOT be applied, one expired breadcrumb, deferral row deleted')}
${assert(`(SELECT r FROM run1) NOT LIKE '%' || fx.rq(42) || '%' AND fx.movements(42) = 0 AND fx.status(42) = 'on_duty' AND fx.expired(42) = 1 AND fx.defer_rows(42) = 0`, 'G vacation: a deferred vacation leave that has ended must NOT be applied, one expired breadcrumb, deferral row deleted')}
${assert(`(SELECT r FROM run1) LIKE '%materialized:' || fx.rq(43) || '%' AND fx.status(43) = 'on_vacation_leave' AND fx.movements(43) = 1 AND fx.expired(43) = 0`, 'G vacation: a deferred vacation leave ending today must be applied')}
${assert(`(SELECT r FROM run1) LIKE '%materialized:' || fx.rq(44) || '%' AND fx.det(44) = '${D2}' AND fx.movements(44) = 1`, 'G transfer: a deferred transfer is applied past the window')}
${assert(`fx.defer_rows(41) = 0 AND fx.defer_rows(43) = 0 AND fx.defer_rows(44) = 0 AND fx.defer_rows(45) = 0`, 'G delete: the deferral row must be deleted when the request materializes')}
CREATE TEMP TABLE run2 AS SELECT fx.call('c', fx.cron_sql()) AS r;
${assert(`coalesce((SELECT r FROM run2), '') NOT LIKE '%' || fx.rq(40) || '%' AND coalesce((SELECT r FROM run2), '') NOT LIKE '%' || fx.rq(42) || '%' AND coalesce((SELECT r FROM run2), '') NOT LIKE '%' || fx.rq(46) || '%'`, 'G once: a second run must not report or apply an expired request')}
${assert(`fx.expired(40) = 1 AND fx.expired(42) = 1 AND fx.expired(46) = 1 AND fx.movements(40) + fx.movements(42) + fx.movements(46) = 0`, 'G once: the expired breadcrumb is written once, nothing applied')}`

// ---- H: a planted audit row buys nothing (the trust fix) -----------------------------------------------------------------------------
// guard_request_audit used to have an INSERT policy for every active user (closed by 20261208100000), so a user could write any audit row and a
// historical planted row can still exist. An old approved transfer with a
// 'materialization deferred:' row planted there (no deferral row) must stay out of the window. (Owner session: the world models no RLS; the
// real-role insert is in the pgTAP file.)
const seedH = `SELECT fx.mk(50, 'on_duty'); SELECT fx.rq_mk(50, 'transfer', -10, '${D2}');`
const checkH = `
${as('c', null)}
INSERT INTO public.guard_request_audit (request_id, from_status, to_status, actor_id, actor_role, reason)
VALUES (fx.rq(50), 'approved', 'approved', '${ADMIN}', 'admin', 'materialization deferred: record busy (SQLSTATE EWT04)');
CREATE TEMP TABLE runh AS SELECT fx.call('c', fx.cron_sql()) AS r;
${assert(`coalesce((SELECT r FROM runh), '') NOT LIKE '%' || fx.rq(50) || '%' AND fx.movements(50) = 0 AND fx.rq_link(50) IS NULL AND fx.det(50) = '${D1}'`, 'H: a planted deferral audit row must NOT make an old approved request eligible')}
${assert(`fx.rq_status(50) = 'approved' AND fx.rq_audit(50) = 1 AND fx.defer_rows(50) = 0`, 'H: nothing written for it: still approved, only the planted row, no deferral row')}`

// ---- I: a child insert's FOR KEY SHARE on the request does not block the request re-read (R1-F2) -------------------------------------
const checkI = `
${as('h')}
${as('w')}
${begin('h')}
SELECT fx.call('h', format('SELECT id::text FROM public.guard_requests WHERE id = %L FOR KEY SHARE', fx.rq(60)));
SELECT fx.send('w', 'w', fx.mat_sql(60));
${assert(`NOT fx.busy_for('w', 2000)`, 'I: the materialize must not wait for a FOR KEY SHARE held on the request row')}
SELECT fx.finish('w', 'w');
${rollbackTx('h')}
${assert(`${out('w')} = 'ok' AND fx.movements(60) = 1 AND fx.rq_link(60) IS NOT NULL`, 'I: it materializes the request')}`
const seedI = `SELECT fx.mk(60, 'on_duty'); SELECT fx.rq_mk(60, 'vacation_leave', 0, NULL);`

// ---- J: the deferral DELETE never waits for a row the nightly run holds (R3-B1) -----------------------------------------------------
const checkJ = `
${as('h')}
${as('w')}
${as('c', null)}
INSERT INTO public.guard_request_materialize_deferrals (request_id, last_sqlstate) VALUES (fx.rq(70), 'EWT04');
${begin('h')}
SELECT fx.call('h', format('SELECT request_id::text FROM public.guard_request_materialize_deferrals WHERE request_id = %L FOR UPDATE', fx.rq(70)));
SELECT fx.send('w', 'w', fx.mat_sql(70));
${assert(`NOT fx.busy_for('w', 2000)`, 'J: the materialize (holding the guard) must not wait for the deferral row the nightly run holds')}
SELECT fx.finish('w', 'w');
${commit('h')}
${assert(`${out('w')} = 'ok' AND fx.movements(70) = 1 AND fx.rq_link(70) IS NOT NULL AND fx.status(70) = 'on_vacation_leave'`, 'J: it materializes the request')}
${assert(`fx.defer_rows(70) = 1`, 'J: the deferral row it could not lock is left, not deleted behind the holder')}
CREATE TEMP TABLE runj AS SELECT fx.call('c', fx.cron_sql()) AS r;
${assert(`fx.defer_rows(70) = 0 AND fx.movements(70) = 1`, 'J: the cron stale pass removes the leftover row of the materialized request, and files nothing again')}`
const seedJ = `SELECT fx.mk(70, 'on_duty'); SELECT fx.rq_mk(70, 'vacation_leave', 0, NULL);`

const seedA = `SELECT fx.mk(1, 'on_duty'); SELECT fx.rq_mk(1, 'vacation_leave', 0, NULL);`
const seedB = `SELECT fx.mk(2, 'on_duty'); SELECT fx.rq_mk(2, 'vacation_leave', 0, NULL);`
const seedD = `SELECT fx.mk(3, 'on_duty'); SELECT fx.rq_mk(3, 'transfer', 0, '${D2}');`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: mig,
  arms: [
    { name: 'A. #2131: the request cancelled while the materialize waited for the guard lock -> EWT03, nothing written',
      setup: `${world}\n${seedA}`, check: checkA, expect: 'pass' },
    { name: 'A control: the 20261128100100 body materializes the cancelled request (the arm bites)',
      setup: `${world}\n${seedA}`, payload: payloadOldMat, check: checkA, expectError: 'must make it raise EWT03' },
    { name: 'B. #2131: a second materialize of the same request -> EWT03, exactly one movement',
      setup: `${world}\n${seedB}`, check: checkB, expect: 'pass' },
    { name: 'B control: the 20261128100100 body files a SECOND movement (the arm bites)',
      setup: `${world}\n${seedB}`, payload: payloadOldMat, check: checkB, expectError: 'must raise EWT03' },
    { name: 'C. #2132: one transfer stuck behind a held store -> the run ends normally, the other requests, the breadcrumb and the auto-return are kept, the transfer stays approved',
      setup: `${world}\n${seedC}`, check: checkC, expect: 'pass' },
    { name: 'C control: the 20261128100100 pair aborts the whole run with the lock timeout (the arm bites)',
      setup: `${world}\n${seedC}`, payload: payloadOldBoth, check: checkC, expectError: 'must not abort the nightly run' },
    { name: 'D. store busy: the held target store surfaces as EWT04 after ~5 s, nothing written',
      setup: `${world}\n${seedD}`, check: checkD, expect: 'pass' },
    { name: 'D control: the 20261128100100 body surfaces the raw 55P03 (the arm bites)',
      setup: `${world}\n${seedD}`, payload: payloadOldMat, check: checkD, expectError: 'must surface as EWT04' },
    { name: 'E. a request re-pointed at another guard while the materialize waited -> EWT03, nothing written for either guard',
      setup: `${world}\n${seedE}`, check: checkE, expect: 'pass' },
    { name: 'E control: the 20261128100100 body materializes for the guard it read first (the arm bites)',
      setup: `${world}\n${seedE}`, payload: payloadOldMat, check: checkE, expectError: 'must make it raise EWT03' },
    { name: 'F. R1-B2: a transfer deferred twice on the last window day gets ONE breadcrumb and materializes the next night, out of the window',
      setup: `${world}\n${seedF}`, check: checkF, expect: 'pass' },
    { name: 'F control (window): without the deferral eligibility the request falls out of the window and is never materialized (the arm bites)',
      setup: `${world}\n${seedF}`, payload: mutate(mig, 'WHERE  df.request_id = gr.id', 'WHERE  false AND df.request_id = gr.id'), check: checkF,
      expectError: 'must materialize the deferred request' },
    { name: 'F control (delete): without the deferral row deletion on success the row lingers (the arm bites)',
      setup: `${world}\n${seedF}`, payload: mutate(mig, 'WHERE  d.request_id = r.id', 'WHERE  false AND d.request_id = r.id'), check: checkF,
      expectError: 'must be deleted when the request materializes' },
    { name: 'F control (once): without the NOT EXISTS guard every deferral writes another breadcrumb (the arm bites)',
      setup: `${world}\n${seedF}`, payload: mutate(mig, "AND    a.reason LIKE 'materialization deferred:%'", "AND    a.reason LIKE 'materialization deferred:%' AND false"), check: checkF,
      expectError: 'never a second one' },
    { name: 'F control (before): the 20261128100100 pair aborts the run at the first busy store (the arm bites)',
      setup: `${world}\n${seedF}`, payload: payloadOldBoth, check: checkF, expectError: 'must not abort either nightly run' },
    { name: 'G. R2-B1: deferred requests past the window are applied only while their period is not over; expired ones get ONE breadcrumb, no event, no change; applied ones lose the deferral row',
      setup: `${world}\n${seedG}`, check: checkG, expect: 'pass' },
    { name: 'G control (swap): a swap bound one day wider applies the stuck swap day-off at today-5 (the arm bites)',
      setup: `${world}\n${seedG}`, payload: mutate(mig, 'v_swap_floor     date := v_today - 4;', 'v_swap_floor     date := v_today - 5;'), check: checkG,
      expectError: 'G swap: a deferred swap day-off at today-5 must NOT be applied' },
    { name: 'G control (consec): a consecutive bound one day wider applies the stuck day-off at today-6 (the arm bites)',
      setup: `${world}\n${seedG}`, payload: mutate(mig, 'v_consec_floor   date := v_today - 5;', 'v_consec_floor   date := v_today - 6;'), check: checkG,
      expectError: 'G consec: a deferred consecutive day-off at today-6 must NOT be applied' },
    { name: 'G control (vacation): without the end_date bound the finished leave is applied (the arm bites)',
      setup: `${world}\n${seedG}`, payload: mutate(mig, '(gr.end_date IS NULL OR gr.end_date >= v_today)', 'true'), check: checkG,
      expectError: 'G vacation: a deferred vacation leave that has ended must NOT be applied' },
    { name: 'I. R1-F2: a FOR KEY SHARE on the request (a child insert in flight) does not block the materialize',
      setup: `${world}\n${seedI}`, check: checkI, expect: 'pass' },
    { name: 'I control: with the request re-read back at FOR UPDATE the materialize waits for that lock (the arm bites)',
      setup: `${world}\n${seedI}`, payload: mutate(mig, 'FOR NO KEY UPDATE;', 'FOR UPDATE;'), check: checkI,
      expectError: 'must not wait for a FOR KEY SHARE' },
    { name: 'J. R3-B1: the deferral DELETE skips a row the nightly run holds (the materialize never waits), the cron stale pass removes the leftover',
      setup: `${world}\n${seedJ}`, check: checkJ, expect: 'pass' },
    { name: 'J control: the plain keyed DELETE waits behind the holder of the deferral row (the arm bites)',
      setup: `${world}\n${seedJ}`, payload: payloadPlainDelete, check: checkJ, expectError: 'must not wait for the deferral row' },
    { name: 'H. trust: a deferral audit row planted in the user-writable audit table does not make an old approved request eligible',
      setup: `${world}\n${seedH}`, check: checkH, expect: 'pass' },
    { name: 'H control: an eligibility that reads the audit table (the previous body of this PR) materializes the planted request (the arm bites)',
      setup: `${world}\n${seedH}`, payload: mutate(mig, 'SELECT 1 FROM public.guard_request_materialize_deferrals df', "SELECT 1 FROM public.guard_request_audit df"), check: checkH,
      expectError: 'H: a planted deferral audit row must NOT make' },
  ],
}
