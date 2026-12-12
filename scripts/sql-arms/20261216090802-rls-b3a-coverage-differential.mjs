// scripts/sql-arms/20261216090802-rls-b3a-coverage-differential.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B3a, unit U8 (dar_supervisor_coverage: dar_cov_read, dar_cov_update, dar_cov_write): the differential proof for the
// coverage table ITSELF. The main differential (20261216090800-rls-b3a-differential.mjs) treats this table as a rows-only context table,
// because with its RLS on every reader policy (dar_entries, dar_handover_notes, biometric_*) re-evaluates the coverage policy per outer row
// and cov row and the capture cannot fit the 600 s session cap (measured: 55 s for one table, one identity). Here the table is probed with
// RLS on and its own policies only (they read just employees and detachment_supervisors, both context here), so the proof is cheap.
// Oracle, probe forms, witnesses, controls and the restore leg are those of the main differential: after == injected for every identity,
// row and form; each retained branch (detachment supervisor by user_id / by linked_user_ids, the covering employee, granted_by_user_id)
// has a witness row; each control removes ONE branch and must lose / gain exactly its cells.
import { readFileSync } from 'node:fs'
import b3a from '../rls-admin-tier/batches/b3a.mjs'
import { restoreSectionSql } from '../rls-admin-tier/sections.mjs'
import { fixtureSql, captureSql, uid, compareSql, leakCheckSql, INJECT_ADMIN, UNINJECT_ADMIN } from '../lib/rls-differential.mjs'

const dump = JSON.parse(readFileSync('docs/rls/batches/b3a.prod.json', 'utf8'))
const COV = 'dar_supervisor_coverage'
const U8 = b3a.units.find((u) => u.label === 'U8')
const U8_TEXT = readFileSync(`supabase/migrations/${U8.stamp}_${U8.slug}.sql`, 'utf8')
const RESTORE = restoreSectionSql(readFileSync(`docs/runbooks/${b3a.dumpDate}-rls-b3a-restore.sql`, 'utf8'), 'U8', 'restore file')
if (RESTORE.error) throw new Error(RESTORE.error)

const TIER = '(SELECT public.is_admin_tier())'
const UID = '( SELECT auth.uid() AS uid)'
const LINK_ANY = `((e.user_id = ${UID}) OR (${UID} = ANY (e.linked_user_ids)))`
const ONLY_USER = `(e.user_id = ${UID})`
const ONLY_ANY = `(${UID} = ANY (e.linked_user_ids))`
function blockOf(name) {
  const i = U8_TEXT.indexOf(`CREATE POLICY "${name}" ON public."${COV}"`)
  if (i < 0) throw new Error(`no ${name} in U8`)
  return U8_TEXT.slice(i, U8_TEXT.indexOf(';\n', i) + 1)
}
const variant = (name, edits) => {
  let s = blockOf(name)
  for (const [from, to, nth = 0] of edits) {
    let at = -1
    for (let k = 0; k <= nth; k++) { at = s.indexOf(from, at + 1); if (at < 0) throw new Error(`${name}: "${from}" #${nth} not found`) }
    s = s.slice(0, at) + to + s.slice(at + from.length)
  }
  return `DROP POLICY "${name}" ON public."${COV}";\n${s}`
}

