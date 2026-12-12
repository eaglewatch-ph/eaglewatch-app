// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the hand-run rollback of the loan follow-ups, M1 (20261125120000, the return_status_audit_id link, its guard, cron_run_results, the replaced
// gm_return_borrowed / cron_return_due_borrowed) and M2 (20261125120100, loans by borrowing detachment, the link predicate in compute_deployment_stats):
// docs/runbooks/2026-11-25-loan-followups-rollback.sql. The runbook is executed itself, against a throwaway Postgres, TWICE (its header promises it), and
// the two migrations are applied AGAIN afterwards. Both migrations are applied as written (their files are read, not retyped).
//
// THE WORLD (the TEMPLATE, built once). The one of 20261118120300-return-now-filed-rollback.mjs, taken to production's state just before M1: the windows
// world (imported, not retyped) with migration D (20261118120300) applied, plus the two function bodies M1 replaces, read out of the migrations that wrote
// them (gm_return_borrowed of 20261118120100, cron_return_due_borrowed of 20261122120000). On it, synthetic loans:
//   L1  a Return now by an admin on day-3 (flip by the same admin, instant equal to returned_at): the link rule and the restored rule both call it filed
//   L3  a stamp-only return on day-3 (no flip): never linked; with L1 the day's loans_started / loans_returned have two loans of ONE detachment
//   L2  130 days ago (older than any nightly window), returned by a job (no actor) with TWO identical borrowed -> on_duty flips: the restored rule calls
//       BOTH filed (one loan matches two flips), the M1 fill finds two candidates and leaves it unlinked, so under the link rule both are UNFILED
//   C1  an open loan due since yesterday (the nightly job returns it AFTER M1 / M2), C2 an open loan not due yet (made due after the rollback)
// The statistics of those days are computed by D's compute and a baseline is recorded: the whole public catalogue (rbproof.objects2(): functions with
// body md5, comment, SET clauses and ACL; tables, columns, indexes, constraints, triggers, policies) and every stored statistic of the closed days.
//
//   rollback  M1 + M2 applied (the forward state is asserted: stored link values, det:% rows whose sums equal the totals, status_change_unfiled of the
//             ambiguous day now 2, cron_run_results written by a real run of the job), then the runbook runs TWICE and COMMITS: the catalogue equals the
//             baseline exactly (no leftover, nothing missing), every stored statistic of a closed day equals the baseline (the det:% rows are gone and
//             status_change_unfiled of the ambiguous day is back to 0, which only the reverse reconciliation does), the second run changes nothing; the
//             restored cron_return_due_borrowed really runs (it returns C2 and touches no dropped object). Then M1 and M2 are applied again: the same
//             links, the same statistics, the same catalogue as the first forward state.
//   controls  a runbook that skips the reverse reconciliation (the stored values catch it), one that keeps the det:% rows, one that keeps cron_run_results
//             (both stopped by the runbook's own postcondition), and a later body of compute_deployment_stats (the runbook's first block refuses,
//             and without that block it overwrites the later body).
import fs from 'node:fs'
import rbw from './20261111100101-stats-import-windows-rollback.mjs'
import { assert, slice } from './lib/kit.mjs'

const MIGD = fs.readFileSync('supabase/migrations/20261118120300_stats_loan_return_filed.sql', 'utf8')
const MIGM1 = fs.readFileSync('supabase/migrations/20261125120000_loan_return_status_audit_link.sql', 'utf8')
const MIGM2 = fs.readFileSync('supabase/migrations/20261125120100_stats_loans_by_detachment.sql', 'utf8')
const MIGM3 = fs.readFileSync('supabase/migrations/20261201120000_cron_run_results_history.sql', 'utf8')   // #2063: one run-result row per run, on top of M1
const GM_RETURN = slice('supabase/migrations/20261118120100_gm_return_borrowed.sql', 'CREATE OR REPLACE FUNCTION public.gm_return_borrowed(', 'GRANT EXECUTE ON FUNCTION public.gm_return_borrowed(')
const CRON_RETURN = slice('supabase/migrations/20261122120000_cron_return_due_borrowed_error_report.sql', 'CREATE OR REPLACE FUNCTION public.cron_return_due_borrowed()', 'GRANT EXECUTE ON FUNCTION public.cron_return_due_borrowed()')
const RUNBOOK = fs.readFileSync('docs/runbooks/2026-11-25-loan-followups-rollback.sql', 'utf8')

