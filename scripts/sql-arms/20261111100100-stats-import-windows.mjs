// scripts/sql-arms/20261111100100-stats-import-windows.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Migration B of PR gamma (20261111100100, plan docs/brainstorms/2026-11-10-stats-correctness-plan.md, sql-arms bullet): the CROSS-SESSION and
// SCHEDULE proofs. The functional proof (grants, setter refusals, spread, conservation, both window shapes, tie-break, linked rows, loan
// returns) is supabase/tests/deployment_stats_export_day_windows.test.sql and deployment_stats_loan_returns.test.sql; this spec holds what one
// pgTAP transaction cannot show.
//
// HARNESS (the dblink holder / arm pattern of 20261108120000-gm-file-movement-race.mjs). The check session opens dblink sessions ('holder', 'a',
// 'b'), drives them in a fixed order and judges only COMMITTED state. Nothing is timed by sleeping: every wait is "until blocked"
// (pg_blocking_pids) or "until finished", bounded, and a race that did not happen fails the arm ("race did not happen"). The functions are the REAL
// bodies replayed from the migrations (the world as production is before B: the stats spread, the awol-date import, 20261105120000 and the
// import's files-returns migration, on the fixture of 20261031120200 as 20261105120200 extends it), then migration B itself.
// The overlap is made deterministic by a TEST-LOCAL trigger: AFTER DELETE ON deployment_stat_daily (statement level) waits on an advisory
// "barrier" the holder owns, i.e. a compute call parks AFTER its DELETE and BEFORE its INSERT.
//
//   i    ADVISORY LOCK. holder owns the barrier; session a calls compute_deployment_stats(D) and parks at the barrier (seen in pg_locks); session
//        b calls it too and is seen waiting on a's per-day lock; the holder commits -> both complete, serially, no 23505, one set of rows.
//        CONTROL: the compute body without the lock line: b passes its (empty) DELETE and parks at the barrier too; released, whichever commits
//        second fails with 23505 (duplicate key deployment_stat_daily_pkey).
//   i-b  LOCK TIMEOUT. holder owns the day's advisory lock; a compute call waits and fails with 55P03 about 5 s later (a recorded failure, not a
//        hang), the day keeps its previous rows. CONTROL: the compute without its lock_timeout clause is still waiting after 6.5 s.
//   ii   GROUPING. Codex's cross-run schedule: the 4 Nov run (sheet of 3 Nov) closed as stale, the 5 Nov retry (same sheet) ok, then the late
//        reinstating finish of the 4 Nov run -> ONE window 28 Oct - 3 Nov, no window starting after it ends, every event counted once over 7 days.
//        CONTROL: a Rev 1 MUTANT of v2 (windows grouped by run day, ending on coalesce(covered_through, run_day)) produces the empty
//        4 Nov - 3 Nov window (v1 itself ignores export days, so it is not the control).
//   iv   SETTER vs FINISH (R1-B1). run 930041 is open; the holder finishes it OK in an uncommitted transaction; session a calls
//        set_roster_import_export_day on it and is seen blocked behind the holder; the holder commits -> the setter refuses the now-settled run (22023)
//        and covered_through stays NULL. CONTROL: the setter without its FOR UPDATE and without the settled predicate on its UPDATE passes its check on
//        the old snapshot, waits on the UPDATE and then rewrites covered_through of the finished run. CONTROL 2: only the lock removed - the UPDATE's own
//        settled predicate (re-evaluated after the wait) still refuses it.
//   iii  CANCELLATION. compute(D) under a short statement_timeout parks at the barrier after its DELETE and is cancelled (57014): the day keeps
//        its previous rows (the delete is rolled back with the statement) and the next call succeeds.
import fs from 'node:fs'
import rb from './20261105120200-stats-import-returns-rollback.mjs'
import { assert } from './lib/kit.mjs'

const MIGB_FILE = 'supabase/migrations/20261111100100_stats_import_windows_loans.sql'
const MIGB = fs.readFileSync(MIGB_FILE, 'utf8')
// the world as production is before B (SPREAD, the awol-date import, PR 3's files-returns migrations)
const WORLD_MIGS = [
  'supabase/migrations/20261103140000_deployment_stats_import_spread.sql',
  'supabase/migrations/20261103140100_reseed_awol_date_movements.sql',
  'supabase/migrations/20261105120000_stats_import_files_returns.sql',
  'supabase/migrations/20261105120100_reseed_files_returns.sql',
].map((f) => fs.readFileSync(f, 'utf8')).join('\n')

