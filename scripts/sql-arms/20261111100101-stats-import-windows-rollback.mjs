// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for migration B of PR gamma (20261111100100, import windows end on the sheet's export day) and its hand-run rollback:
// docs/runbooks/2026-11-11-stats-import-windows-rollback.sql. The runbook is executed itself, against a throwaway Postgres.
//
// THE WORLD. The one of 20261105120200-stats-import-returns-rollback.mjs (its fixture and template are imported, not retyped), taken to PRODUCTION'S
// state just before B: SPREAD + AWOL (the template), 20261105120000 (A) and 20261105120100 (the import); a live import ran, an older run exists, and
// the statistics were computed by the 20261105120000 functions over the same data (rbproof.ctlb, the CONTROL for the numbers).
//
//   upgrade   B applies on that world (its own postcondition passes), the new objects exist, v1 _deployment_stat_import_windows() and
//             _import_return_candidates() are byte-identical, and while no run has covered_through the new windows equal v1's and the
//             recomputed statistics equal the pre-B ones row for row (an import with no export day behaves exactly as before B).
//   rollback  B applied, a covered_through recorded and every day recomputed under B (the numbers now DIFFER from the control, so the comparison below
//             is not vacuous), then the runbook runs TWICE: event rows / compute bodies, SET clauses, comments and grants equal 20261105120000's
//             (the whole public catalogue is compared against the snapshot taken before B, with NO allowed leftovers), every B object and column is
//             gone, v1 and _import_return_candidates() are byte-identical before and after, and the statistics equal the pre-B numbers.
//   controls  mutated copies of the runbook are caught: by its own postcondition, and (postcondition stripped) by the catalogue / numbers comparison.
import fs from 'node:fs'
import rb from './20261105120200-stats-import-returns-rollback.mjs'
import { assert } from './lib/kit.mjs'

const MIGB = fs.readFileSync('supabase/migrations/20261111100100_stats_import_windows_loans.sql', 'utf8')
const RUNBOOK = fs.readFileSync('docs/runbooks/2026-11-11-stats-import-windows-rollback.sql', 'utf8')

const FLOOR = '2026-08-13'
const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`
// the live import: guard 1 goes OUT, 3/4/5 come BACK (an assignment order, a borrowed return, an AWOL return), 2 is unchanged
const P = JSON.stringify([
  { guard_code: 'RB1', status: 'on_sick_leave' }, { guard_code: 'RB2', status: 'on_duty' }, { guard_code: 'RB3', status: 'on_duty' },
  { guard_code: 'RB4', status: 'borrowed', detachment_id: 'a7a7a7a7-0000-4000-8000-000000000003' }, { guard_code: 'RB5', status: 'on_duty' },
])

// ---- the world just before B ------------------------------------------------------------------------------------------------------------
// An older finished run (3 days ago) so the live run's window is a real one; then a live import; then the control numbers from the OLD functions.
const preB = `
SET jit = off;
-- the loan stamp compute's section 1e reads since B (hunk d) and the sibling fixture does not model
ALTER TABLE public.guard_movement_reports ADD COLUMN returned_at timestamptz;
-- snapshot of the catalogue and of the two bodies B promises not to touch
CREATE TABLE rbproof.pre_b AS SELECT * FROM rbproof.objects2();
CREATE TABLE rbproof.untouched AS SELECT p.oid::regprocedure::text AS fn, p.prosrc FROM pg_proc p
 WHERE p.oid IN ('public._deployment_stat_import_windows()'::regprocedure, 'public._import_return_candidates()'::regprocedure);

RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
INSERT INTO public.roster_import_runs (run_id, run_day, started_at, finished_at) OVERRIDING SYSTEM VALUE
  VALUES (900001, ${TODAY} - 3, now() - interval '3 days', now() - interval '3 days' + interval '1 hour');
CREATE TABLE rbproof.live_run AS SELECT public.begin_roster_import_run() AS run_id;
SELECT (public._reseed_employees_run('${P}'::jsonb, true) -> 'movements' ->> 'filed') AS out_filed;
SELECT public.touch_roster_import_run(run_id) FROM rbproof.live_run;
SELECT public.finish_roster_import_run(run_id, true) FROM rbproof.live_run;