const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`
// 10:00 Philippine time on the day n days ago: well inside the PHT day, whatever time the arm runs
const PHT = (n) => `(((${TODAY} - ${n}) + time '10:00') AT TIME ZONE 'Asia/Manila')`
const E = (n) => `d0d0d0d0-0000-4000-8000-${String(n).padStart(12, '0')}`   // guards
const L = (n) => `e0e0e0e0-0000-4000-8000-${String(n).padStart(12, '0')}`   // loans
const ADMIN = '00000000-0000-0000-0000-0000000000a1'
const DET_HOME = 'a7a7a7a7-0000-4000-8000-000000000002'   // the windows world's two detachments
const DET_BORROWER = 'a7a7a7a7-0000-4000-8000-000000000003'

// the world right after 20261111100100 (the windows spec's preB + migration B)
const worldAfterWindows = rbw.arms[0].inject

// ---- the world just before M1 (the template) ------------------------------------------------------------------------------------------
const worldBeforeM1 = `
-- the throwaway database has no planner statistics: every statistics expansion would be JIT-compiled (~150 ms a call), so compile nothing
SET jit = off;
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS returned_by uuid;
-- gm_closed_store_conflict is a different migration's: a stand-in that finds no conflict (the restore branch of the nightly job calls it)
CREATE FUNCTION public.gm_closed_store_conflict(p_status text, p_det uuid, p_to text, p_prior uuid, p_x boolean DEFAULT false) RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT NULL::jsonb $$;
${GM_RETURN}
${CRON_RETURN}

INSERT INTO public.employees (id, employee_type, guard_code, full_name, status, detachment_id, start_date) VALUES
  ('${E(1)}', 'guard', 'LF1', 'lf one',   'on_duty',  '${DET_HOME}',     '2025-01-01'),
  ('${E(2)}', 'guard', 'LF2', 'lf two',   'on_duty',  '${DET_HOME}',     '2025-01-01'),
  ('${E(3)}', 'guard', 'LF3', 'lf three', 'borrowed', '${DET_BORROWER}', '2025-01-01'),
  ('${E(4)}', 'guard', 'LF4', 'lf four',  'borrowed', '${DET_BORROWER}', '2025-01-01'),
  ('${E(5)}', 'guard', 'LF5', 'lf five',  'on_duty',  '${DET_HOME}',     '2025-01-01');
INSERT INTO public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, review_status, effective_date, expected_return,
                                           prior_status, prior_detachment_id, borrowed_to_detachment_id, returned_at, returned_by) VALUES
  ('${L(1)}', '${ADMIN}', '${E(1)}', '${DET_HOME}', 'on_duty_borrowed', 'borrowed', ${TODAY} - 6,   ${TODAY} - 4, 'on_duty', '${DET_HOME}', '${DET_BORROWER}', ${PHT(3)}, '${ADMIN}'),
  ('${L(3)}', '${ADMIN}', '${E(5)}', '${DET_HOME}', 'on_duty_borrowed', 'borrowed', ${TODAY} - 6,   ${TODAY} - 4, 'on_duty', '${DET_HOME}', '${DET_BORROWER}', ${PHT(3)} + interval '2 hours', '${ADMIN}'),
  ('${L(2)}', '${ADMIN}', '${E(2)}', '${DET_HOME}', 'on_duty_borrowed', 'borrowed', ${TODAY} - 135, ${TODAY} - 131, 'on_duty', '${DET_HOME}', NULL,            ${PHT(130)}, NULL),
  ('${L(4)}', '${ADMIN}', '${E(3)}', '${DET_HOME}', 'on_duty_borrowed', 'borrowed', ${TODAY} - 10,  ${TODAY} - 1, 'on_duty', '${DET_HOME}', '${DET_BORROWER}', NULL, NULL),
  ('${L(5)}', '${ADMIN}', '${E(4)}', '${DET_HOME}', 'on_duty_borrowed', 'borrowed', ${TODAY} - 10,  ${TODAY} + 5, 'on_duty', '${DET_HOME}', '${DET_BORROWER}', NULL, NULL);
