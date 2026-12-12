// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for 20261201120000 (#2063, the per-run public.cron_run_result_history beside an UNCHANGED public.cron_run_results) and its hand-run rollback
// docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql. The migration and the runbook are executed as written (their files are read, not retyped).
//
// THE WORLD. Production's state just before the migration, reduced to what the nightly job touches: the run-result table and the cron_return_due_borrowed
// body of 20261125120000 (both sliced out of that file), plus a guard_movement_reports stub with the five columns the job's scan reads (the job finds
// no due loan, so nothing else is read; plpgsql resolves the other tables lazily). The baseline fingerprint of the catalogue (rbproof.fp(): the function's
// md5, comment, SET clauses and ACL; cron_run_results' comment, ACL, RLS, policies and key; whether the history table exists) is recorded once the world is built.
//
//   rollback  the migration is applied, a scheduled failing run is written (history + cron_run_results), then a MANUAL clean call: two history rows, ONE
//             cron_run_results row; the runbook runs TWICE (each run commits): the catalogue equals the baseline exactly (the history table gone, cron_run_results
//             untouched, its rows too), the second run changes nothing, the restored job really runs; the migration then applies again on top.
//   guard     a later body of the job makes the migration and the runbook raise before they change anything; a re-run of the migration passes.
//   seed      the transition's data: a failing run written under the 20261125120000 body BEFORE the apply lives only in cron_run_results; the apply seeds it into the
//             history (and its postcondition checks it), so the next call of the new body, which overwrites cron_run_results, no longer erases it.
//   in-flight a failing result written into cron_run_results by a call of the OLD body AFTER the apply (no history row) is copied into the history by the next
//             call of the new body BEFORE that call overwrites it (the preserve-before-overwrite sub-block).
//   race      (R4-B1 / R5-B1, the runner's two-session race arm) a call of the OLD body has upserted a failing result into cron_run_results and its transaction is still
//             OPEN when a call of the NEW body starts: the new body's preserve sub-block first takes LOCK TABLE cron_run_results IN SHARE ROW EXCLUSIVE MODE, WAITS for the
//             writer's commit, re-reads the committed failing row and copies it into the history before its own upsert overwrites it. Two cases: a committed row exists
//             (the old call UPDATEs it) and the table is EMPTY (the old call's INSERT is invisible to any read and a row lock would lock nothing). CONTROLS: the same
//             schedules without the LOCK read the stale (or no) row and lose the failing run.
//   compat    the transition is race-free: (a) with the history table present, a call of the OLD body (a call that started before the migration) still writes its
//             cron_run_results row; (b) after the table is dropped (the rollback), a call of the NEW body (started before it) still writes its cron_run_results row
//             and does not raise.
//   controls  a runbook without its guard overwrites a later body (so does the migration); without the DROP TABLE, or without the body restore, its own
//             postcondition names it (and, with the postcondition stripped, the catalogue comparison does).
import fs from 'node:fs'
import { assert, slice } from './lib/kit.mjs'