-- the numbers the 20261105120000 functions give over this data (the CONTROL for the upgrade and for the rollback)
DO $c$ DECLARE d date; BEGIN
  FOR d IN SELECT g::date FROM generate_series(DATE '${FLOOR}', ${TODAY}, interval '1 day') g LOOP PERFORM public.compute_deployment_stats(d); END LOOP;
END $c$;
CREATE TABLE rbproof.ctlb AS SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily;
${assert(`(SELECT count(*) FROM rbproof.ctlb WHERE metric_key LIKE 'movement%') > 0`, 'fixture: the control has no movement numbers')}
${assert(`(SELECT count(*) FROM public.roster_import_movements) > 0`, 'fixture: the live import recorded no provenance row')}
`

const payload = rb.payload   // 20261105120000 (A) + 20261105120100 (the import)
const apply = `${MIGB}\n`

// B in use: the live run records the day before its run day as its export day; every day is recomputed under B
const useB = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
UPDATE public.roster_import_runs SET covered_through = run_day - 1 WHERE run_id = (SELECT run_id FROM rbproof.live_run);
DO $c$ DECLARE d date; BEGIN
  FOR d IN SELECT g::date FROM generate_series(DATE '${FLOOR}', ${TODAY}, interval '1 day') g LOOP PERFORM public.compute_deployment_stats(d); END LOOP;
END $c$;
${assert(`(SELECT count(*) FROM public.deployment_stat_import_state WHERE window_end IS NOT NULL) > 0`, 'precondition: B wrote no window_end into the state rows')}
${assert(`EXISTS (SELECT 1 FROM (SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day <= ${TODAY} EXCEPT SELECT * FROM rbproof.ctlb) x)`,
  'precondition: the export day changed no statistic, the numbers comparison would be vacuous')}
`

// ---- helpers (the shapes of the sibling spec) -------------------------------------------------------------------------------------------
function mutate(sql, re, to, label) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${label}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const VERIFY = /DO \$verify_rollback\$[\s\S]*?\$verify_rollback\$;/
const noVerify = (sql) => mutate(sql, VERIFY, '', 'strip the postcondition')
const twice = (script) => `
${script}
-- yesterday and before: the runbook recomputes up to yesterday, today is recomputed by the check
CREATE TABLE rbproof.after1 AS SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY};
CREATE TABLE rbproof.objects1 AS SELECT * FROM rbproof.objects2();
${script}
`
const none = (selectSql, msg) => `DO $t$ DECLARE n int; r text; BEGIN
  SELECT count(*), string_agg(q.line, E'\\n  ' ORDER BY q.line) INTO n, r FROM (SELECT line FROM (${selectSql}) s(line) ORDER BY line LIMIT 8) q;
  IF n > 0 THEN RAISE EXCEPTION '${msg}:%', E'\\n  ' || r; END IF; END $t$;`
const diff = (a, b) => `SELECT x.kind || ' ' || x.ident || ' => ' || coalesce(x.def, '') FROM (SELECT kind, ident, def FROM ${a} EXCEPT SELECT kind, ident, def FROM ${b}) x`
const COLS = 'day, metric_key, dim, value, source'
const rowsOnlyIn = (a, b) => `SELECT r.day || ' ' || r.metric_key || ' [' || r.dim || '] ' || r.value || ' ' || r.source FROM ((${a}) EXCEPT (${b})) r`
const LIVE = `SELECT ${COLS} FROM public.deployment_stat_daily WHERE day <= ${TODAY}`
const CTL = `SELECT ${COLS} FROM rbproof.ctlb`