-- the flips: L1's by the same admin at the instant of the return; L2's TWICE (two identical rows); L3 has none (a stamp only)
INSERT INTO public.employees_status_audit (employee_id, old_status, new_status, changed_by, changed_at) VALUES
  ('${E(1)}', 'borrowed', 'on_duty', '${ADMIN}', ${PHT(3)}),
  ('${E(2)}', 'borrowed', 'on_duty', NULL, ${PHT(130)}),
  ('${E(2)}', 'borrowed', 'on_duty', NULL, ${PHT(130)});

-- D applied for real, then the statistics of the days the scenario lives on (D's compute: the OLD inference decides "filed")
${MIGD}
DO $c$ DECLARE d date; BEGIN
  FOR d IN SELECT DISTINCT x FROM unnest(ARRAY[${TODAY} - 135, ${TODAY} - 130, ${TODAY} - 10, ${TODAY} - 6, ${TODAY} - 3]) x LOOP PERFORM public.compute_deployment_stats(d); END LOOP;
END $c$;

CREATE FUNCTION rbproof.sv(p_day date, p_key text, p_dim text) RETURNS numeric LANGUAGE sql STABLE AS $f$
  SELECT value FROM public.deployment_stat_daily WHERE day = p_day AND metric_key = p_key AND dim = p_dim AND source = 'app'
$f$;
-- the baseline: the whole public catalogue and every stored statistic of a closed day
CREATE TABLE rbproof.lf_objects AS SELECT * FROM rbproof.objects2();
CREATE TABLE rbproof.lf_stats AS SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily WHERE day < ${TODAY};

-- the baseline is not vacuous: the figures the scenario depends on
${assert(`rbproof.sv(${TODAY} - 130, 'status_change_unfiled', 'total') = 0 AND rbproof.sv(${TODAY} - 3, 'status_change_unfiled', 'total') = 0`,
  'fixture: the restored (instant + actor) rule does not call both flips of the ambiguous loan and the Return now flip filed')}
${assert(`rbproof.sv(${TODAY} - 6, 'loans_started', 'total') = 2 AND rbproof.sv(${TODAY} - 3, 'loans_returned', 'total') = 2 AND rbproof.sv(${TODAY} - 10, 'loans_started', 'total') = 2
          AND rbproof.sv(${TODAY} - 135, 'loans_started', 'total') = 1 AND rbproof.sv(${TODAY} - 130, 'loans_returned', 'total') = 1`, 'fixture: the loan totals of D are not the scenario')}
${assert(`NOT EXISTS (SELECT 1 FROM public.deployment_stat_daily WHERE metric_key IN ('loans_started', 'loans_returned') AND dim <> 'total')`, 'fixture: a detachment row exists before M2')}
${assert(`(SELECT count(*) FROM public.employees_status_audit WHERE employee_id = '${E(2)}' AND old_status = 'borrowed' AND new_status = 'on_duty') = 2`, 'fixture: the ambiguous loan has not two flips')}
`

// ---- the steps -----------------------------------------------------------------------------------------------------------------------------
const applyM1M2 = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
${MIGM1}
${MIGM2}
`

// M1 + M2 are in: the stored values the migrations promise (the same function asserts the SECOND forward state, after the re-apply, where C2 is linked too)
const forwardAsserts = (label, unlinked = [L(2), L(3), L(5)]) => `
${assert(`(SELECT return_status_audit_id FROM public.guard_movement_reports WHERE id = '${L(1)}') = (SELECT id FROM public.employees_status_audit WHERE employee_id = '${E(1)}' AND old_status = 'borrowed')`, `${label}: L1 is not linked to its flip`)}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE id IN (${unlinked.map((x) => `'${x}'`).join(', ')}) AND return_status_audit_id IS NOT NULL) = 0`, `${label}: an ambiguous, stamp-only or open loan was linked`)}
${assert(`rbproof.sv(${TODAY} - 130, 'status_change_unfiled', 'total') = 2 AND rbproof.sv(${TODAY} - 130, 'status_change_unfiled', 'on_duty') = 2`, `${label}: status_change_unfiled of the ambiguous day is not 2 under the link rule`)}
${assert(`rbproof.sv(${TODAY} - 3, 'status_change_unfiled', 'total') = 0`, `${label}: the linked Return now flip is unfiled`)}
${assert(`rbproof.sv(${TODAY} - 6, 'loans_started', 'det:${DET_BORROWER}') = 2 AND rbproof.sv(${TODAY} - 3, 'loans_returned', 'det:${DET_BORROWER}') = 2
          AND rbproof.sv(${TODAY} - 135, 'loans_started', 'det:none') = 1 AND rbproof.sv(${TODAY} - 130, 'loans_returned', 'det:none') = 1
          AND rbproof.sv(${TODAY} - 10, 'loans_started', 'det:${DET_BORROWER}') = 2`, `${label}: a loan figure per detachment is not the scenario one`)}