const M1 = 'supabase/migrations/20261125120000_loan_return_status_audit_link.sql'
const MIG = fs.readFileSync('supabase/migrations/20261201120000_cron_run_results_history.sql', 'utf8')
const RUNBOOK = fs.readFileSync('docs/runbooks/2026-12-01-cron-run-results-history-rollback.sql', 'utf8')
const M1_TABLE = slice(M1, 'CREATE TABLE IF NOT EXISTS public.cron_run_results', 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cron_run_results')
const M1_CRON = slice(M1, 'CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()', 'GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed()')

const M1_MD5 = '48054993c23ea66314d87f1ef767a26d'
const M3_MD5 = '26bc2e2e802e4e48ed42e7fda75f4e6e'
const JOB = 'borrowed-auto-return'
const FN = "md5(prosrc) FROM pg_proc WHERE oid = 'public.cron_return_due_borrowed()'::regprocedure"

const fixture = `
CREATE SCHEMA rbproof;
CREATE TABLE public.guard_movement_reports (guard_id uuid, movement_type text, review_status text, returned_at timestamptz, expected_return date);
${M1_TABLE}
${M1_CRON}

-- the catalogue of what the migration touches: one text row per fact
CREATE FUNCTION rbproof.fp() RETURNS TABLE (line text) LANGUAGE sql STABLE AS $f$
  SELECT 'fn md5 ' || md5(prosrc) || ' secdef ' || prosecdef || ' cfg ' || coalesce(array_to_string(proconfig, ','), '') || ' acl ' || coalesce(proacl::text, '') || ' comment ' || md5(coalesce(obj_description(oid, 'pg_proc'), ''))
    FROM pg_proc WHERE oid = 'public.cron_return_due_borrowed()'::regprocedure
  UNION ALL SELECT 'tbl acl ' || coalesce(relacl::text, '') || ' rls ' || relrowsecurity || ' comment ' || md5(coalesce(obj_description(oid, 'pg_class'), ''))
    FROM pg_class WHERE oid = 'public.cron_run_results'::regclass
  UNION ALL SELECT 'policies ' || count(*) FROM pg_policy WHERE polrelid = 'public.cron_run_results'::regclass
  UNION ALL SELECT 'con ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'public.cron_run_results'::regclass
  UNION ALL SELECT 'col ' || attname || ' ' || format_type(atttypid, atttypmod) || ' ' || attnotnull FROM pg_attribute WHERE attrelid = 'public.cron_run_results'::regclass AND attnum > 0 AND NOT attisdropped
  UNION ALL SELECT 'history ' || coalesce(to_regclass('public.cron_run_result_history')::text, 'none')
$f$;
CREATE TABLE rbproof.fp_base AS SELECT line FROM rbproof.fp();
${assert(`(SELECT count(*) FROM rbproof.fp_base) >= 6 AND EXISTS (SELECT 1 FROM rbproof.fp_base WHERE line LIKE 'fn md5 ${M1_MD5}%') AND EXISTS (SELECT 1 FROM rbproof.fp_base WHERE line LIKE '%PRIMARY KEY (job_name)') AND EXISTS (SELECT 1 FROM rbproof.fp_base WHERE line = 'history none')`,
  'fixture: the world is not the 20261125120000 state')}
`

const none = (selectSql, msg) => `DO $t$ DECLARE n int; r text; BEGIN
  SELECT count(*), string_agg(q.line, E'\\n  ' ORDER BY q.line) INTO n, r FROM (SELECT line FROM (${selectSql}) s(line) ORDER BY line LIMIT 8) q;
  IF n > 0 THEN RAISE EXCEPTION '${msg}:%', E'\\n  ' || r; END IF; END $t$;`
const diff = (a, b) => `SELECT x.line FROM (SELECT line FROM ${a} EXCEPT SELECT line FROM ${b}) x`
const mutate = (sql, re, to, label) => {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${label}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const GUARD = /DO \$guard_rollback_history\$[\s\S]*?\$guard_rollback_history\$;/
const MIG_GUARD = /DO \$guard_run_results_history\$[\s\S]*?\$guard_run_results_history\$;/
const VERIFY = /DO \$verify_rollback_history\$[\s\S]*?\$verify_rollback_history\$;/
const DROP_BACK = /DROP TABLE IF EXISTS public\.cron_run_result_history;\n/
const BODY_BACK = /CREATE OR REPLACE FUNCTION public\.cron_return_due_borrowed\(\)[\s\S]*?\$function\$;\n/
const noVerify = (sql) => mutate(sql, VERIFY, '', 'strip the postcondition')

const reset = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);\n`
const applyMig = `${reset}${MIG}\n`

// forward: the migration in; a SCHEDULED failing run (history + cron_run_results, as the body writes both) 10 hours ago; another job's rows; then a MANUAL clean call
const forward = `${applyMig}
CREATE TABLE rbproof.t10 AS SELECT now() - interval '10 hours' AS ts;
INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate) VALUES
  ('${JOB}', (SELECT ts FROM rbproof.t10), (SELECT ts FROM rbproof.t10), 7, 1, 3, '55P03'),
  ('zz-other-job', now() - interval '1 day', now() - interval '1 day', 6, 0, 1, '23514');
INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate) VALUES
  ('${JOB}', (SELECT ts FROM rbproof.t10), (SELECT ts FROM rbproof.t10), 7, 1, 3, '55P03'),
  ('zz-other-job', now() - interval '1 day', now() - interval '1 day', 6, 0, 1, '23514');
CREATE TABLE rbproof.manual AS SELECT public.cron_return_due_borrowed() AS n;
${assert(`(SELECT count(*) FROM public.cron_run_result_history WHERE job_name = '${JOB}') = 2
          AND EXISTS (SELECT 1 FROM public.cron_run_result_history WHERE job_name = '${JOB}' AND errors = 3 AND first_sqlstate = '55P03')
          AND (SELECT count(*) FROM public.cron_run_results WHERE job_name = '${JOB}') = 1
          AND (SELECT errors FROM public.cron_run_results WHERE job_name = '${JOB}') = 0`, 'forward: the manual call did not leave two history rows and one latest-call row')}