// Each mutation must hit exactly once, or a control could silently become the real migration (a vacuous control).
function mutate(sql, re, to, what) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${what}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
// The whole `CREATE OR REPLACE FUNCTION ...` statement of a migration (attribute lines and both dollar-quote tags included).
function fnStmt(sql, header) {
  const a = sql.indexOf(header)
  if (a < 0 || sql.indexOf(header, a + 1) !== -1) throw new Error(`fnStmt: ${header} not found exactly once`)
  const close = '\n$$;\n'
  const b = sql.indexOf(close, a)
  if (b < 0) throw new Error(`fnStmt: closing tag of ${header} not found`)
  return sql.slice(a, b + close.length)
}
const COMPUTE_HEAD = 'CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date)'
const V2_HEAD = 'CREATE OR REPLACE FUNCTION public._deployment_stat_import_windows_v2()'
const SETTER_HEAD = 'CREATE OR REPLACE FUNCTION public.set_roster_import_export_day(p_run_id bigint, p_export_day date)'
const SETTER = fnStmt(MIGB, SETTER_HEAD)
const COMPUTE = fnStmt(MIGB, COMPUTE_HEAD)
const V2 = fnStmt(MIGB, V2_HEAD)

// control for arm i: compute without its advisory lock line (the 20261105120000 body took none)
const COMPUTE_NO_LOCK = mutate(COMPUTE, /\n  PERFORM pg_advisory_xact_lock\(hashtextextended\('compute_deployment_stats:' \|\| p_date, 0\)\);/, '', 'the advisory lock line')
// control for arm i-b: no lock_timeout clause (the connection default, none here, applies)
const COMPUTE_NO_TIMEOUT = mutate(COMPUTE, /\nSET lock_timeout = '5s'/, '', 'the lock_timeout clause')
// control for arm ii: Rev 1 of the plan. Windows GROUPED BY RUN DAY, each ending on its own coalesce(covered_through, run_day), the next one starting the day
// after the previous window's end. A retry of the same sheet on a later run day then starts after its own end: an empty window.
let V2_REV1 = V2
const rev1 = (re, to, what) => { V2_REV1 = mutate(V2_REV1, re, to, what) }
rev1(/SELECT public\._import_run_window_key\(r\.run_id\) AS window_end,/, 'SELECT coalesce(r.covered_through, r.run_day) AS window_end,', 'the span key')
rev1(/WHERE x\.window_end IS NOT NULL/, 'WHERE x.run_day IS NOT NULL', 'the span filter')
rev1(/ELSE public\._import_run_window_key\(m\.run_id\) END,/,
  'ELSE (SELECT coalesce(r.covered_through, r.run_day) FROM public.roster_import_runs r WHERE r.run_id = m.run_id) END,', 'the linked provenance key')
rev1(/SELECT d\.window_end, min\(d\.run_day\) AS first_run_day, max\(d\.run_day\) AS run_day\n      FROM days d\n     GROUP BY d\.window_end/,
  'SELECT max(d.window_end) AS window_end, min(d.run_day) AS first_run_day, d.run_day AS run_day\n      FROM days d\n     GROUP BY d.run_day', 'the grouping')
V2_REV1 = V2_REV1.split('lag(g.window_end) OVER (ORDER BY g.window_end)').join('lag(g.window_end) OVER (ORDER BY g.run_day)')
if (V2_REV1.split('ORDER BY g.run_day)').length !== 3) throw new Error('control "the window order": expected exactly two lag() sites')
rev1(/LEFT JOIN spans s ON s\.window_end = w\.window_end/, 'LEFT JOIN spans s ON s.run_day = w.run_day', 'the span join')

// controls for arm iv: the setter as it was before R1-B1 (no row lock, no settled predicate on the UPDATE), and with only the lock removed
const SETTER_NO_LOCK = mutate(SETTER, /\n     FOR UPDATE;/, ';', 'the FOR UPDATE')
const SETTER_NO_LOCK_NO_PREDICATE = mutate(SETTER_NO_LOCK,
  / AND NOT \(ok AND finished_at IS NOT NULL\);\n  IF NOT FOUND THEN[^\n]*\n    RAISE EXCEPTION[^\n]*\n  END IF;/, ';', 'the settled predicate and its NOT FOUND branch')

const CLIENT = 'c9c9c9c9-0000-4000-8000-000000000001'
const D1 = 'd9d9d9d9-0000-4000-8000-000000000001'
const BARRIER_KEY = 11110100
const DAY = '2026-10-20'          // the day the compute arms recompute (after the zero floor, so a quiet day writes rows)