${assert(`NOT EXISTS (SELECT 1 FROM public.deployment_stat_daily t WHERE t.source = 'app' AND t.metric_key IN ('loans_started', 'loans_returned') AND t.dim = 'total' AND t.day < ${TODAY}
                       AND t.value <> (SELECT coalesce(sum(d.value), 0) FROM public.deployment_stat_daily d WHERE d.day = t.day AND d.source = 'app' AND d.metric_key = t.metric_key AND d.dim <> 'total'))`,
  `${label}: a loan total is not the sum of its detachment rows`)}
${assert(`to_regclass('public.cron_run_results') IS NOT NULL AND to_regprocedure('public._recompute_status_change_unfiled(date)') IS NOT NULL
          AND to_regprocedure('public.guard_movement_reports_guard_return_audit_link()') IS NOT NULL
          AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_guard_movement_reports_guard_return_audit_link')`, `${label}: an M1 / M2 object is missing`)}
${assert(`pg_get_function_result('public._deployment_stat_loan_day_counts(date)'::regprocedure) = 'TABLE(metric_key text, dim text, value numeric)'`, `${label}: the helper does not return the dim`)}
${assert(`(SELECT count(*) FROM rbproof.objects2() o JOIN rbproof.lf_objects b USING (kind, ident) WHERE o.kind = 'function' AND o.def <> b.def
            AND o.ident IN ('compute_deployment_stats(date)', '_deployment_stat_loan_day_counts(date)', '_backfill_loan_figures(date,date)', 'cron_return_due_borrowed()', 'gm_return_borrowed(uuid,boolean)')) = 5`,
  `${label}: not all five replaced functions differ from their pre-M1 bodies`)}
`

// the real nightly job, once: C1 is due. It returns the guard, links the flip it wrote and records its own run
const cronForward = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
CREATE TABLE rbproof.lf_cron1 AS SELECT public.cron_return_due_borrowed() AS n;
${assert(`(SELECT n FROM rbproof.lf_cron1) >= 1 AND (SELECT returned_at FROM public.guard_movement_reports WHERE id = '${L(4)}') IS NOT NULL
          AND (SELECT status FROM public.employees WHERE id = '${E(3)}') = 'on_duty'`, 'forward: the nightly job did not return the due loan')}
${assert(`(SELECT return_status_audit_id FROM public.guard_movement_reports WHERE id = '${L(4)}') = (SELECT max(id) FROM public.employees_status_audit WHERE employee_id = '${E(3)}')`, 'forward: the job did not store the link of the flip it wrote')}
${assert(`(SELECT returned FROM public.cron_run_results WHERE job_name = 'borrowed-auto-return') = (SELECT n FROM rbproof.lf_cron1)
          AND (SELECT errors FROM public.cron_run_results WHERE job_name = 'borrowed-auto-return') = 0
          AND (SELECT first_sqlstate FROM public.cron_run_results WHERE job_name = 'borrowed-auto-return') IS NULL`, 'forward: the job stored no run result')}
-- the forward state, for the re-apply to equal
CREATE TABLE rbproof.lf_fwd_objects AS SELECT * FROM rbproof.objects2();
CREATE TABLE rbproof.lf_fwd_stats AS SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily WHERE day < ${TODAY};
`

