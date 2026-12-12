// scripts/sql-arms/20261128100100-materialize-store-closed-race.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// PR 3b-1 (#1778, migration 20261128100100_closed_store_request_awol_dmc.sql, plan docs/superpowers/plans/2026-11-11-revert-closed-store-guard.md,
// Rev 4 resolution P1-2 / recheck P2-1): the DISCOVERY-TO-LOOP race of cron_materialize_due_requests(p_emit_store_closed) that one session cannot
// show. The functional proof (reply contract, mixed run, flag off = skip only) is supabase/tests/closed_store_request_materialize.test.sql.
//
// WORLD: the one of 20261108120000-gm-file-movement-race.mjs (imported: stats / AWOL world, the fx helpers, dblink), plus the 3a helper
// gm_closed_store_conflict (sliced out of its migration), is_permanent_out_status, minimal guard_requests / guard_request_audit tables, then the
// migration under test as the payload. HARNESS: the dblink holder / arm pattern (fx.conn / fx.send / fx.wait_blocked / fx.finish); nothing is
// timed by sleeping, every wait is "until blocked" or "until finished", and a race that did not happen fails the arm. RLS is not modelled.
//
//   R1   Session B holds the target store (SELECT ... FOR UPDATE, then an uncommitted termination). Session A runs the cron with
//        p_emit_store_closed = true: discovery reads with p_lock := false and passes (the store still reads as open), the loop's
//        materialize_one_request waits on the helper's FOR SHARE (seen blocked on the detachments row). B commits the termination. A's call then
//        raises EWT02 INSIDE the loop and the handler breadcrumbs + reports 'blocked_store_closed' in the SAME run, for a request whose
//        start_date is today - 3 (the last day of the catch-up window: it could not be deferred to a later run). The other requests in A's run
//        (an open transfer, a due swap-day-off auto-return) still materialize / auto-return. The closed one stays approved with no movement and
//        exactly one breadcrumb; a second run emits nothing for it.
//   R1 CONTROL: the EWT02 handler removed: the same schedule aborts A's whole call with EWT02 (every materialization and auto-return of the
//        run is lost): proves arm R1 bites on the handler.
//   R2   the same race with p_emit_store_closed = false (the old app): A's call completes, the closed request is skipped with NO breadcrumb and
//        NO event (a later run with the flag on still notifies), the other requests still run.
import fs from 'node:fs'
import race from './20261108120000-gm-file-movement-race.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIG = 'supabase/migrations/20261128100100_closed_store_request_awol_dmc.sql'
const MIG_3A = 'supabase/migrations/20261111210000_gm_closed_store_conflict.sql'
const mig = fs.readFileSync(MIG, 'utf8')
const HELPER_SQL = slice(MIG_3A, 'CREATE OR REPLACE FUNCTION public.gm_closed_store_conflict(', 'GRANT EXECUTE ON FUNCTION public.gm_closed_store_conflict(')

// Each mutation must hit exactly once, or a control could silently become the real migration.
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const MIG_NO_EWT02 = mutate(mig, /      WHEN SQLSTATE 'EWT02' THEN\n/, "      WHEN SQLSTATE 'EWT99' THEN\n", 'the EWT02 handler')

const ADMIN = 'a8a8a8a8-0000-4000-8000-0000000000a1'
const D1 = 'd8d8d8d8-0000-4000-8000-000000000001'   // home store of the guards
const D2 = 'd8d8d8d8-0000-4000-8000-000000000002'   // the target that closes
const D3 = 'd8d8d8d8-0000-4000-8000-000000000003'   // an open target
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