// ---- the arms' postconditions -----------------------------------------------------------------------------------------------------------
const checkUpgrade = `
${assert(`to_regprocedure('public._deployment_stat_import_windows_v2()') IS NOT NULL AND to_regprocedure('public._import_run_window_key(bigint)') IS NOT NULL
          AND to_regprocedure('public.set_roster_import_export_day(bigint,date)') IS NOT NULL`, 'upgrade: a new function is missing')}
${assert(`(SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND ((table_name = 'roster_import_runs' AND column_name = 'covered_through')
            OR (table_name = 'deployment_stat_import_state' AND column_name IN ('window_end', 'first_run_day')))) = 3`, 'upgrade: a new column is missing')}
${assert(`(SELECT count(*) FROM public._deployment_stat_import_windows()) > 1`, 'upgrade: the fixture has too few windows to compare')}
${none(`SELECT x.run_day || ' ' || x.window_start || ' ' || coalesce(x.span_start::text, '-') FROM (SELECT run_day, window_start, span_start, span_end FROM public._deployment_stat_import_windows()
          EXCEPT SELECT run_day, window_start, span_start, span_end FROM public._deployment_stat_import_windows_v2()) x`, 'upgrade: v1 has a window row v2 lacks')}
${none(`SELECT x.run_day || ' ' || x.window_start || ' ' || coalesce(x.span_start::text, '-') FROM (SELECT run_day, window_start, span_start, span_end FROM public._deployment_stat_import_windows_v2()
          EXCEPT SELECT run_day, window_start, span_start, span_end FROM public._deployment_stat_import_windows()) x`, 'upgrade: v2 has a window row v1 lacks')}
${assert(`NOT EXISTS (SELECT 1 FROM public._deployment_stat_import_windows_v2() WHERE window_end <> run_day OR first_run_day <> run_day)`, 'upgrade: with no export day a window must end on its run day')}
${assert(`NOT EXISTS (SELECT 1 FROM public.roster_import_runs WHERE covered_through IS NOT NULL)`, 'upgrade: B must not invent an export day')}
${assert(`(SELECT count(*) FROM rbproof.untouched u JOIN pg_proc p ON p.oid = u.fn::regprocedure WHERE p.prosrc = u.prosrc) = 2`, 'upgrade: v1 or _import_return_candidates() changed')}
DO $c$ DECLARE d date; BEGIN
  FOR d IN SELECT g::date FROM generate_series(DATE '${FLOOR}', ${TODAY}, interval '1 day') g LOOP PERFORM public.compute_deployment_stats(d); END LOOP;
END $c$;
${assert(`(SELECT count(*) FROM public.deployment_stat_import_state WHERE window_end IS NOT NULL AND first_run_day IS NOT NULL) > 0`, 'upgrade: compute wrote no window_end / first_run_day')}
${none(rowsOnlyIn(LIVE, CTL), 'upgrade: the new functions give rows the 20261105120000 ones do not')}
${none(rowsOnlyIn(CTL, LIVE), 'upgrade: the new functions lack rows the 20261105120000 ones give')}
`