${assert(`(SELECT ${FN}) = '${M3_MD5}'`, 'forward: the migration body is not the one the runbook rolls back')}
CREATE TABLE rbproof.fp_fwd AS SELECT line FROM rbproof.fp();
CREATE TABLE rbproof.rows_fwd AS SELECT job_name, run_started_at, errors FROM public.cron_run_results;
`

const twice = (script) => `${reset}${script}
CREATE TABLE rbproof.fp_after1 AS SELECT line FROM rbproof.fp();
${script}
`

const rolledBack = `
${none(diff('rbproof.fp_base', 'rbproof.fp()'), 'rollback: a 20261125120000 fact is missing or changed')}
${none(diff('rbproof.fp()', 'rbproof.fp_base'), 'rollback: a fact that did not exist at 20261125120000 is still there')}
-- cron_run_results is untouched: every row of the forward state is still there, none added
${assert(`(SELECT count(*) FROM (SELECT * FROM rbproof.rows_fwd EXCEPT SELECT job_name, run_started_at, errors FROM public.cron_run_results) x) = 0
          AND (SELECT count(*) FROM rbproof.rows_fwd) = (SELECT count(*) FROM public.cron_run_results)`, 'rollback: cron_run_results was changed')}
-- the second run changed nothing
${none(diff('rbproof.fp_after1', 'rbproof.fp()'), 'rollback: the second run changed the catalogue (altered or removed)')}
${none(diff('rbproof.fp()', 'rbproof.fp_after1'), 'rollback: the second run changed the catalogue (added)')}
`

// the restored job really runs and upserts onto the one-row key; then the migration applies again on top
const afterRollback = `${reset}
SELECT public.cron_return_due_borrowed();
SELECT public.cron_return_due_borrowed();
${assert(`(SELECT count(*) FROM public.cron_run_results WHERE job_name = '${JOB}') = 1`, 'rollback: the restored job wrote a second row of the job')}
${applyMig}
${assert(`(SELECT ${FN}) = '${M3_MD5}' AND to_regclass('public.cron_run_result_history') IS NOT NULL AND (SELECT count(*) FROM public.cron_run_results WHERE job_name = 'zz-other-job') = 1`,
  're-apply: the migration did not come back on the rolled-back world')}
${none(diff('rbproof.fp_fwd', 'rbproof.fp()'), 're-apply: a fact of the first forward state is missing or changed')}
${none(diff('rbproof.fp()', 'rbproof.fp_fwd'), 're-apply: a fact the first forward state lacks')}
`

// seed: the world BEFORE the apply holds a failing nightly row (and another job's) only in cron_run_results; applying seeds them, a manual call then overwrites the legacy row
const legacyFailing = `${reset}
CREATE TABLE rbproof.t10 AS SELECT now() - interval '10 hours' AS ts;
INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate) VALUES
  ('${JOB}', (SELECT ts FROM rbproof.t10), (SELECT ts FROM rbproof.t10), 7, 1, 3, '55P03'),
  ('zz-other-job', now() - interval '1 day', now() - interval '1 day', 6, 0, 1, '23514');
`
const seedCheck = `${assert(`(SELECT count(*) FROM public.cron_run_result_history) = 2
          AND EXISTS (SELECT 1 FROM public.cron_run_result_history WHERE job_name = '${JOB}' AND errors = 3 AND first_sqlstate = '55P03' AND returned = 7 AND skipped = 1 AND run_started_at = (SELECT ts FROM rbproof.t10))
          AND EXISTS (SELECT 1 FROM public.cron_run_result_history WHERE job_name = 'zz-other-job' AND errors = 1 AND first_sqlstate = '23514')
          AND (SELECT count(*) FROM public.cron_run_results) = 2`, 'seed: a legacy row written before the apply is not in the history (or cron_run_results changed)')}
`
const seed = `${legacyFailing}${MIG}
${seedCheck}CREATE TABLE rbproof.manual_seed AS SELECT public.cron_return_due_borrowed() AS n;
${assert(`(SELECT errors FROM public.cron_run_results WHERE job_name = '${JOB}') = 0
          AND EXISTS (SELECT 1 FROM public.cron_run_result_history WHERE job_name = '${JOB}' AND errors = 3 AND first_sqlstate = '55P03' AND run_started_at = (SELECT ts FROM rbproof.t10))
          AND (SELECT count(*) FROM public.cron_run_result_history WHERE job_name = '${JOB}') = 2`, 'seed: the manual call erased the failing nightly run (the history lost it)')}
