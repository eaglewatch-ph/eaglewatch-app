// scripts/sql-arms/20261013090600-rls-b1-differential.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B1 (People and HR): the differential proof (spec §4). The fixture holds prod's policies on the
// 37 tables as dumped in docs/rls/batches/b1.prod.json; the payload is the 7 real unit files. For every identity,
// table, probe form (filtered and plain writes, changed-value updates with and without SELECT visibility) and row: after == injected (today's access
// with 'admin' injected into super_admin / DM), except A1's declared per-identity deltas (the two inactive
// admin-holding identities lose every cell of the 6 active-gated policies). Every retained non-admin branch must
// be exercised (mustAllow). Beyond the oracle, the capture is also checked for: LEAKS (leakCheckSql: the capture neither lost
// nor gained fixture rows and left no arm_mark behind) and LIVENESS (every identity that should reach something does: an
// identity whose JWT claim silently reads as anon would allow nothing and make every comparison vacuously equal; plus the
// thin-coverage and tier-only-gained checks). The restore arm proves the reviewed restore file puts everyone back to their own "before".
// The two lock-contention (wall-clock) probes live in 20261013090601-rls-b1-lock-probes.mjs: timing arms are never frozen.
import { readFileSync } from 'node:fs'
import b1 from '../rls-admin-tier/batches/b1.mjs'
import { fixtureSql, captureSql, compareSql, deltasSql, leakCheckSql, formsOf, INJECT_ADMIN, UNINJECT_ADMIN } from '../lib/rls-differential.mjs'

const dump = JSON.parse(readFileSync('docs/rls/batches/b1.prod.json', 'utf8'))
const baseline = JSON.parse(readFileSync('docs/rls/batches/b1.baseline-before.json', 'utf8'))
const TABLES = [...new Set(b1.units.flatMap((u) => u.tables))]
const FILES = b1.units.map((u) => `supabase/migrations/${u.stamp}_${u.slug}.sql`)
const ALL_UNITS = FILES.map((f) => readFileSync(f, 'utf8')).join('\n')
const unitIx = (label) => { const i = b1.units.findIndex((u) => u.label === label); if (i < 0) throw new Error('no unit ' + label); return i }
const unitBody = (label) => readFileSync(FILES[unitIx(label)], 'utf8').split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]
const U5_UNIT = unitBody('U5')
// Applying the batch twice: U5 is not re-run after A1 (it refuses: its DROP/CREATE would drop A1's active-user gate), so the
// second application is every unit except U5.
const ALL_BUT_U5 = FILES.filter((_, i) => i !== unitIx('U5')).map((f) => readFileSync(f, 'utf8')).join('\n')
const RESTORE = readFileSync(`docs/runbooks/${b1.dumpDate}-rls-b1-restore.sql`, 'utf8')

const A1 = b1.units.find((u) => u.active).active
const batchCmds = [
  ...baseline.policies.map((e) => ({ table: e.table, cmd: e.cmd })),
  ...A1.map((a) => ({ table: a.table, cmd: dump.policies.find((p) => p.table === a.table && p.name === a.name).cmd })),
]
const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({ dump, tables: TABLES, batchPolicyCmds: batchCmds, extraRows: b1.extraRows, mustAllow: b1.mustAllow })
// Only the identities that held 'admin' while inactive could reach these 6 policies before A1 (no status check,
// or is_admin(), which ignores status). An inactive supervisor never could: declaring it would be a lie.
const A1_DELTAS = A1.flatMap((a) => {
  const cmd = dump.policies.find((p) => p.table === a.table && p.name === a.name).cmd
  return formsOf(cmd).flatMap((form) => ['inactive_admin', 'inactive_super_admin'].map((ident) => ({ k: 'lost', ident, table: a.table, cmd: form })))
})
// Forms with no allowed cell for an inactive admin-holder before A1 cannot "happen": keep only the forms where
// the oracle pass allowed something. The harness checks the rest (complete loss) on what remains.
const tableList = TABLES.map((t) => `'${t}'`).join(', ')
const POLICY_COLS = 'tablename, policyname, cmd, permissive, roles::text AS roles, qual, with_check'
const SNAP = `CREATE TABLE public.arm_pol_snap AS SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList});\n`
const SETUP = `${SNAP}${captureSql('before')}${INJECT_ADMIN}\n${captureSql('injected')}${UNINJECT_ADMIN}`
const FLOOR = 9600 // ~80% of the 12074 allowed cells the injected pass measures
const DECLARE_A1 = `${deltasSql(A1_DELTAS)}
DELETE FROM public.arm_deltas x WHERE NOT EXISTS (
  SELECT 1 FROM public.arm_matrix m WHERE m.pass = 'injected' AND (m.ident, m.tbl, m.cmd) = (x.ident, x.tbl, x.cmd));`