// ---- the world just before B, built once (the runner copies it for every arm) --------------------------------------------------------
const template = `
-- The throwaway database has no planner statistics, so every statistics expansion is costed above jit_above_cost and JIT-compiled; these
-- arms prove logic, not speed (the sibling 20261105120200 does the same).
SET jit = off;
INSERT INTO public.clients (id, name) VALUES ('${CLIENT}', 'sw client');
INSERT INTO public.detachments (id, name, area, city, client_id, start_date) VALUES ('${D1}', 'sw det', 'NCR', 'Pgtap City', '${CLIENT}', '2025-01-01');
${WORLD_MIGS}
-- the loan stamp compute's section 1e reads since B (hunk d); the sibling fixture does not model it
ALTER TABLE public.guard_movement_reports ADD COLUMN returned_at timestamptz;
-- Every fixture writes its movement-audit entries itself or needs none: the trigger would stamp now() on all of them.
ALTER TABLE public.guard_movement_reports DISABLE TRIGGER trg_guard_movement_audit;
-- Mimic Supabase: functions created in public are born executable by every API role; the migrations' REVOKEs must undo it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

CREATE EXTENSION dblink;
CREATE SCHEMA sw;
CREATE TABLE sw.sent (step text PRIMARY KEY, t0 timestamptz NOT NULL);
CREATE TABLE sw.out (step text PRIMARY KEY, outcome text NOT NULL, detail text, ms numeric);

CREATE FUNCTION sw.g(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c9c9c9c9-0000-4000-8000-0000000002' || lpad(n::text, 2, '0'))::uuid $f$;
CREATE FUNCTION sw.m(n int) RETURNS uuid LANGUAGE sql IMMUTABLE AS $f$ SELECT ('c9c9c9c9-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid $f$;
CREATE FUNCTION sw.mk(n int) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.employees (id, employee_type, guard_code, full_name, status, detachment_id, start_date)
  VALUES (sw.g(n), 'guard', 'SW' || n, 'sw guard ' || n, 'on_duty', '${D1}', '2025-01-01') $f$;
-- an import out-movement (system actor + prefix): the recorder trigger links it to the run whose span contains created_at
CREATE FUNCTION sw.imp(n int, guard int, mtype text, created timestamptz) RETURNS void LANGUAGE sql AS $f$
  INSERT INTO public.guard_movement_reports (id, guard_id, detachment_id, movement_type, effective_date, review_status, submitted_by, reviewed_at, prior_status, notes, created_at)
  VALUES (sw.m(n), sw.g(guard), '${D1}', mtype, (created AT TIME ZONE 'Asia/Manila')::date, 'acknowledged',
          '00000000-0000-0000-0000-0000000005a5', created, 'on_duty', 'Auto-filed by roster reseed - fixture ' || n, created) $f$;

-- ---- the dblink sessions (as 20261108120000) ----
CREATE FUNCTION sw.conn(p_label text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM dblink_connect(p_label, format('dbname=arm user=postgres password=throwaway application_name=sw_%s options=-cstatement_timeout=40000', p_label));
  PERFORM dblink_exec(p_label, 'SET jit = off');
END $f$;
CREATE FUNCTION sw.exec(p_label text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN PERFORM dblink_exec(p_label, p_sql); END $f$;
CREATE FUNCTION sw.call(p_label text, p_sql text) RETURNS text LANGUAGE sql AS $f$
  SELECT r FROM dblink(p_label, p_sql) AS t(r text) $f$;
CREATE FUNCTION sw.send(p_label text, p_step text, p_sql text) RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  IF dblink_send_query(p_label, p_sql) <> 1 THEN RAISE EXCEPTION 'race setup: could not send %', p_step; END IF;
  INSERT INTO sw.sent VALUES (p_step, clock_timestamp());
END $f$;
-- Wait until p_waiter's backend is blocked behind p_holder's (bounded). A call that never blocks means the race did not happen.
CREATE FUNCTION sw.wait_blocked(p_waiter text, p_holder text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..300 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity w JOIN pg_stat_activity h ON h.pid = ANY (pg_blocking_pids(w.pid))
                WHERE w.application_name = 'sw_' || p_waiter AND h.application_name = 'sw_' || p_holder) THEN RETURN; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: % never blocked on %', p_waiter, p_holder;
END $f$;
-- Is p_label's backend waiting on the BARRIER (the test trigger), or on some OTHER advisory lock (the day's lock)? Both show as an ungranted advisory lock.
CREATE FUNCTION sw.waits_on_barrier(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'sw_' || p_label AND l.locktype = 'advisory' AND NOT l.granted AND l.classid = 0 AND l.objid = ${BARRIER_KEY}) $f$;
CREATE FUNCTION sw.waits_on_day_lock(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'sw_' || p_label AND l.locktype = 'advisory' AND NOT l.granted AND NOT (l.classid = 0 AND l.objid = ${BARRIER_KEY})) $f$;
-- Is p_label's backend waiting for another TRANSACTION (a row it wants to delete was deleted by an uncommitted one)?
CREATE FUNCTION sw.waits_on_xact(p_label text) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE a.application_name = 'sw_' || p_label AND l.locktype = 'transactionid' AND NOT l.granted) $f$;
-- Is the statement still running after p_ms (polled, bounded by p_ms)? A statement that returns earlier is not busy.
CREATE FUNCTION sw.busy_for(p_label text, p_ms int) RETURNS boolean LANGUAGE plpgsql AS $f$
DECLARE i int;
BEGIN
  FOR i IN 1..(p_ms / 50) LOOP
    IF dblink_is_busy(p_label) = 0 THEN RETURN false; END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RETURN dblink_is_busy(p_label) <> 0;
END $f$;
-- Wait for p_label's statement to finish (bounded) and record its outcome: 'ok' + the result text, or the SQLSTATE + message.
CREATE FUNCTION sw.finish(p_label text, p_step text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE i int; o text; d text; t0 timestamptz;
BEGIN
  FOR i IN 1..600 LOOP
    EXIT WHEN dblink_is_busy(p_label) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  IF dblink_is_busy(p_label) <> 0 THEN RAISE EXCEPTION 'race setup: the % call never finished', p_step; END IF;
  SELECT s.t0 INTO t0 FROM sw.sent s WHERE s.step = p_step;
  BEGIN
    SELECT r INTO d FROM dblink_get_result(p_label) AS t(r text);
    o := 'ok';
  -- OTHERS does not match query_canceled (57014: arm iii), so it is named
  EXCEPTION WHEN query_canceled OR OTHERS THEN
    o := SQLSTATE; d := SQLERRM;
  END;
  BEGIN PERFORM * FROM dblink_get_result(p_label) AS t(r text); EXCEPTION WHEN query_canceled OR OTHERS THEN NULL; END;   -- drain
  INSERT INTO sw.out VALUES (p_step, o, d, round(extract(epoch FROM clock_timestamp() - t0) * 1000));
END $f$;

-- ---- readers ----
-- the day's app rows as one string: "<row count> <md5 of the rows>" (the marker row of arm iii is part of it)
CREATE FUNCTION sw.day_rows(p_day date) RETURNS text LANGUAGE sql AS $f$
  SELECT count(*)::text || ' ' || coalesce(md5(string_agg(metric_key || '|' || dim || '|' || value, ',' ORDER BY metric_key, dim)), '-')
    FROM public.deployment_stat_daily WHERE day = p_day AND source = 'app' $f$;
-- every distinct window end with its start: "<end>:<start>" joined by spaces
-- (plpgsql: v2 does not exist yet when the template is built; the payload creates it)
CREATE FUNCTION sw.wins() RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  RETURN (SELECT string_agg(window_end::text || ':' || window_start::text, ' ' ORDER BY window_end, window_start)
            FROM (SELECT DISTINCT window_end, window_start FROM public._deployment_stat_import_windows_v2()) x);
END $f$;
-- the spread of one event, as one string: first day, last day, rows, units
CREATE FUNCTION sw.spread(mid uuid) RETURNS text LANGUAGE sql AS $f$
  SELECT min(stat_day)::text || ' ' || max(stat_day)::text || ' ' || count(*) || ' ' || sum(units)
    FROM public._deployment_stat_event_rows(NULL, NULL) WHERE movement_id = mid AND event_source = 'import' $f$;
`