// #2063 on top of M1 + M2: the cron body of 20261201120000 and its per-run history table, with a scheduled failing run and a manual call (two history rows)
const withHistory = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
${MIGM3}
SELECT public.cron_return_due_borrowed();
INSERT INTO public.cron_run_result_history (job_name, run_started_at, run_finished_at, errors) VALUES ('borrowed-auto-return', now() - interval '10 hours', now() - interval '10 hours', 3);
${assert(`(SELECT count(*) FROM public.cron_run_result_history WHERE job_name = 'borrowed-auto-return') >= 2 AND (SELECT count(*) FROM public.cron_run_results WHERE job_name = 'borrowed-auto-return') = 1`, 'history: the history table does not hold the rows of the job (or cron_run_results holds several)')}
`

// ---- helpers (the shapes of the sibling specs) --------------------------------------------------------------------------------------------
function mutate(sql, re, to, label) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${label}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const none = (selectSql, msg) => `DO $t$ DECLARE n int; r text; BEGIN
  SELECT count(*), string_agg(q.line, E'\\n  ' ORDER BY q.line) INTO n, r FROM (SELECT line FROM (${selectSql}) s(line) ORDER BY line LIMIT 8) q;
  IF n > 0 THEN RAISE EXCEPTION '${msg}:%', E'\\n  ' || r; END IF; END $t$;`
const diff = (a, b) => `SELECT x.kind || ' ' || x.ident || ' => ' || coalesce(x.def, '') FROM (SELECT kind, ident, def FROM ${a} EXCEPT SELECT kind, ident, def FROM ${b}) x`
const statsDiff = (a, b) => `SELECT r.day || ' ' || r.metric_key || ' [' || r.dim || '] ' || r.value || ' ' || r.source || ' est ' || r.estimated FROM ((${a}) EXCEPT (${b})) r`
const STATS = `SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily WHERE day < ${TODAY}`
const VERIFY = /DO \$verify_rollback\$[\s\S]*?\$verify_rollback\$;/
const RECONCILE = /-- replay-ok: hand-run script, never replayed; the difference set is empty on a database without loans\.\nDO \$reverse_reconcile\$[\s\S]*?\$reverse_reconcile\$;/
const GUARD = /DO \$guard_rollback\$[\s\S]*?\$guard_rollback\$;/
const twice = (script) => `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
${script}
CREATE TABLE rbproof.lf_after1_objects AS SELECT * FROM rbproof.objects2();
CREATE TABLE rbproof.lf_after1_stats AS SELECT day, metric_key, dim, value, source, estimated FROM public.deployment_stat_daily WHERE day < ${TODAY};
${script}
`

// what the rolled-back world must be: the baseline, in every object and every stored number
const rolledBack = `
-- the value only the reverse reconciliation puts back: the ambiguous day's status_change_unfiled under the restored rule
${assert(`rbproof.sv(${TODAY} - 130, 'status_change_unfiled', 'total') = 0 AND rbproof.sv(${TODAY} - 130, 'status_change_unfiled', 'on_duty') IS NULL`,
  'rollback: status_change_unfiled of the ambiguous day is still the link-era value')}