// M1: after the filter every declared delta that must exist still exists (the filter cannot silently eat them).
const REQUIRED = A1.flatMap((a) => {
  const cmd = dump.policies.find((p) => p.table === a.table && p.name === a.name).cmd
  const need = cmd === 'UPDATE' ? ['UPDATE', 'UPDATE_PLAIN'] : cmd === 'SELECT' ? ['SELECT'] : formsOf(cmd)
  return need.flatMap((c) => ['inactive_admin', 'inactive_super_admin'].map((ident) => `('${ident}', '${a.table}', '${c}')`))
})
const ASSERT_DELTAS = `DO $d$ DECLARE gone text[]; total int; BEGIN
  SELECT array_agg(format('%s %s %s', r.ident, r.tbl, r.cmd) ORDER BY r.tbl, r.cmd, r.ident) INTO gone
    FROM (VALUES ${[...new Set(REQUIRED)].join(', ')}) r(ident, tbl, cmd)
   WHERE NOT EXISTS (SELECT 1 FROM public.arm_deltas x WHERE x.k = 'lost' AND (x.ident, x.tbl, x.cmd) = (r.ident, r.tbl, r.cmd));
  IF gone IS NOT NULL THEN RAISE EXCEPTION 'A1 deltas filtered away (the oracle allowed nothing there): %', array_to_string(gone, ', '); END IF;
  SELECT count(*) INTO total FROM public.arm_matrix WHERE pass = 'injected';
  RAISE NOTICE 'injected pass allowed cells: %', total;
END $d$;`
// M4b: the catalog moved exactly as declared: same names, command, permissive flag and roles, except employee_offenses_write
// public -> authenticated (spec §4), which must have happened.
const CATALOG_MOVE = `DO $cat$ DECLARE bad text[]; moved int; BEGIN
  SELECT array_agg(format('%s.%s (%s)', coalesce(c.tablename, s.tablename), coalesce(c.policyname, s.policyname),
                          CASE WHEN s.policyname IS NULL THEN 'added' WHEN c.policyname IS NULL THEN 'removed' ELSE 'cmd/permissive/roles differ' END))
    INTO bad
    FROM public.arm_pol_snap s
    FULL JOIN (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList})) c
      ON (s.tablename, s.policyname) = (c.tablename, c.policyname)
   WHERE (s.cmd IS NULL OR c.cmd IS NULL OR (s.cmd, s.permissive, s.roles) IS DISTINCT FROM (c.cmd, c.permissive, c.roles))
     AND NOT (s.tablename = 'employee_offenses' AND s.policyname = 'employee_offenses_write'
              AND s.roles = '{public}' AND c.roles = '{authenticated}' AND s.cmd = c.cmd AND s.permissive = c.permissive);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'catalog: unexpected policy change(s): %', array_to_string(bad, ', '); END IF;
  SELECT count(*) INTO moved FROM public.arm_pol_snap s JOIN pg_policies c ON (s.tablename, s.policyname) = (c.tablename, c.policyname)
   WHERE s.tablename = 'employee_offenses' AND s.policyname = 'employee_offenses_write' AND s.roles = '{public}' AND c.roles::text = '{authenticated}';
  IF moved <> 1 THEN RAISE EXCEPTION 'catalog: employee_offenses_write did not move public -> authenticated'; END IF;
END $cat$;`
// M4a: after the restore the catalog is byte-for-byte the snapshot, both ways.
const CATALOG_SAME = `DO $same$ DECLARE a int; b int; BEGIN
  SELECT count(*) INTO a FROM (SELECT * FROM public.arm_pol_snap EXCEPT SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList})) x;
  SELECT count(*) INTO b FROM (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList}) EXCEPT SELECT * FROM public.arm_pol_snap) y;
  IF a + b > 0 THEN RAISE EXCEPTION 'catalog: restore is not byte-faithful: % policies missing or different, % extra or different', a, b; END IF;
END $same$;`
const FP = `SELECT md5(string_agg(concat_ws('|', tablename, policyname, cmd, permissive, roles::text, coalesce(qual, '<null>'), coalesce(with_check, '<null>')), E'\\n' ORDER BY tablename, policyname)) AS fp FROM pg_policies WHERE schemaname = 'public'`
const CHECK_AFTER = `${DECLARE_A1}
${ASSERT_DELTAS}
${captureSql('after')}
${leakCheckSql}
${compareSql({ from: 'injected', to: 'after', coverage: true, floor: FLOOR, tierFlip: true })}`
const recreate = (table, name, cmd, using, check) =>
  `DROP POLICY "${name}" ON public.${table};\nCREATE POLICY "${name}" ON public.${table} FOR ${cmd} TO authenticated USING (${using})${check ? ` WITH CHECK (${check})` : ''};`