// ---- helpers for the schedules ---------------------------------------------------------------------------------------------------------
const conns = (...labels) => labels.map((l) => `SELECT sw.conn('${l}');`).join('\n')
// the day's rows as seen by the committed world (a reader session of their own)
const rows = (label) => `sw.call('${label}', 'SELECT sw.day_rows(DATE ''${DAY}'')')`
const out = (step) => `(SELECT outcome FROM sw.out WHERE step = '${step}')`
const detail = (step) => `(SELECT detail FROM sw.out WHERE step = '${step}')`
const ms = (step) => `(SELECT ms FROM sw.out WHERE step = '${step}')`
const computeSql = `SELECT public.compute_deployment_stats(DATE ''${DAY}'')::text`   // quotes doubled: it is passed as a string literal
// the same advisory key compute takes for DAY (the migration's expression, with the date as the text it concatenates)
const DAY_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended(''compute_deployment_stats:'' || DATE ''${DAY}'', 0))::text`

// Verdict of a CONTROL arm: raise `bit` when the defect shows, else say the control did not bite (both fail the arm; only `bit` is expected).
const verdict = (defectCond, bit, got) => `
DO $t$ BEGIN
  IF (${defectCond}) IS TRUE THEN RAISE EXCEPTION '${bit}';
  ELSE RAISE EXCEPTION 'control did not bite: %', ${got}; END IF;