const checkRollback = `
SELECT public.compute_deployment_stats(${TODAY});
${none(diff('rbproof.pre_b', 'rbproof.objects2()'), 'a pre-B object is missing or changed after the rollback')}
${none(diff('rbproof.objects2()', 'rbproof.pre_b'), 'an object that did not exist before B is still there')}
${assert(`(SELECT count(*) FROM rbproof.untouched u JOIN pg_proc p ON p.oid = u.fn::regprocedure WHERE p.prosrc = u.prosrc) = 2`, 'v1 or _import_return_candidates() is not byte-identical after the rollback')}
${assert(`(SELECT proconfig FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = ARRAY['search_path=public']`, 'compute kept a B setting (lock_timeout)')}
${assert(`(SELECT prosrc FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) NOT LIKE '%pg_advisory_xact_lock%'`, 'compute still takes the per-day advisory lock')}
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE metric_key LIKE 'movement%' AND day <= ${TODAY}) > 0`, 'no movement_in / movement_out numbers to compare')}
${none(rowsOnlyIn(LIVE, CTL), 'deployment_stat_daily has rows the pre-B world does not give')}
${none(rowsOnlyIn(CTL, LIVE), 'deployment_stat_daily lacks rows the pre-B world gives')}
${none(`SELECT r.day || ' ' || r.metric_key || ' ' || r.value FROM ((SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY} EXCEPT SELECT * FROM rbproof.after1) UNION ALL (SELECT * FROM rbproof.after1 EXCEPT SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY})) r`, 'the second run changed deployment_stat_daily')}
${none(diff('rbproof.objects2()', 'rbproof.objects1'), 'the second run changed the catalogue (added or altered)')}
${none(diff('rbproof.objects1', 'rbproof.objects2()'), 'the second run changed the catalogue (removed)')}
`

const RB_DRIFT = mutate(RUNBOOK, /-- Idempotent recompute: only this day's app rows are replaced\./, "-- Idempotent recompute: only this day's app rows are replaced (drifted).", 'drift the restored compute')
const RB_KEEPS_V2 = mutate(RUNBOOK, /DROP FUNCTION IF EXISTS public\._deployment_stat_import_windows_v2\(\);\n/, '', 'keep v2')
const RB_KEEPS_COLUMNS = mutate(RUNBOOK, /ALTER TABLE public\.roster_import_runs DROP COLUMN IF EXISTS covered_through;\n/, '', 'keep covered_through')
const RB_KEEPS_STATE_COLUMNS = mutate(RUNBOOK, /ALTER TABLE public\.deployment_stat_import_state DROP COLUMN IF EXISTS window_end, DROP COLUMN IF EXISTS first_run_day;\n/, '', 'keep the state columns')
const RB_NO_RECOMPUTE = mutate(RUNBOOK, /DO \$\$[\s\S]*?END \$\$;/, '', 'drop the recompute loop')
// the restore step (section 1) cut out: the new bodies stay (and keep reading v2 / the dropped columns)
const RB_NO_RESTORE = mutate(RUNBOOK, /-- _deployment_stat_event_rows\(date, date\): LANGUAGE sql STABLE[\s\S]*?(?=-- =+\n-- 2\. Drop what migration B added)/, '', 'cut the restore step')

const run = (script) => twice(script)

export default {
  fixture: rb.fixture,
  template: rb.template,
  payload,
  arms: [
    {
      name: 'upgrade: B applies on the 20261105120000 world; new objects exist, v1 and _import_return_candidates() are untouched, with no export day v2 = v1 and the numbers equal the pre-B ones',
      inject: preB + apply,
      check: checkUpgrade,
      expect: 'pass',
    },
    {
      name: 'rollback: after B and a recorded export day, the runbook (run twice) restores the 20261105120000 catalogue exactly and reproduces the pre-B numbers',
      inject: preB + apply + useB + run(RUNBOOK),
      check: checkRollback,
      expect: 'pass',
    },
    {
      name: 'control: a restored compute that differs by one comment line is stopped by the runbook postcondition',
      inject: preB + apply + useB + run(RB_DRIFT),
      check: checkRollback,
      expectError: 'compute_deployment_stats(date) prosrc md5',
    },
    {
      name: 'control: the same drift without a postcondition is caught by the catalogue comparison',
      inject: preB + apply + useB + run(noVerify(RB_DRIFT)),
      check: checkRollback,
      expectError: 'a pre-B object is missing or changed after the rollback',
    },
    {
      name: 'control: ORDER. Without the restore step (the new bodies stay) the recompute that follows the v2 drop fails: step 1 has to come first',
      inject: preB + apply + useB + RB_NO_RESTORE,
      expectError: '_deployment_stat_import_windows_v2() does not exist',
    },
    {
      name: 'control: without the v2 drop the runbook postcondition says it still exists',
      inject: preB + apply + useB + RB_KEEPS_V2,
      expectError: '_deployment_stat_import_windows_v2() still exists',
    },
    {
      name: 'control: without the v2 drop and without a postcondition the leftover check catches it',
      inject: preB + apply + useB + run(noVerify(RB_KEEPS_V2)),
      check: checkRollback,
      expectError: 'an object that did not exist before B is still there',
    },
    {
      name: 'control: without the covered_through drop the runbook postcondition names the column',
      inject: preB + apply + useB + RB_KEEPS_COLUMNS,
      expectError: 'a column added by migration B still exists',
    },
    {
      name: 'control: without the state-row column drop and without a postcondition the leftover check catches it',
      inject: preB + apply + useB + run(noVerify(RB_KEEPS_STATE_COLUMNS)),
      check: checkRollback,
      expectError: 'an object that did not exist before B is still there',
    },
    {
      name: 'control: without the recompute and without a postcondition, the numbers comparison catches it',
      inject: preB + apply + useB + run(noVerify(RB_NO_RECOMPUTE)),
      check: checkRollback,
      expectError: 'deployment_stat_daily',
    },
  ],
}