`
// in-flight: after the apply, a call of the OLD body leaves a failing result in cron_run_results and no history row; the next call of the NEW body keeps it before overwriting
const inFlightTail = `${reset}
CREATE TABLE rbproof.t7 AS SELECT now() - interval '7 hours' AS ts;
INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate) VALUES ('${JOB}', (SELECT ts FROM rbproof.t7), (SELECT ts FROM rbproof.t7), 4, 0, 2, '23514');
${assert(`(SELECT count(*) FROM public.cron_run_result_history WHERE job_name = '${JOB}') = 0`, 'in-flight: fixture: the history already holds a row')}
SELECT public.cron_return_due_borrowed();
${assert(`EXISTS (SELECT 1 FROM public.cron_run_result_history WHERE job_name = '${JOB}' AND errors = 2 AND first_sqlstate = '23514' AND run_started_at = (SELECT ts FROM rbproof.t7))
          AND (SELECT errors FROM public.cron_run_results WHERE job_name = '${JOB}') = 0`, 'in-flight: the failing result written by the old body was erased by the next call (the history lost it)')}
`
const inFlight = applyMig + inFlightTail
// race: session 1 is a call of the OLD body part-way: its cron_run_results upsert (the M1 statement) is written and NOT committed; it commits only once session 2 is seen
// BLOCKED on it. Session 2 (the new body) first waits until session 1 has an open write transaction, so a slow connect can never fake the order.
const racePre = (mig) => `${reset}${mig}
INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate) VALUES
  ('${JOB}', now() - interval '1 day', now() - interval '1 day', 5, 0, 0, NULL);`
const RACE_PRE = racePre(MIG)
// the table is EMPTY (as created by 20261125120000): session 1's INSERT is a new row that no read of session 2 can see until it commits
const racePreEmpty = (mig) => `${reset}${mig}`
const RACE_PRE_EMPTY = racePreEmpty(MIG)
const RACE_WAIT_FOR_S2 = `
DO $w$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s2' AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race did not happen: s2 never blocked on s1';
END $w$;`
const RACE_WAIT_FOR_S1 = `
DO $g$ DECLARE i int; BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.application_name = 'race_s1' AND a.backend_xid IS NOT NULL) THEN RETURN; END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'race setup: s1 never wrote its cron_run_results row';
END $g$;`
const race = {
  s1: `BEGIN; INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, returned, skipped, errors, first_sqlstate, updated_at)
    VALUES ('${JOB}', now(), clock_timestamp(), 4, 0, 2, '23514', now())
    ON CONFLICT (job_name) DO UPDATE SET run_started_at = EXCLUDED.run_started_at, run_finished_at = EXCLUDED.run_finished_at, returned = EXCLUDED.returned,
      skipped = EXCLUDED.skipped, errors = EXCLUDED.errors, first_sqlstate = EXCLUDED.first_sqlstate, updated_at = EXCLUDED.updated_at;
    ${RACE_WAIT_FOR_S2} COMMIT;`,
  s2: `${RACE_WAIT_FOR_S1} SELECT public.cron_return_due_borrowed();`,
}
const raceCheck = assert(`EXISTS (SELECT 1 FROM public.cron_run_result_history WHERE job_name = '${JOB}' AND errors = 2 AND first_sqlstate = '23514' AND returned = 4)
          AND (SELECT count(*) FROM public.cron_run_results WHERE job_name = '${JOB}') = 1 AND (SELECT errors FROM public.cron_run_results WHERE job_name = '${JOB}') = 0`,
  'race: the failing result of the in-flight old-body call was overwritten without reaching the history')
const LOCK_BACK = /    LOCK TABLE public\.cron_run_results IN SHARE ROW EXCLUSIVE MODE;\n/
const SEED_BACK = /-- Seed: every result[\s\S]*?ON CONFLICT \(job_name, run_started_at\) DO NOTHING;\n/
const PRESERVE_BACK = /  -- #2063: BEFORE the upsert below overwrites it[\s\S]*?kept in the history';\n  END;\n\n/
const noMigVerify = (sql) => mutate(sql, /DO \$verify_run_results_history\$[\s\S]*?\$verify_run_results_history\$;/, '', 'strip the migration postcondition')

// a later migration's body: the same header and ACL, another body
const later = `${reset}
CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $f$ BEGIN RETURN 0; /* a later migration */ END $f$;
REVOKE ALL ON FUNCTION public.cron_return_due_borrowed() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed() TO service_role;
CREATE TABLE rbproof.later_md5 AS SELECT md5(prosrc) AS src FROM pg_proc WHERE oid = 'public.cron_return_due_borrowed()'::regprocedure;
`
const laterKept = (who) => assert(`(SELECT ${FN}) = (SELECT src FROM rbproof.later_md5)`, `${who} overwrote a later cron_return_due_borrowed`)

// compat (a): a call still running the OLD body (it started before the migration) writes cron_run_results, whose key the migration did not change
const compatOld = `${applyMig}${reset}
INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, errors, first_sqlstate) VALUES ('${JOB}', now() - interval '10 hours', now() - interval '10 hours', 3, '55P03');
INSERT INTO public.cron_run_results (job_name, run_started_at, run_finished_at, errors, first_sqlstate) VALUES ('${JOB}', now() - interval '10 hours', now() - interval '10 hours', 3, '55P03');
${M1_CRON}
SELECT public.cron_return_due_borrowed();
${assert(`(SELECT ${FN}) = '${M1_MD5}'
          AND (SELECT count(*) FROM public.cron_run_results WHERE job_name = '${JOB}') = 1 AND (SELECT errors FROM public.cron_run_results WHERE job_name = '${JOB}') = 0
          AND (SELECT count(*) FROM public.cron_run_result_history WHERE job_name = '${JOB}') = 1`, 'compat: a call of the old body lost its cron_run_results row (or wrote history)')}