END $t$;`

// A test-local trigger: a compute call parks AFTER its DELETE (statement level) until it can take the barrier. The trigger function's own wait is
// bounded generously: compute's 5 s lock_timeout would otherwise end a slow schedule in 55P03.
const barrierSetup = `
CREATE FUNCTION sw.barrier() RETURNS trigger LANGUAGE plpgsql SET lock_timeout = '30s' AS $f$
BEGIN PERFORM pg_advisory_xact_lock(${BARRIER_KEY}); RETURN NULL; END $f$;
CREATE TRIGGER zz_sw_barrier AFTER DELETE ON public.deployment_stat_daily FOR EACH STATEMENT EXECUTE FUNCTION sw.barrier();`

// ---- arm i: two recomputes of one day overlap -------------------------------------------------------------------------------------------
// holder owns the barrier; a parks at it; b either waits on a's day lock (the real body) or, with no lock line, runs its DELETE straight into the rows a
// deleted and waits for a's transaction (the day already has rows, as on production), then re-evaluates and inserts after a committed (the control).
const scheduleI = (withLock) => `
${conns('holder', 'a', 'b')}
SELECT sw.exec('holder', 'BEGIN');
SELECT sw.call('holder', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT sw.send('a', 'a', '${computeSql}');
SELECT sw.wait_blocked('a', 'holder');
${assert(`sw.waits_on_barrier('a')`, 'race did not happen: session a is not parked at the barrier after its DELETE')}
SELECT sw.send('b', 'b', '${computeSql}');
${withLock
    ? `SELECT sw.wait_blocked('b', 'a');
${assert(`sw.waits_on_day_lock('b') AND NOT sw.waits_on_barrier('b')`, 'race did not happen: session b is not waiting on the per-day advisory lock')}`
    : `SELECT sw.wait_blocked('b', 'a');
${assert(`sw.waits_on_xact('b') AND NOT sw.waits_on_barrier('b') AND NOT sw.waits_on_day_lock('b')`, 'race did not happen: session b is not waiting on the rows session a deleted')}`}
SELECT sw.exec('holder', 'COMMIT');
SELECT sw.finish('a', 'a');
SELECT sw.finish('b', 'b');`

// ---- arm i-b: the day's lock is held by someone else ------------------------------------------------------------------------------------
const scheduleIB = (bounded) => `
${conns('holder', 'a', 'r')}
SELECT sw.call('r', '${computeSql}');
CREATE TEMP TABLE before AS SELECT ${rows('r')} AS r;
SELECT sw.exec('holder', 'BEGIN');
SELECT sw.call('holder', '${DAY_LOCK_SQL}');
SELECT sw.send('a', 'a', '${computeSql}');
SELECT sw.wait_blocked('a', 'holder');
${assert(`sw.waits_on_day_lock('a')`, 'race did not happen: the recompute is not waiting on the per-day advisory lock')}
${bounded
    ? `SELECT sw.finish('a', 'a');
SELECT sw.exec('holder', 'COMMIT');`
    : `CREATE TEMP TABLE busy AS SELECT sw.busy_for('a', 6500) AS still_waiting;
SELECT sw.exec('holder', 'COMMIT');
SELECT sw.finish('a', 'a');`}`

// ---- arm ii: Codex's cross-run schedule -------------------------------------------------------------------------------------------------
// the previous import (27 Oct), the 4 Nov run (sheet of 3 Nov) closed as stale, the 5 Nov retry of the same sheet (still open), their out-movements and an
// inferred return in the retry's span; then the retry finishes (hence the sheet is covered) and the 4 Nov run is reinstated by its late finish.
const scheduleII = `
INSERT INTO public.roster_import_runs (run_id, run_day, started_at, finished_at) OVERRIDING SYSTEM VALUE
  VALUES (930031, '2026-10-27', '2026-10-27 01:00+00', '2026-10-27 02:00+00');
INSERT INTO public.roster_import_runs (run_id, run_day, started_at, finished_at, ok, closed_stale, last_activity_at) OVERRIDING SYSTEM VALUE VALUES
  (930032, '2026-11-04', '2026-11-04 01:00+00', '2026-11-04 02:00+00', false, true, '2026-11-04 02:00+00'),
  (930033, '2026-11-05', '2026-11-05 01:00+00', NULL,                    true,  false, NULL);
SELECT public.set_roster_import_export_day(930032, '2026-11-03');
SELECT public.set_roster_import_export_day(930033, '2026-11-03');
UPDATE public.roster_import_runs SET finished_at = '2026-11-05 02:00+00' WHERE run_id = 930033;
SELECT sw.imp(31, 1, 'suspended',           '2026-11-04 01:30+00');
SELECT sw.imp(32, 2, 'under_investigation', '2026-11-05 01:30+00');
INSERT INTO public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) VALUES
  (sw.g(3), 'on_sick_leave', 'on_duty', NULL, '2026-11-05 01:20+00');
