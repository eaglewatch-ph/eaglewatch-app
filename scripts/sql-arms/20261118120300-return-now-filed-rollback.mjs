// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
// Arms for the hand-run rollback of PR 4b migration D (20261118120300, a Return now counts as filed + loans_started / loans_returned):
// docs/runbooks/2026-11-18-return-now-filed-rollback.sql. The runbook is executed itself, against a throwaway Postgres, TWICE (its header promises it).
//
// THE WORLD. The one of 20261111100101-stats-import-windows-rollback.mjs, taken to just AFTER 20261111100100 (that spec's "upgrade" arm injection:
// its fixture and template are imported, not retyped): compute_deployment_stats is the 20261111100100 body. This spec adds the 4b column
// guard_movement_reports.returned_by (migration B), records a BASELINE of compute (md5 of the source, the comment, the SET clauses, the ACL), adds
// two borrowed loans, and applies migration D itself.
//
//   rollback  D applied (its helper, history function and the two keys' rows exist and the compute body differs from the baseline), then the runbook runs
//             TWICE and COMMITS: compute equals the baseline in source, comment, settings and ACL (this is what the runbook's two hard-coded md5 constants
//             assert, so the constants are proven right here), the helper and the history function are gone, no row of the two keys remains, and the other
//             statistics are unchanged by the second run.
//   controls  a mutated runbook is caught: a restored compute that differs by one comment line (by the runbook's own postcondition), a runbook that keeps
//             the helper (postcondition), one that skips the row delete (postcondition).
//   guard     a compute_deployment_stats that is neither D's body nor the restored one (a later migration redefined it): the runbook's first block
//             raises BEFORE changing anything; the same runbook without that block silently overwrites the later compute (so the block is what stops it).
import fs from 'node:fs'
import rbw from './20261111100101-stats-import-windows-rollback.mjs'
import { assert } from './lib/kit.mjs'

const MIGD = fs.readFileSync('supabase/migrations/20261118120300_stats_loan_return_filed.sql', 'utf8')
const RUNBOOK = fs.readFileSync('docs/runbooks/2026-11-18-return-now-filed-rollback.sql', 'utf8')

const TODAY = `(now() AT TIME ZONE 'Asia/Manila')::date`

// the world right after 20261111100100 (the windows spec's upgrade arm = its preB + migration B), plus migration B of 4b's column
const worldAfterWindows = rbw.arms[0].inject

const baseline = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
ALTER TABLE public.guard_movement_reports ADD COLUMN IF NOT EXISTS returned_by uuid;
-- the 20261111100100 compute: what the runbook has to restore, exactly
CREATE TABLE rbproof.compute_b AS
  SELECT md5(p.prosrc) AS src, md5(coalesce(obj_description(p.oid, 'pg_proc'), '')) AS cmt, p.proconfig AS cfg, p.prosecdef AS secdef,
         (SELECT array_agg(x.grantee::regrole::text || ':' || x.privilege_type ORDER BY x.grantee::regrole::text) FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x) AS acl
    FROM pg_proc p WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure;
${assert(`(SELECT count(*) FROM rbproof.compute_b) = 1`, 'fixture: no baseline of compute')}
-- two loans (below): one returned by an admin yesterday, one started before the zero floor and still open
`

const loans = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
INSERT INTO public.guard_movement_reports (id, submitted_by, guard_id, detachment_id, movement_type, review_status, effective_date, returned_at, returned_by)
VALUES ('c0c0c0c0-0000-4000-8000-000000000001', '00000000-0000-0000-0000-0000000000a1', (SELECT id FROM public.employees ORDER BY id LIMIT 1), (SELECT id FROM public.detachments ORDER BY id LIMIT 1), 'on_duty_borrowed', 'borrowed', ${TODAY} - 2, now() - interval '1 day', '00000000-0000-0000-0000-0000000000a1'),
       ('c0c0c0c0-0000-4000-8000-000000000002', '00000000-0000-0000-0000-0000000000a1', (SELECT id FROM public.employees ORDER BY id LIMIT 1), (SELECT id FROM public.detachments ORDER BY id LIMIT 1), 'on_duty_borrowed', 'borrowed', DATE '2026-07-01', NULL, NULL);   -- before the zero floor: only the runbook's own DELETE can remove its rows
`