const world = `
CREATE OR REPLACE FUNCTION public.is_permanent_out_status(p_status text) RETURNS boolean LANGUAGE sql IMMUTABLE
  AS $$ SELECT p_status IS NOT NULL AND p_status IN ('dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased') $$;
${HELPER_SQL}
CREATE TABLE public.guard_requests (id uuid PRIMARY KEY, request_type text NOT NULL, status text NOT NULL, subject_guard_id uuid NOT NULL,
  detachment_id uuid, admin_assigned_detachment_id uuid, start_date date NOT NULL, end_date date, reason text, approved_by uuid,
  filing_supervisor_id uuid, materialized_movement_id uuid);
CREATE TABLE public.guard_request_audit (id bigserial PRIMARY KEY, request_id uuid NOT NULL, from_status text, to_status text, actor_id uuid,
  actor_role text, reason text);
CREATE FUNCTION fx.rq(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('b8b8b8b8-0000-4000-8000-0000000004' || lpad(n::text, 2, '0'))::uuid $f$;
-- guard n at D1 with an approved request of p_type (start = today + p_days) targeting p_target (transfers)
CREATE FUNCTION fx.mkreq(n int, p_status text, p_type text, p_days int, p_target uuid) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.mk(n, p_status);
  INSERT INTO public.guard_requests (id, request_type, status, subject_guard_id, detachment_id, admin_assigned_detachment_id, start_date, end_date, approved_by, filing_supervisor_id)
  VALUES (fx.rq(n), p_type, 'approved', fx.g(n), '${D1}', p_target, ${TODAY} + p_days, CASE WHEN p_type = 'transfer' THEN NULL ELSE ${TODAY} + p_days + 1 END, '${ADMIN}', '${ADMIN}');
END $f$;
-- the three requests of a run: 1 = closed-target transfer, the OLDEST in the window (today - 3); 2 = open transfer; 3 = due swap-day-off auto-return
CREATE FUNCTION fx.seed_run() RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM fx.mkreq(1, 'on_duty', 'transfer', -3, '${D2}');
  PERFORM fx.mkreq(2, 'on_duty', 'transfer', 0, '${D3}');
  PERFORM fx.mkreq(3, 'swap_day_off', 'swap_day_off', -4, NULL);
END $f$;
CREATE FUNCTION fx.cron_sql(p_emit boolean) RETURNS text LANGUAGE sql AS $f$
  SELECT format('SELECT coalesce(string_agg(out_event || '':'' || out_request_id::text, '','' ORDER BY out_event, out_request_id), '''') FROM public.cron_materialize_due_requests(%L)', p_emit) $f$;
CREATE FUNCTION fx.rq_status(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status || '|' || (materialized_movement_id IS NOT NULL)::text FROM public.guard_requests WHERE id = fx.rq(n) $f$;
CREATE FUNCTION fx.crumbs(n int) RETURNS text LANGUAGE sql AS $f$ SELECT coalesce(string_agg(reason, ' // '), '') FROM public.guard_request_audit WHERE request_id = fx.rq(n) AND reason LIKE 'materialization blocked:%' $f$;
CREATE FUNCTION fx.gstatus(n int) RETURNS text LANGUAGE sql AS $f$ SELECT status || '@' || coalesce(detachment_id::text, '-') FROM public.employees WHERE id = fx.g(n) $f$;
CREATE FUNCTION fx.mv_count(n int) RETURNS int LANGUAGE sql AS $f$ SELECT count(*)::int FROM public.guard_movement_reports WHERE guard_id = fx.g(n) $f$;
`

const as = (label) => `SELECT fx.conn('${label}', NULL);`
const out = (step) => `(SELECT outcome FROM fx.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM fx.out WHERE step = '${step}')`

// B holds the target (FOR UPDATE), A runs the cron and blocks in the loop on the helper's FOR SHARE, B terminates and commits.
const schedule = (emit) => `
${as('a')}
${as('b')}
SELECT fx.exec('b', 'BEGIN');
SELECT fx.call('b', 'SELECT id::text FROM public.detachments WHERE id = ''${D2}'' FOR UPDATE');
SELECT fx.send('a', 'cron', fx.cron_sql(${emit}));
SELECT fx.wait_blocked('a', 'b');
${assert(`fx.waits_on_row('a', 'public.detachments') OR EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity x ON x.pid = l.pid WHERE x.application_name = 'gfm_a' AND l.locktype = 'tuple' AND NOT l.granted)`, 'race did not happen: the cron is not waiting on the target store row (the loop helper FOR SHARE)')}
-- discovery ran before the wait and saw an OPEN store: no breadcrumb yet
${assert(`fx.crumbs(1) = ''`, 'R: discovery must not have breadcrumbed the request (the store still read as open)')}
SELECT fx.call('b', 'UPDATE public.detachments SET status = ''terminated'', end_date = (now() AT TIME ZONE ''Asia/Manila'')::date WHERE id = ''${D2}'' RETURNING id::text');
SELECT fx.exec('b', 'COMMIT');
SELECT fx.finish('a', 'cron');`

const closedMsg = `' // '`