const baselineCov = JSON.parse(readFileSync('docs/rls/batches/b3a.baseline-before.json', 'utf8')).policies.filter((e) => e.table === COV)
const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({
  dump, tables: [COV], context: b3a.context.tables, batchPolicyCmds: baselineCov.map((e) => ({ table: e.table, cmd: e.cmd })),
  extraRows: b3a.extraRows, mustAllow: b3a.mustAllow.filter((m) => m.table === COV),
})
const POLICY_COLS = 'tablename, policyname, cmd, permissive, roles::text AS roles, qual, with_check'
const SNAP = `CREATE TABLE public.arm_pol_snap AS SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename = '${COV}';\n`
const SETUP = `${SNAP}${captureSql('before')}${INJECT_ADMIN}\n${captureSql('injected')}${UNINJECT_ADMIN}`
const CATALOG_SAME = `DO $same$ DECLARE a int; b int; BEGIN
  SELECT count(*) INTO a FROM (SELECT * FROM public.arm_pol_snap EXCEPT SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename = '${COV}') x;
  SELECT count(*) INTO b FROM (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename = '${COV}' EXCEPT SELECT * FROM public.arm_pol_snap) y;
  IF a + b > 0 THEN RAISE EXCEPTION 'catalog: restore is not byte-faithful: % policies missing or different, % extra or different', a, b; END IF;
END $same$;`
const CATALOG_SAME_SHAPE = `DO $cat$ DECLARE bad text[]; BEGIN
  SELECT array_agg(coalesce(c.policyname, s.policyname)) INTO bad
    FROM public.arm_pol_snap s FULL JOIN (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename = '${COV}') c ON (s.tablename, s.policyname) = (c.tablename, c.policyname)
   WHERE s.cmd IS NULL OR c.cmd IS NULL OR (s.cmd, s.permissive, s.roles) IS DISTINCT FROM (c.cmd, c.permissive, c.roles);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'catalog: unexpected policy change(s): %', array_to_string(bad, ', '); END IF;
END $cat$;`
const FLOOR = 970 // ~80% of the 1217 allowed cells the injected pass measures (NOTICE of the main arm, 2026-11-17)
const NOTE = `DO $n$ BEGIN RAISE NOTICE 'injected pass allowed cells: %', (SELECT count(*) FROM public.arm_matrix WHERE pass = 'injected'); END $n$;`
const CHECK_AFTER = `${captureSql('after')}\n${leakCheckSql}\n${compareSql({ from: 'injected', to: 'after', coverage: true, floor: FLOOR, tierFlip: true })}`
const control = (name, inject, expectError) => ({ name, inject, check: CHECK_AFTER, expectError })