${assert(`NOT EXISTS (SELECT 1 FROM public.deployment_stat_daily WHERE source = 'app' AND metric_key IN ('loans_started', 'loans_returned') AND dim <> 'total')`, 'rollback: detachment rows of the loan keys remain')}
${assert(`rbproof.sv(${TODAY} - 6, 'loans_started', 'total') = 2 AND rbproof.sv(${TODAY} - 3, 'loans_returned', 'total') = 2 AND rbproof.sv(${TODAY} - 130, 'loans_returned', 'total') = 1`, 'rollback: a loan total did not stay')}
${none(statsDiff(STATS, 'SELECT day, metric_key, dim, value, source, estimated FROM rbproof.lf_stats'), 'rollback: a stored statistic is not the pre-M1 one')}
${none(statsDiff('SELECT day, metric_key, dim, value, source, estimated FROM rbproof.lf_stats', STATS), 'rollback: a pre-M1 statistic is missing')}
${none(diff('rbproof.lf_objects', 'rbproof.objects2()'), 'rollback: a pre-M1 object is missing or changed')}
${none(diff('rbproof.objects2()', 'rbproof.lf_objects'), 'rollback: an object that did not exist before M1 is still there')}
${assert(`to_regclass('public.cron_run_results') IS NULL AND to_regclass('public.cron_run_result_history') IS NULL AND to_regprocedure('public._recompute_status_change_unfiled(date)') IS NULL
          AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND attname = 'return_status_audit_id' AND NOT attisdropped)
          AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.guard_movement_reports'::regclass AND attname = 'returned_by' AND NOT attisdropped)`, 'rollback: the link column, cron_run_results or the helper is still there, or returned_by is gone')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE id IN ('${L(1)}', '${L(2)}', '${L(3)}', '${L(4)}', '${L(5)}')) = 5
          AND (SELECT returned_by FROM public.guard_movement_reports WHERE id = '${L(1)}') = '${ADMIN}'
          AND (SELECT returned_at FROM public.guard_movement_reports WHERE id = '${L(4)}') IS NOT NULL`, 'rollback: the runbook touched the loans (returned_by and the nightly job return must stay)')}
-- the second run changed nothing
${none(statsDiff(STATS, 'SELECT day, metric_key, dim, value, source, estimated FROM rbproof.lf_after1_stats'), 'rollback: the second run changed the stored statistics')}
${none(statsDiff('SELECT day, metric_key, dim, value, source, estimated FROM rbproof.lf_after1_stats', STATS), 'rollback: the second run removed a stored statistic')}
${none(diff('rbproof.lf_after1_objects', 'rbproof.objects2()'), 'rollback: the second run changed the catalogue (altered or removed)')}
${none(diff('rbproof.objects2()', 'rbproof.lf_after1_objects'), 'rollback: the second run changed the catalogue (added)')}
`

// ---- the runs ---------------------------------------------------------------------------------------------------------------------------------
// M1 + M2 applied on the template's world, the job run once, the forward state asserted
const forward = applyM1M2 + forwardAsserts('forward') + cronForward

// after the rollback: C2 falls due, and the RESTORED job runs (it must not touch the dropped link column or cron_run_results)
const cronAfterRollback = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
UPDATE public.guard_movement_reports SET expected_return = ${TODAY} - 1 WHERE id = '${L(5)}';
CREATE TABLE rbproof.lf_cron2 AS SELECT public.cron_return_due_borrowed() AS n;
${assert(`(SELECT n FROM rbproof.lf_cron2) >= 1 AND (SELECT returned_at FROM public.guard_movement_reports WHERE id = '${L(5)}') IS NOT NULL
          AND (SELECT status FROM public.employees WHERE id = '${E(4)}') = 'on_duty'`, 'rollback: the restored nightly job did not return the due loan')}
`

// M1 + M2 again: the same links (and C2's, written while the column was gone), the same stored statistics, the same catalogue
const reapply = applyM1M2 + forwardAsserts('re-apply', [L(2), L(3)]) + `
${assert(`(SELECT return_status_audit_id FROM public.guard_movement_reports WHERE id = '${L(4)}') = (SELECT max(id) FROM public.employees_status_audit WHERE employee_id = '${E(3)}')
          AND (SELECT return_status_audit_id FROM public.guard_movement_reports WHERE id = '${L(5)}') = (SELECT max(id) FROM public.employees_status_audit WHERE employee_id = '${E(4)}')`,
  're-apply: the history fill did not link the two returns of the job')}