SELECT public.finish_roster_import_run(930032, true);
${assert(`(SELECT ok AND NOT closed_stale FROM public.roster_import_runs WHERE run_id = 930032)`, 'fixture: the late finish did not reinstate the 4 Nov run')}`

// the facts the schedule is judged on
const facts = `
CREATE TEMP TABLE facts AS SELECT
  sw.wins() AS wins,
  (SELECT count(*) FROM public._deployment_stat_import_windows_v2() WHERE window_start > window_end)::int AS empty_windows,
  (SELECT count(DISTINCT event_key) FROM public._deployment_stat_event_rows(NULL, NULL) WHERE estimated)::int AS events,
  (SELECT count(*) FROM (SELECT event_key FROM public._deployment_stat_event_rows(NULL, NULL) WHERE estimated
                          GROUP BY event_key HAVING sum(units) <> 10000 OR count(*) <> 7) x)::int AS bad_events,
  sw.spread(sw.m(31)) AS m31, sw.spread(sw.m(32)) AS m32;`

// ---- arm iii: a recompute cancelled by its statement_timeout ------------------------------------------------------------------------------
const scheduleIII = `
${conns('holder', 'a', 'r')}
-- the writes of the fixture go through their own autocommit session: the check session must neither hold the barrier nor hide rows from the others
SELECT sw.call('r', '${computeSql}');
CREATE TEMP TABLE baseline AS SELECT ${rows('r')} AS r;
-- a marker only the PREVIOUS rows carry: a successful recompute deletes it with the rest of the day's app rows
SELECT sw.exec('r', 'INSERT INTO public.deployment_stat_daily (day, metric_key, dim, value, source) VALUES (DATE ''${DAY}'', ''sw_marker'', ''total'', 1, ''app'')');
CREATE TEMP TABLE previous AS SELECT ${rows('r')} AS r;
${assert(`(SELECT r FROM previous) <> (SELECT r FROM baseline)`, 'fixture: the marker row did not change the day')}
SELECT sw.exec('holder', 'BEGIN');
SELECT sw.call('holder', 'SELECT pg_advisory_xact_lock(${BARRIER_KEY})::text');
SELECT sw.exec('a', 'SET statement_timeout = ''1500ms''');
SELECT sw.send('a', 'cancelled', '${computeSql}');
SELECT sw.wait_blocked('a', 'holder');
${assert(`sw.waits_on_barrier('a')`, 'race did not happen: the recompute is not parked at the barrier after its DELETE')}
SELECT sw.finish('a', 'cancelled');
CREATE TEMP TABLE after_cancel AS SELECT ${rows('r')} AS r;
SELECT sw.exec('holder', 'COMMIT');
SELECT sw.exec('a', 'RESET statement_timeout');
SELECT sw.send('a', 'next', '${computeSql}');
SELECT sw.finish('a', 'next');`

// ---- arm iv: the setter races a finish of the same run ----------------------------------------------------------------------------------
// The run is committed through the autocommit session r; the holder finishes it ok and keeps the transaction open; a calls the setter and must be seen
// blocked behind the holder (the real setter on its FOR UPDATE read, the controls on their UPDATE); the holder commits and a's outcome is judged.
const scheduleIV = `
${conns('holder', 'a', 'r')}
SELECT sw.exec('r', 'INSERT INTO public.roster_import_runs (run_id, run_day, started_at) OVERRIDING SYSTEM VALUE VALUES (930041, DATE ''2026-11-05'', TIMESTAMPTZ ''2026-11-05 01:00+00'')');
SELECT sw.exec('holder', 'BEGIN');
SELECT sw.call('holder', 'SELECT public.finish_roster_import_run(930041, true)::text');
SELECT sw.send('a', 'a', 'SELECT public.set_roster_import_export_day(930041, DATE ''2026-11-04'')::text');
SELECT sw.wait_blocked('a', 'holder');
SELECT sw.exec('holder', 'COMMIT');
SELECT sw.finish('a', 'a');
CREATE TEMP TABLE settled AS SELECT sw.call('r', 'SELECT (ok AND finished_at IS NOT NULL)::text || '' '' || coalesce(covered_through::text, ''-'') FROM public.roster_import_runs WHERE run_id = 930041') AS r;`

const replaceFn = (stmt) => `\n${stmt}`

export default {
  fixture: rb.fixture,
  template,
  payload: MIGB,
  arms: [
    { name: 'SMOKE: migration B loads on the pre-B world; compute recomputes a day; its config and grants are as built',
      check: `