export default {
  fixture,
  sessionTimeoutMs: 600_000, // a ~15-identity capture per arm; see the main differential for the measured ceiling
  template: SETUP,
  payload: U8_TEXT,
  arms: [
    { name: 'pre-fix: without U8 the tier-only identities differ from the injected baseline (the oracle bites)', payload: 'SELECT 1;', check: CHECK_AFTER, expectError: "differential: 600 unexpected cell(s): lost dar_supervisor_coverage INSERT dm_only row 1; lost dar_supervisor_coverage INSERT dm_only row 2" },
    { name: 'U8: after == injected for every identity, row and probe form (no declared deltas)', check: `${CATALOG_SAME_SHAPE}\n${NOTE}\n${CHECK_AFTER}`, expect: 'pass' },
    control('N6a dar_cov_read: the detachment-supervisor arm without (e.user_id = uid) loses its user_id-linked witness', variant('dar_cov_read', [[LINK_ANY, ONLY_ANY, 0]]), "differential: 4 unexpected cell(s): lost dar_supervisor_coverage SELECT supervisor row 46; lost dar_supervisor_coverage SELECT supervisor row 50; lost dar_supervisor_coverage UPDATE supervisor row 46; lost dar_supervisor_coverage UPDATE_MOVE supervisor row 46"),
    control('N6b dar_cov_read: the detachment-supervisor arm without (uid = ANY (e.linked_user_ids)) loses its array-linked witness', variant('dar_cov_read', [[LINK_ANY, ONLY_USER, 0]]), "differential: 3 unexpected cell(s): lost dar_supervisor_coverage SELECT supervisor row 47; lost dar_supervisor_coverage UPDATE supervisor row 47; lost dar_supervisor_coverage UPDATE_MOVE supervisor row 46"),
    control('N7a dar_cov_read: the covering-employee arm without (e.user_id = uid) loses its user_id-linked witness', variant('dar_cov_read', [[LINK_ANY, ONLY_ANY, 1]]), "differential: 2 unexpected cell(s): lost dar_supervisor_coverage SELECT guard row 32; lost dar_supervisor_coverage SELECT supervisor row 48"),
    control('N7b dar_cov_read: the covering-employee arm without (uid = ANY (e.linked_user_ids)) loses its array-linked witness', variant('dar_cov_read', [[LINK_ANY, ONLY_USER, 1]]), "differential: 2 unexpected cell(s): lost dar_supervisor_coverage SELECT supervisor row 33; lost dar_supervisor_coverage SELECT supervisor row 49"),
    control('N8a dar_cov_update: the supervisor arm without (e.user_id = uid) loses its user_id-linked witness', variant('dar_cov_update', [[LINK_ANY, ONLY_ANY]]), "differential: 4 unexpected cell(s): lost dar_supervisor_coverage UPDATE supervisor row 46; lost dar_supervisor_coverage UPDATE_MOVE supervisor row 46; lost dar_supervisor_coverage UPDATE_PLAIN supervisor row 46; lost dar_supervisor_coverage UPDATE_SET supervisor row 46"),
    control('N8b dar_cov_update: the supervisor arm without (uid = ANY (e.linked_user_ids)) loses its array-linked witness', variant('dar_cov_update', [[LINK_ANY, ONLY_USER]]), "differential: 4 unexpected cell(s): lost dar_supervisor_coverage UPDATE supervisor row 47; lost dar_supervisor_coverage UPDATE_MOVE supervisor row 46; lost dar_supervisor_coverage UPDATE_PLAIN supervisor row 47; lost dar_supervisor_coverage UPDATE_SET supervisor row 47"),
    control('N9a dar_cov_write: the supervisor arm without (e.user_id = uid) loses its user_id-linked witness', variant('dar_cov_write', [[LINK_ANY, ONLY_ANY]]), "differential: 2 unexpected cell(s): lost dar_supervisor_coverage INSERT supervisor row 46; lost dar_supervisor_coverage INSERT supervisor row 50"),
    control('N9b dar_cov_write: the supervisor arm without (uid = ANY (e.linked_user_ids)) loses its array-linked witness', variant('dar_cov_write', [[LINK_ANY, ONLY_USER]]), "differential: 1 unexpected cell(s): lost dar_supervisor_coverage INSERT supervisor row 47"),
    control("N12 dar_cov_update without granted_by_user_id = uid: the supervisor gains other grantors' coverage rows", variant('dar_cov_update', [[`(granted_by_user_id = ${UID}) AND `, '']]), "differential: 3 unexpected cell(s): gained dar_supervisor_coverage UPDATE supervisor row 50; gained dar_supervisor_coverage UPDATE_PLAIN supervisor row 50; gained dar_supervisor_coverage UPDATE_SET supervisor row 50"),
    control('N19 dar_cov_read without the tier: tier-only identities lose their rows', variant('dar_cov_read', [[`(${TIER} OR`, '(false OR']]), "differential: 600 unexpected cell(s): lost dar_supervisor_coverage SELECT admin row 1; lost dar_supervisor_coverage SELECT admin row 2"),
    control('N20 a widened policy is caught', `CREATE POLICY arm_widen ON public.${COV} FOR DELETE TO authenticated USING (true);`, 'gained dar_supervisor_coverage DELETE'),
    {
      name: 'restore: U8 then its restore section puts every identity back to its own before',
      payload: `${U8_TEXT}\n${RESTORE.sql}`,
      check: `${CATALOG_SAME}\n${captureSql('after')}\n${leakCheckSql}\n${compareSql({ from: 'before', to: 'after' })}`,
      expect: 'pass',
    },
    {
      name: 'negative control: without the restore section the tier-only identities still differ from their own before (the restore arm bites)',
      payload: U8_TEXT,
      check: `${captureSql('after')}\n${leakCheckSql}\n${compareSql({ from: 'before', to: 'after' })}`,
      expectError: "differential: 600 unexpected cell(s): gained dar_supervisor_coverage INSERT dm_only row 1; gained dar_supervisor_coverage INSERT dm_only row 2",
    },
  ],
}