const ACT = '(SELECT public.is_active_user())'
const TIER = '(SELECT public.is_admin_tier())'

export default {
  fixture,
  // SETUP (the policy snapshot and the before / injected captures, ~35 s) is the same for every arm but one, so the runner
  // builds it once and each arm starts from a copy (`template` in scripts/verify-sql-arms.mjs). It leaves no session state
  // the arms read: the units never call auth.uid() or read request.jwt.claims while applying, and every capture sets its own.
  template: SETUP,
  payload: ALL_UNITS,
  arms: [
    // diffs are listed by table, form, identity: awol_batches SELECT dm_only is the first one
    { name: 'pre-fix: without B1 the tier-only identities differ from the injected baseline (the oracle bites)', payload: 'SELECT 1;', check: CHECK_AFTER, expectError: 'unexpected cell(s): lost awol_batches SELECT dm_only' },
    { name: 'B1 + A1: after == injected for every identity, row and probe form, except the declared A1 deltas', check: `${CATALOG_MOVE}\n${CHECK_AFTER}`, expect: 'pass' },
    {
      name: 'negative control: a rewrite that drops the supervisor arm is caught',
     
      inject: recreate('leave_applications', 'leave_applications: supervisor admin update', 'UPDATE', `${ACT} AND ${TIER}`),
      check: CHECK_AFTER,
      expectError: 'lost leave_applications UPDATE supervisor',
    },
    {
      name: 'negative control: dropping the active-user gate from only the supervisor arm of leave_applications update is caught',
     
      inject: recreate('leave_applications', 'leave_applications: supervisor admin update', 'UPDATE',
        `(${ACT} AND ${TIER}) OR ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['supervisor']::text[])`,
        `(${ACT} AND ${TIER}) OR ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['supervisor']::text[])`),
      check: CHECK_AFTER,
      expectError: 'gained leave_applications UPDATE_PLAIN inactive_supervisor',
    },
    {
      name: 'negative control: dropping the disciplinary supervisor-who-issued-it branch is caught (plain forms)',
     
      inject: recreate('disciplinary_records', 'disciplinary_records_update', 'UPDATE', `${ACT} AND ${TIER}`, `${ACT} AND ${TIER}`) + '\n' +
        recreate('disciplinary_records', 'disciplinary_records_delete', 'DELETE', `${ACT} AND ${TIER}`),
      check: CHECK_AFTER,
      expectError: 'lost disciplinary_records DELETE_PLAIN supervisor',
    },
    {
      name: 'negative control: dropping only issued_by = auth.uid() from the UPDATE WITH CHECK is caught (UPDATE_SET)',
     
      inject: recreate('disciplinary_records', 'disciplinary_records_update', 'UPDATE',
        `(SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[] AND disciplinary_records.issued_by = (SELECT auth.uid())))`,
        `(SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()) OR EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.roles && ARRAY['supervisor']::text[]))`),
      check: CHECK_AFTER,
      expectError: 'gained disciplinary_records UPDATE_SET supervisor',
    },
    {
      name: 'negative control: losing the milestone guard self-read (awarded AND linked) is caught',
     
      inject: 'DROP POLICY experience_milestone_awards_guard_self_read ON public.experience_milestone_awards;',
      check: CHECK_AFTER,
      expectError: 'lost experience_milestone_awards SELECT guard',
    },
    {
      name: "negative control: losing edr_read's linked_user_ids condition (the guard's array-only link) is caught",
     
      // The generated U1 text of edr_read with ONLY the linked_user_ids disjunct removed (the user_id disjunct stays).
      inject: recreate('employee_document_records', 'edr_read', 'SELECT',
        `((( SELECT is_active_user() AS is_active_user) AND ((SELECT public.is_admin_tier()) OR ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ( SELECT auth.uid() AS uid)) AND (p.roles && ARRAY['supervisor'::text])))) AS "exists"))) OR (EXISTS ( SELECT 1 FROM employees e WHERE ((e.id = employee_document_records.employee_id) AND (e.user_id = ( SELECT auth.uid() AS uid))))))`),
      check: CHECK_AFTER,
      expectError: 'lost employee_document_records SELECT guard',
    },
    {
      name: 'negative control: a widened policy is caught',
     
      inject: 'CREATE POLICY arm_widen ON public.employee_memorandums FOR SELECT TO authenticated USING (true);',
      check: CHECK_AFTER,
      expectError: 'gained employee_memorandums SELECT',
    },
    {
      name: 'negative control: A1 not applied on website_inquiries is caught',
     
      inject: recreate('website_inquiries', 'website_inquiries_admin_select', 'SELECT', TIER),
      check: CHECK_AFTER,
      expectError: 'declared delta did not happen: lost inactive_admin website_inquiries SELECT',
    },
    {
      name: 'negative control: an A1 policy that still lets an inactive admin read one row is caught',
     
      inject: recreate('website_leads_trash', 'website_leads_trash_admin_read', 'SELECT', `(${ACT} AND ${TIER}) OR (arm_row = 1 AND ${TIER})`),
      check: CHECK_AFTER,
      expectError: 'declared loss incomplete (rows still allowed): inactive_admin website_leads_trash SELECT',
    },
    {
      name: 'a unit refuses an unexpected policy on its tables (postcondition bites)',
      fromTemplate: false, // never ran SETUP: its world is the bare fixture plus the stray policy
      setup: 'CREATE POLICY arm_stray ON public.employee_addresses FOR SELECT TO authenticated USING (false);',
      check: 'SELECT 1;',
      expectError: 'unexpected policy public.employee_addresses.arm_stray',
    },
    {
      name: 'all seven units applied, then every unit but U5 applied again (U5 refuses a re-run after A1): the catalog fingerprint is unchanged and behaviour is still injected + A1 deltas',
     
      payload: `${ALL_UNITS}\nCREATE TABLE public.arm_fp AS ${FP};\n${ALL_BUT_U5}`,
      check: `DO $fp$ DECLARE was text; now_ text; BEGIN
  SELECT fp INTO was FROM public.arm_fp;
  SELECT x.fp INTO now_ FROM (${FP}) x;
  IF was IS NULL OR now_ IS NULL THEN RAISE EXCEPTION 'fingerprint missing (was %, now %)', was, now_; END IF;
  IF was <> now_ THEN RAISE EXCEPTION 'applying the units a second time changed the policy catalog (% -> %)', was, now_; END IF;
END $fp$;
${CHECK_AFTER}`,
      expect: 'pass',
    },
    {
      name: 'U5 re-run after A1 refuses (its DROP/CREATE would drop A1\'s active-user gate on the two shared policies)',
     
      payload: `${ALL_UNITS}\n${U5_UNIT}`,
      check: 'SELECT 1;',
      expectError: 'A-unit already applied',
    },
    {
      name: 'restore: B1 + A1 then the restore file puts every identity back to its own before',
     
      payload: ALL_UNITS + '\n' + RESTORE,
      check: `${CATALOG_SAME}\n${captureSql('after')}
${leakCheckSql}
${compareSql({ from: 'before', to: 'after' })}`,
      expect: 'pass',
    },
    {
      name: 'negative control: without the restore file the tier-only identities still differ from their own before (the restore arm bites)',
     
      payload: ALL_UNITS,
      check: `${captureSql('after')}\n${leakCheckSql}\n${compareSql({ from: 'before', to: 'after' })}`,
      expectError: 'unexpected cell(s): gained awol_batches SELECT dm_only',
    },
  ],
}