SELECT public.compute_deployment_stats(DATE '${DAY}');
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE day = DATE '${DAY}' AND source = 'app') > 0`, 'smoke: the quiet day must write its zeros')}
${assert(`(SELECT proconfig @> ARRAY['search_path=public', 'lock_timeout=5s'] AND prosecdef FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure)`, 'smoke: compute must be DEFINER with search_path and lock_timeout')}
${assert(`NOT has_function_privilege('authenticated', 'public.compute_deployment_stats(date)', 'EXECUTE') AND has_function_privilege('service_role', 'public.compute_deployment_stats(date)', 'EXECUTE')`, 'smoke: grants')}`,
      expect: 'pass' },

    // ---- i: the advisory lock ----
    { name: 'i. RACE: two recomputes of one day overlap (the first parked between its DELETE and its INSERT): the second waits on the day lock, both complete serially, no 23505, one set of rows',
      setup: barrierSetup,
      check: `${scheduleI(true)}
${assert(`${out('a')} = 'ok' AND ${out('b')} = 'ok'`, 'i: both recomputes must complete without error')}
${assert(`${detail('a')} = ${detail('b')} AND ${detail('a')}::int > 0`, 'i: both calls must report the same, non-empty row count')}
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE day = DATE '${DAY}' AND source = 'app') = ${detail('a')}::int`, 'i: the day must hold exactly one set of rows')}`,
      expect: 'pass' },
    { name: 'i. RACE CONTROL: without the advisory lock line both recomputes delete the day rows and the one that commits second fails with 23505',
      setup: barrierSetup,
      inject: replaceFn(COMPUTE_NO_LOCK),
      check: `${scheduleI(false)}
${verdict(`((${out('a')} = '23505' AND ${out('b')} = 'ok') OR (${out('a')} = 'ok' AND ${out('b')} = '23505'))`,
        'duplicate key: the unlocked recomputes inserted the same day twice and the later commit failed with 23505, as the control predicts',
        `${out('a')} || ' ' || ${out('b')}`)}`,
      expectError: 'duplicate key: the unlocked recomputes inserted the same day twice' },
    { name: 'i-b. LOCK TIMEOUT: a recompute waiting on a day lock somebody holds fails with 55P03 about 5 s later (a recorded failure, not a hang) and the day keeps its rows',
      check: `${scheduleIB(true)}
${assert(`${out('a')} = '55P03'`, 'i-b: the recompute must fail with lock_not_available')}
${assert(`${ms('a')} BETWEEN 4500 AND 9000`, 'i-b: the failure must come about 5 s after the wait began')}
${assert(`${rows('r')} = (SELECT r FROM before)`, 'i-b: the day must keep its previous rows')}`,
      expect: 'pass' },
    { name: 'i-b. LOCK TIMEOUT CONTROL: without the lock_timeout clause the recompute is still waiting after 6.5 s',
      inject: replaceFn(COMPUTE_NO_TIMEOUT),
      check: `${scheduleIB(false)}
${verdict(`(SELECT still_waiting FROM busy)`,
        'unbounded wait: the recompute without lock_timeout was still waiting after 6.5 s, as the control predicts',
        `'it ended after ' || ${ms('a')} || ' ms (' || ${out('a')} || ')'`)}`,
      expectError: 'unbounded wait: the recompute without lock_timeout was still waiting' },

    // ---- ii: the grouping ----
    { name: 'ii. GROUPING: the stale-closed 4 Nov run, the 5 Nov retry of the same sheet and the late reinstating finish are ONE window (28 Oct - 3 Nov): no empty window, every event counted once over 7 days',
      setup: `SELECT sw.mk(1); SELECT sw.mk(2); SELECT sw.mk(3);`,
      check: `${scheduleII}