export default {
  fixture: race.fixture,
  template: race.template,
  payload: mig,
  arms: [
    {
      name: 'R1. the store closes between discovery and the loop: A raises EWT02 inside the loop, the handler reports blocked_store_closed in the SAME run (request start today-3); the open transfer and the auto-return in the same run still happen',
      setup: `${world}\nSELECT fx.seed_run();`,
      check: `${schedule('true')}
${assert(`${out('cron')} = 'ok'`, 'R1: the cron call must complete (EWT02 is handled per request)')}
${assert(`${detail('cron')} LIKE '%blocked_store_closed:' || fx.rq(1)::text || '%'`, 'R1: the closed-target request must come back as blocked_store_closed in THIS run')}
${assert(`${detail('cron')} LIKE '%materialized:' || fx.rq(2)::text || '%'`, 'R1: the open transfer in the same run must still materialize')}
${assert(`${detail('cron')} LIKE '%auto_returned:' || fx.rq(3)::text || '%'`, 'R1: the due swap-day-off auto-return in the same run must still happen')}
${assert(`${detail('cron')} NOT LIKE '%materialized:' || fx.rq(1)::text || '%'`, 'R1: the closed-target request must not be reported as materialized')}
${assert(`fx.rq_status(1) = 'approved|false' AND fx.mv_count(1) = 0 AND fx.gstatus(1) = 'on_duty@${D1}'`, 'R1: the refused request stays approved, no movement, the guard untouched')}
${assert(`fx.crumbs(1) = 'materialization blocked: target store closed (gfm det 2, ' || (now() AT TIME ZONE 'Asia/Manila')::date::text || ')'`, 'R1: exactly one breadcrumb naming the store and its end date')}
${assert(`fx.rq_status(2) = 'approved|true' AND fx.gstatus(2) = 'on_duty@${D3}' AND fx.gstatus(3) = 'on_duty@${D1}'`, 'R1: the other requests ended where the run should leave them')}
-- a second run reports nothing for the closed request and keeps the single breadcrumb
CREATE TEMP TABLE second_run AS SELECT fx.call('a', fx.cron_sql(true)) AS r;
${assert(`(SELECT r FROM second_run) NOT LIKE '%' || fx.rq(1)::text || '%'`, 'R1: a second run must emit nothing for the closed request')}
${assert(`fx.crumbs(1) NOT LIKE '%//%' AND fx.crumbs(1) <> ''`, 'R1: still exactly one breadcrumb after the second run')}`,
      expect: 'pass',
    },
    {
      name: 'R1 CONTROL: without the EWT02 handler the same schedule aborts A\'s whole call with EWT02 (nothing of the run is kept)',
      setup: `${world}\nSELECT fx.seed_run();`,
      payload: MIG_NO_EWT02,
      check: `${schedule('true')}
DO $t$ BEGIN
  IF (SELECT outcome FROM fx.out WHERE step = 'cron') = 'EWT02'
     AND (SELECT status FROM public.guard_requests WHERE id = fx.rq(2)) = 'approved'
     AND (SELECT materialized_movement_id FROM public.guard_requests WHERE id = fx.rq(2)) IS NULL THEN
    RAISE EXCEPTION 'run aborted: EWT02 escaped the loop and the open transfer of the same run was lost, as the control predicts';
  END IF;
  RAISE EXCEPTION 'control did not bite: % %', (SELECT outcome FROM fx.out WHERE step = 'cron'), (SELECT detail FROM fx.out WHERE step = 'cron');
END $t$;`,
      expectError: 'run aborted: EWT02 escaped the loop and the open transfer of the same run was lost',
    },
    {
      name: 'R2. the same race with p_emit_store_closed = false (the old app): the call completes, the closed request is skipped with NO breadcrumb and NO event, the other requests still run',
      setup: `${world}\nSELECT fx.seed_run();`,
      check: `${schedule('false')}
${assert(`${out('cron')} = 'ok'`, 'R2: the cron call must complete')}
${assert(`${detail('cron')} NOT LIKE '%' || fx.rq(1)::text || '%'`, 'R2: no event of any kind for the closed-target request')}
${assert(`${detail('cron')} LIKE '%materialized:' || fx.rq(2)::text || '%' AND ${detail('cron')} LIKE '%auto_returned:' || fx.rq(3)::text || '%'`, 'R2: the other requests still materialize and auto-return')}
${assert(`fx.crumbs(1) = '' AND fx.rq_status(1) = 'approved|false' AND fx.mv_count(1) = 0`, 'R2: no breadcrumb (a later run with the flag on still notifies), still approved, no movement')}`,
      expect: 'pass',
    },
  ],
}