`
// compat (b): a call of the NEW body whose history table is gone (the rollback dropped it) still writes cron_run_results and raises nothing
const compatNew = `${applyMig}${reset}
DROP TABLE public.cron_run_result_history;
SELECT public.cron_return_due_borrowed();
${assert(`(SELECT ${FN}) = '${M3_MD5}' AND (SELECT count(*) FROM public.cron_run_results WHERE job_name = '${JOB}') = 1`, 'compat: a call of the new body without its history table lost its cron_run_results row')}
`

export default {
  fixture,
  payload: '-- the fixture carries the world: nothing more to apply',
  arms: [
    {
      name: 'rollback: after the migration, a scheduled failing run and a manual clean call (two history rows, one cron_run_results row), the runbook (run twice, each run commits) restores the 20261125120000 catalogue, drops the history, leaves cron_run_results untouched, the restored job runs; the migration re-applies',
      inject: forward + twice(RUNBOOK) + rolledBack + afterRollback,
      expect: 'pass',
    },
    {
      name: 're-run: the migration applied twice passes (its guard accepts its own body)',
      inject: applyMig + applyMig,
      expect: 'pass',
    },
    {
      name: 'guard: a cron_return_due_borrowed that is neither the migration body nor the restored one (a later migration) makes the runbook raise before it changes anything',
      inject: applyMig + later + RUNBOOK,
      expectError: 'cron_run_result_history rollback refused, nothing was changed',
    },
    {
      name: 'guard: a cron_return_due_borrowed that is neither the 20261125120000 body nor the migration body makes the migration raise before it changes anything',
      inject: later + MIG,
      expectError: 'cron_run_result_history migration refused, nothing was changed',
    },
    {
      name: 'seed: a failing run only in cron_run_results before the apply is in the history after it, and a later manual call does not erase it',
      inject: seed,
      expect: 'pass',
    },
    {
      name: 'in-flight: a failing result left in cron_run_results by the old body after the apply is copied into the history by the next call of the new body',
      inject: inFlight,
      expect: 'pass',
    },
    {
      name: 'race: an old-body call has upserted a failing result and is still open; the new-body call waits on the table lock, re-reads the committed row and keeps it in the history before overwriting it',
      inject: RACE_PRE,
      race,
      check: raceCheck,
      expect: 'pass',
    },
    {
      name: 'race (empty table, R5-B1): an old-body call has INSERTED the first cron_run_results row and is still open (no committed row to lock); the new-body call waits on the table lock, then keeps the failing row in the history and leaves its own row in cron_run_results',
      inject: RACE_PRE_EMPTY,
      race,
      check: raceCheck,
      expect: 'pass',
    },
    {
      name: 'compat (a): a call of the OLD body after the migration still writes its cron_run_results row (the key is unchanged) and no history row',
      inject: compatOld,
      expect: 'pass',
    },
    {
      name: 'compat (b): a call of the NEW body after the history table is dropped still writes its cron_run_results row and raises nothing',
      inject: compatNew,
      expect: 'pass',
    },
    {
      name: 'control: the same runbook without its guard overwrites the later body (the guard is what stops it)',
      inject: applyMig + later + mutate(RUNBOOK, GUARD, '', 'strip the guard'),
      check: laterKept('rollback'),
      expectError: 'rollback overwrote a later cron_return_due_borrowed',
    },
    {
      name: 'control: the migration without its guard overwrites a later body (the guard is what stops it)',
      inject: later + mutate(MIG, MIG_GUARD, '', 'strip the migration guard'),
      check: laterKept('migration'),
      expectError: 'migration overwrote a later cron_return_due_borrowed',
    },
    {
      name: 'control: without the seed the migration postcondition names the legacy row that has no history row',
      inject: legacyFailing + mutate(MIG, SEED_BACK, '', 'strip the seed'),
      expectError: 'a cron_run_results row has no matching cron_run_result_history row',
    },
    {
      name: 'control: without the seed and without a postcondition the failing nightly run is not in the history after the apply',
      inject: legacyFailing + noMigVerify(mutate(MIG, SEED_BACK, '', 'strip the seed')) + seedCheck,
      expectError: 'seed: a legacy row written before the apply is not in the history',
    },
    {
      name: 'control: without the preserve sub-block the migration postcondition names it',
      inject: mutate(MIG, PRESERVE_BACK, '', 'strip the preserve sub-block'),
      expectError: 'does not carry both run-result upserts, the preserve-before-overwrite copy',
    },
    {
      name: 'control: without the preserve sub-block (and no postcondition) the old-body failing result is erased by the next call',
      inject: reset + noMigVerify(mutate(MIG, PRESERVE_BACK, '', 'strip the preserve sub-block')) + inFlightTail,
      expectError: 'in-flight: the failing result written by the old body was erased',
    },
    {
      name: 'control: without the LOCK TABLE the migration postcondition names the preserve step',
      inject: mutate(MIG, LOCK_BACK, '', 'strip the table lock'),
      expectError: 'does not carry both run-result upserts, the preserve-before-overwrite copy',
    },
    {
      name: 'control: the same race WITHOUT the LOCK TABLE (postcondition stripped): the preserve read sees the stale committed row, the legacy upsert overwrites the in-flight failing result, the history lacks it',
      inject: racePre(noMigVerify(mutate(MIG, LOCK_BACK, '', 'strip the table lock'))),
      race,
      check: raceCheck,
      expectError: 'race: the failing result of the in-flight old-body call was overwritten without reaching the history',
    },
    {
      name: 'control (empty table): the same race WITHOUT the LOCK TABLE (postcondition stripped): the preserve read finds no committed row, the legacy upsert waits for the in-flight INSERT and overwrites it, the history lacks it',
      inject: racePreEmpty(noMigVerify(mutate(MIG, LOCK_BACK, '', 'strip the table lock'))),
      race,
      check: raceCheck,
      expectError: 'race: the failing result of the in-flight old-body call was overwritten without reaching the history',
    },
    {
      name: 'control: without the DROP TABLE the runbook postcondition says the history still exists',
      inject: forward + mutate(RUNBOOK, DROP_BACK, '', 'keep the history table'),
      expectError: 'cron_run_result_history still exists',
    },
    {
      name: 'control: without the DROP TABLE and without a postcondition the catalogue comparison names the history table',
      inject: forward + twice(noVerify(mutate(RUNBOOK, DROP_BACK, '', 'keep the history table'))),
      check: rolledBack,
      expectError: 'rollback: a 20261125120000 fact is missing or changed:\n  history none',
    },
    {
      name: 'control: without the body restore the runbook postcondition names the body',
      inject: forward + mutate(RUNBOOK, BODY_BACK, '', 'keep the migration body'),
      expectError: 'cron prosrc md5 is not the 20261125120000 one',
    },
    {
      name: 'control: without the body restore and without a postcondition the catalogue comparison names it',
      inject: forward + twice(noVerify(mutate(RUNBOOK, BODY_BACK, '', 'keep the migration body'))),
      check: rolledBack,
      expectError: 'rollback: a 20261125120000 fact is missing or changed',
    },
  ],
}