${none(statsDiff(STATS, 'SELECT day, metric_key, dim, value, source, estimated FROM rbproof.lf_fwd_stats'), 're-apply: a stored statistic is not the first forward one')}
${none(statsDiff('SELECT day, metric_key, dim, value, source, estimated FROM rbproof.lf_fwd_stats', STATS), 're-apply: a first-forward statistic is missing')}
${none(diff('rbproof.lf_fwd_objects', 'rbproof.objects2()'), 're-apply: a first-forward object is missing or changed')}
${none(diff('rbproof.objects2()', 'rbproof.lf_fwd_objects'), 're-apply: an object the first forward state lacks')}
`

// a later migration's compute: same header and ACL as the migrations', a different body
const laterCompute = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s'
AS $$ BEGIN RETURN 0; /* a later migration */ END $$;
REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;
CREATE TABLE rbproof.lf_later_md5 AS SELECT md5(prosrc) AS src FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure;
`
const checkLaterKept = assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = (SELECT src FROM rbproof.lf_later_md5)`,
  'rollback overwrote a later compute_deployment_stats')

const RB_NO_RECONCILE = mutate(RUNBOOK, RECONCILE, '', 'strip the reverse reconciliation')
const RB_KEEPS_ROWS = mutate(RUNBOOK, /DELETE FROM public\.deployment_stat_daily WHERE source = 'app' AND metric_key IN \('loans_started', 'loans_returned'\) AND dim LIKE 'det:%';\n/, '', 'keep the det rows')
const RB_KEEPS_TABLE = mutate(RUNBOOK, /DROP TABLE IF EXISTS public\.cron_run_results;\n/, '', 'keep cron_run_results')
const RB_KEEPS_HISTORY = mutate(RUNBOOK, /DROP TABLE IF EXISTS public\.cron_run_result_history;[^\n]*\n/, '', 'keep cron_run_result_history')
const noVerify = (sql) => mutate(sql, VERIFY, '', 'strip the postcondition')

export default {
  fixture: rbw.fixture,
  // the windows world is rebuilt here, in the template, ONCE (its template, the payload the arms add, then its injected migration), then the pre-M1 world
  template: [rbw.template, rbw.payload, worldAfterWindows, worldBeforeM1].join('\n'),
  payload: '-- the template carries the world: nothing more to apply',
  arms: [
    {
      name: 'rollback: after M1 + M2 and a real nightly run, the runbook (run twice, each run commits) restores the catalogue and every stored statistic to the pre-M1 state; the restored job runs; M1 + M2 re-apply to the same forward state',
      inject: forward + twice(RUNBOOK) + rolledBack + cronAfterRollback + reapply,
      expect: 'pass',
    },
    {
      name: 'history: with 20261201120000 (the per-run history table, two rows of the job) applied on top, the runbook still restores the pre-M1 catalogue exactly (the history table is dropped too)',
      inject: forward + withHistory + twice(RUNBOOK) + rolledBack + cronAfterRollback,
      expect: 'pass',
    },
    {
      name: 'guard: a compute_deployment_stats that is neither the M2 body nor the restored one (a later migration) makes the runbook raise before it changes anything',
      inject: applyM1M2 + laterCompute + RUNBOOK,
      expectError: 'loan follow-ups rollback refused, nothing was changed',
    },
    {
      name: 'control: the same runbook without its first block overwrites the later compute (the guard is what stops it)',
      inject: applyM1M2 + laterCompute + mutate(RUNBOOK, GUARD, '', 'strip the guard'),
      check: checkLaterKept,
      expectError: 'rollback overwrote a later compute_deployment_stats',
    },
    {
      name: 'control: without the reverse reconciliation the ambiguous day keeps its link-era status_change_unfiled (only the stored values show it)',
      inject: forward + twice(RB_NO_RECONCILE),
      check: rolledBack,
      expectError: 'status_change_unfiled of the ambiguous day is still the link-era value',
    },
    {
      name: 'control: without the det:% row delete the runbook postcondition names the rows',
      inject: forward + RB_KEEPS_ROWS,
      expectError: 'det:% rows remain',
    },
    {
      name: 'control: without the det:% row delete and without a postcondition the stored-statistics comparison names them',
      inject: forward + twice(noVerify(RB_KEEPS_ROWS)),
      check: rolledBack,
      expectError: 'rollback: detachment rows of the loan keys remain',
    },
    {
      name: 'control: without the cron_run_results drop the runbook postcondition says it still exists',
      inject: forward + RB_KEEPS_TABLE,
      expectError: 'cron_run_results still exists',
    },
    {
      name: 'control: without the cron_run_result_history drop (20261201120000 applied) the runbook postcondition says it still exists',
      inject: forward + withHistory + RB_KEEPS_HISTORY,
      expectError: 'cron_run_result_history still exists',
    },
  ],
}