// D applied for real: it creates the helper and the history function, replaces compute and fills the two keys from the earliest loan day
const applyD = `${MIGD}\n`

const afterD = `
${assert(`to_regprocedure('public._deployment_stat_loan_day_counts(date)') IS NOT NULL AND to_regprocedure('public._backfill_loan_figures(date,date)') IS NOT NULL`, 'D: a new function is missing')}
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) <> (SELECT src FROM rbproof.compute_b)`, 'D: compute equals the baseline, the rollback would prove nothing')}
${assert(`(SELECT count(*) FROM public.deployment_stat_daily WHERE source = 'app' AND metric_key IN ('loans_started', 'loans_returned')) > 0`, 'D: the history fill wrote no loans_started / loans_returned row')}
`

// ---- helpers (the shapes of the sibling spec) ---------------------------------------------------------------------------------------
function mutate(sql, re, to, label) {
  const hits = sql.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  if (!hits || hits.length !== 1) throw new Error(`control "${label}": expected exactly one match for ${re}, got ${hits ? hits.length : 0}`)
  return sql.replace(re, () => to)
}
const VERIFY = /DO \$verify_rollback\$[\s\S]*?\$verify_rollback\$;/
const noVerify = (sql) => mutate(sql, VERIFY, '', 'strip the postcondition')
const twice = (script) => `
${script}
CREATE TABLE rbproof.after1 AS SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY};
${script}
`

const checkRollback = `
${assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = (SELECT src FROM rbproof.compute_b)`, 'rollback: compute source differs from the 20261111100100 baseline')}
${assert(`md5(coalesce(obj_description('public.compute_deployment_stats(date)'::regprocedure, 'pg_proc'), '')) = (SELECT cmt FROM rbproof.compute_b)`, 'rollback: compute comment differs from the baseline')}
${assert(`(SELECT proconfig FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = (SELECT cfg FROM rbproof.compute_b)`, 'rollback: compute SET clauses differ from the baseline')}
${assert(`(SELECT prosecdef FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = (SELECT secdef FROM rbproof.compute_b)`, 'rollback: compute SECURITY clause differs from the baseline')}
${assert(`(SELECT array_agg(x.grantee::regrole::text || ':' || x.privilege_type ORDER BY x.grantee::regrole::text) FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
           WHERE p.oid = 'public.compute_deployment_stats(date)'::regprocedure) = (SELECT acl FROM rbproof.compute_b)`, 'rollback: compute ACL differs from the baseline')}
${assert(`to_regprocedure('public._deployment_stat_loan_day_counts(date)') IS NULL AND to_regprocedure('public._backfill_loan_figures(date,date)') IS NULL`, 'rollback: the helper or the history function is still there')}
${assert(`NOT EXISTS (SELECT 1 FROM public.deployment_stat_daily WHERE source = 'app' AND metric_key IN ('loans_started', 'loans_returned'))`, 'rollback: loans_started / loans_returned rows remain')}
${assert(`(SELECT count(*) FROM public.guard_movement_reports WHERE id IN ('c0c0c0c0-0000-4000-8000-000000000001', 'c0c0c0c0-0000-4000-8000-000000000002')) = 2
          AND (SELECT returned_by FROM public.guard_movement_reports WHERE id = 'c0c0c0c0-0000-4000-8000-000000000001') = '00000000-0000-0000-0000-0000000000a1'`,
  'rollback: the runbook touched the loans (returned_by must stay)')}
-- the second run changed nothing that is a closed day
${assert(`NOT EXISTS (SELECT 1 FROM ((SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY} EXCEPT SELECT * FROM rbproof.after1)
                                    UNION ALL (SELECT * FROM rbproof.after1 EXCEPT SELECT day, metric_key, dim, value, source FROM public.deployment_stat_daily WHERE day < ${TODAY})) x)`,
  'rollback: the second run changed the closed days')}
`

const GUARD = /DO \$guard_rollback\$[\s\S]*?\$guard_rollback\$;/
// a later migration's compute: same header and ACL as D's, a different body
const laterCompute = `
RESET ROLE; SELECT set_config('request.jwt.claims', '', false);
CREATE OR REPLACE FUNCTION public.compute_deployment_stats(p_date date) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public SET lock_timeout = '5s'
AS $$ BEGIN RETURN 0; /* a later migration */ END $$;
REVOKE EXECUTE ON FUNCTION public.compute_deployment_stats(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_deployment_stats(date) TO service_role;
CREATE TABLE rbproof.later_md5 AS SELECT md5(prosrc) AS src FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure;
`
const checkLaterKept = assert(`(SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.compute_deployment_stats(date)'::regprocedure) = (SELECT src FROM rbproof.later_md5)`,
  'rollback overwrote a later compute_deployment_stats')
const RB_DRIFT = mutate(RUNBOOK, /-- Idempotent recompute: only this day's app rows are replaced\./, "-- Idempotent recompute: only this day's app rows are replaced (drifted).", 'drift the restored compute')
const RB_KEEPS_HELPER = mutate(RUNBOOK, /DROP FUNCTION IF EXISTS public\._deployment_stat_loan_day_counts\(date\);\n/, '', 'keep the helper')
const RB_KEEPS_ROWS = mutate(RUNBOOK, /DELETE FROM public\.deployment_stat_daily WHERE source = 'app' AND metric_key IN \('loans_started', 'loans_returned'\);\n/, '', 'keep the rows')

export default {
  fixture: rbw.fixture,
  template: rbw.template,
  payload: rbw.payload,
  arms: [
    {
      name: 'rollback: after D the runbook (run twice, each run commits) restores the 20261111100100 compute exactly (source, comment, settings, ACL), drops the helper and the fill, deletes the two keys\' rows',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + twice(RUNBOOK),
      check: checkRollback,
      expect: 'pass',
    },
    {
      name: 'guard: a compute_deployment_stats that is neither D\'s nor the restored body (a later migration) makes the runbook raise before it changes anything',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + laterCompute + RUNBOOK,
      expectError: 'return-now-filed rollback refused, nothing was changed',
    },
    {
      name: 'control: the same runbook without its first block overwrites the later compute (the guard is what stops it)',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + laterCompute + mutate(RUNBOOK, GUARD, '', 'strip the guard'),
      check: checkLaterKept,
      expectError: 'rollback overwrote a later compute_deployment_stats',
    },
    {
      name: 'control: a restored compute that differs by one comment line is stopped by the runbook postcondition (the md5 of the source)',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + RB_DRIFT,
      expectError: 'prosrc md5 is not the 20261111100100 one',
    },
    {
      name: 'control: the same drift without a postcondition is caught by the baseline comparison',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + noVerify(RB_DRIFT),
      check: checkRollback,
      expectError: 'rollback: compute source differs from the 20261111100100 baseline',
    },
    {
      name: 'control: without the helper drop the runbook postcondition says it still exists',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + RB_KEEPS_HELPER,
      expectError: 'the helper or the history fill still exists',
    },
    {
      name: 'control: without the row delete and without a postcondition, the baseline check names the rows',
      inject: worldAfterWindows + baseline + loans + applyD + afterD + noVerify(RB_KEEPS_ROWS),
      check: checkRollback,
      expectError: 'loans_started / loans_returned rows remain',
    },
  ],
}