${facts}
${assert(`(SELECT wins FROM facts) = '2026-10-27:2026-10-21 2026-11-03:2026-10-28'`, 'ii: expected ONE window for the 4 and 5 Nov runs: 28 Oct - 3 Nov')}
${assert(`(SELECT empty_windows FROM facts) = 0`, 'ii: no window may start after it ends')}
${assert(`(SELECT first_run_day::text || ' ' || run_day::text FROM public._deployment_stat_import_windows_v2() WHERE window_end = '2026-11-03' LIMIT 1) = '2026-11-04 2026-11-05'`, 'ii: the one window must span the run days 4 and 5 Nov')}
${assert(`(SELECT events FROM facts) = 3 AND (SELECT bad_events FROM facts) = 0`, 'ii: 3 estimated events (2 out-movements + the inferred return), each counted once as 7 rows summing to 10000')}
${assert(`(SELECT m31 FROM facts) = '2026-10-28 2026-11-03 7 10000' AND (SELECT m32 FROM facts) = '2026-10-28 2026-11-03 7 10000'`, 'ii: both out-movements must be spread over 28 Oct - 3 Nov')}`,
      expect: 'pass' },
    { name: 'ii. GROUPING CONTROL: the Rev 1 mutant of v2 (grouped by run day, ending on coalesce(covered_through, run_day)) produces the empty 4 Nov - 3 Nov window',
      setup: `SELECT sw.mk(1); SELECT sw.mk(2); SELECT sw.mk(3);`,
      inject: replaceFn(V2_REV1),
      check: `${scheduleII}
${facts}
DO $t$ DECLARE f record; BEGIN
  SELECT * INTO f FROM facts;
  IF f.empty_windows >= 1 AND EXISTS (SELECT 1 FROM public._deployment_stat_import_windows_v2() WHERE window_start = '2026-11-04' AND window_end = '2026-11-03') THEN
    RAISE EXCEPTION 'empty window: the Rev 1 grouping (by run day) produced a 4 Nov - 3 Nov window, as the control predicts [windows %; estimated events %, not counted once as 7 rows summing to 10000: %; m31 %, m32 %]',
      f.wins, f.events, f.bad_events, f.m31, f.m32;
  ELSE RAISE EXCEPTION 'control did not bite: % empty=%', f.wins, f.empty_windows; END IF;
END $t$;`,
      expectError: 'empty window: the Rev 1 grouping (by run day) produced a 4 Nov - 3 Nov window' },

    // ---- iv: the setter against a concurrent finish ----
    { name: 'iv. RACE: the setter called while a finish of the same run is uncommitted waits for it, then refuses the settled run (22023); covered_through stays NULL',
      check: `${scheduleIV}
${assert(`${out('a')} = '22023'`, 'iv: the setter must refuse the run the concurrent finish settled')}
${assert(`(SELECT r FROM settled) = 'true -'`, 'iv: the finished run must keep covered_through NULL')}`,
      expect: 'pass' },
    { name: 'iv. RACE CONTROL: the setter without its row lock and without the settled predicate rewrites covered_through of the finished run',
      inject: replaceFn(SETTER_NO_LOCK_NO_PREDICATE),
      check: `${scheduleIV}
${verdict(`${out('a')} = 'ok' AND (SELECT r FROM settled) = 'true 2026-11-04'`,
        'settled run rewritten: the setter without FOR UPDATE changed covered_through of the finished run, as the control predicts',
        `${out('a')} || ' ' || (SELECT r FROM settled)`)}`,
      expectError: 'settled run rewritten: the setter without FOR UPDATE changed covered_through' },
    { name: 'iv. RACE CONTROL 2: with only the lock removed the UPDATE\'s own settled predicate still refuses the finished run (22023, covered_through stays NULL)',
      inject: replaceFn(SETTER_NO_LOCK),
      check: `${scheduleIV}
${assert(`${out('a')} = '22023'`, 'iv control 2: the UPDATE predicate must refuse the run the concurrent finish settled')}
${assert(`(SELECT r FROM settled) = 'true -'`, 'iv control 2: the finished run must keep covered_through NULL')}`,
      expect: 'pass' },

    // ---- iii: cancellation ----
    { name: 'iii. CANCELLATION: a recompute cancelled by statement_timeout after its DELETE (57014) leaves the day\'s previous rows and the next call succeeds',
      setup: barrierSetup,
      check: `${scheduleIII}
${assert(`${out('cancelled')} = '57014'`, 'iii: the parked recompute must be cancelled by the statement timeout')}
${assert(`(SELECT r FROM after_cancel) = (SELECT r FROM previous)`, 'iii: the day must keep its previous rows (marker included) after the cancelled recompute')}
${assert(`${out('next')} = 'ok'`, 'iii: the next call must succeed')}
${assert(`${rows('r')} = (SELECT r FROM baseline)`, 'iii: the next call must replace the day with a fresh set (the marker is gone)')}`,
      expect: 'pass' },
  ],
}
