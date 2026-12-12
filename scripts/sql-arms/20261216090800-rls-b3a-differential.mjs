// scripts/sql-arms/20261216090800-rls-b3a-differential.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B3a (Time and attendance, SA payroll DMC and kpi): the differential proof (spec §4). The fixture holds prod's
// policies on the 22 probed tables as dumped in docs/rls/batches/b3a.prod.json, plus 3 CONTEXT tables the policies read (employees,
// detachment_supervisors and dar_supervisor_coverage: rows only, RLS off, never probed) and the dump's context functions. The payload
// is the 8 real unit files. dar_supervisor_coverage is an in-batch table (U8) but is a context table HERE: its own three policies are
// proved by 20261216090802-rls-b3a-coverage-differential.mjs (probed with RLS on), and this spec does not exercise the reader
// policies (dar_entries / dar_handover_notes / biometric_*) against the coverage table's own RLS (see the comment at COV below).
//
// ORACLE. For every identity (14 + anon), table, probe form (filtered and plain writes, changed-value updates with and without
// SELECT visibility) and row: after == injected (today's access with 'admin' injected into super_admin / DM). B3a declares NO deltas:
// every policy is a behaviour-neutral rewrite, there is no A unit and no role move. The declared-delta machinery of B2 is therefore
// absent; "no delta" is proved by compareSql refusing every unexpected lost / gained cell.
//
// WITNESSES. Every retained non-admin branch of a rewritten policy, and every sub-branch of a link test (employees.user_id = uid vs
// uid = ANY (linked_user_ids)), has a row only it admits (b3a.extraRows) and the per-branch negative controls remove ONE link test
// or branch and must lose exactly its witness cells: that is also the executed check that each witness is admitted by one branch.
// U5 (the hand overrides, plan §3) has its own controls H1..H5: H1/H2 hoist the tier out of the DMC lock test (DELETE / INSERT), H3
// drops the lock test, H4 drops the tier arm, H5a/H5b remove one ownership link test. The decisive witnesses are the LOCKED DMC rows
// (E(22), E(23), E(27)): nobody, tier included, may insert or delete cell overrides there, before or after.
//
// LEAK CHECK. After every capture, leakCheckSql proves each probe was undone (row counts, arm_mark) as the superuser.
// LIVENESS. compareSql(coverage) refuses an identity that allowed nothing, an empty "from" pass, a coverage floor miss, a mustAllow
// branch never exercised, and a tier-only identity that never gained access.
//
// CATALOG. The 22 probed tables' policies keep names / cmd / permissive / roles (CATALOG_SAME_SHAPE); the restore arm proves the reviewed
// restore file puts everyone back to their own "before" and the catalog byte for byte.
//
// Fixture limits (stated, as in B2): triggers are not in the fixture (e.g. enforce_biometric_violation_supervisor_columns); B3a changes
// no function body and `--check-prod` pins the 5 helper bodies.
//
// The lock-contention (wall-clock) probes live in 20261216090801-rls-b3a-lock-probes.mjs: timing arms are never frozen.
import { readFileSync } from 'node:fs'
import b3a from '../rls-admin-tier/batches/b3a.mjs'
import { policyDdl } from '../rls-admin-tier/batch-lib.mjs'
import { fixtureSql, captureSql, uid, EMP, DET, compareSql, leakCheckSql, INJECT_ADMIN, UNINJECT_ADMIN } from '../lib/rls-differential.mjs'

const dump = JSON.parse(readFileSync('docs/rls/batches/b3a.prod.json', 'utf8'))
const baseline = JSON.parse(readFileSync('docs/rls/batches/b3a.baseline-before.json', 'utf8'))
// dar_supervisor_coverage is probed by its OWN spec (20261216090802-rls-b3a-coverage-differential.mjs). Here it is a CONTEXT table (rows
// only, RLS off, never probed): with its RLS on, every reader policy (dar_entries, dar_handover_notes, biometric_*) re-evaluates the
// coverage table's policy per outer row and cov row (measured: 55 s for ONE table and ONE identity, so the capture could not fit the
// 600 s session cap). RLS off is sound by the harness's context argument: a rewrite replaces only admin atoms, each with the tier, so a
// reader policy has the same value as the injected one for EVERY state of the context table; the coverage rows only decide which untouched
// branches are live, and the per-branch witnesses and controls below pin that. U8 still applies to the context table (its policies are inert
// without RLS; its set postcondition holds because the unit creates all three).
const COV = 'dar_supervisor_coverage'
const TABLES = [...new Set(b3a.units.flatMap((u) => u.tables))].filter((t) => t !== COV)
const FILES = b3a.units.map((u) => `supabase/migrations/${u.stamp}_${u.slug}.sql`)
const TEXTS = FILES.map((f) => readFileSync(f, 'utf8'))
const ALL_UNITS = TEXTS.join('\n')
const unitIx = (label) => { const i = b3a.units.findIndex((u) => u.label === label); if (i < 0) throw new Error('no unit ' + label); return i }
const unitText = (label) => TEXTS[unitIx(label)]
const RESTORE_FILE = readFileSync(`docs/runbooks/${b3a.dumpDate}-rls-b3a-restore.sql`, 'utf8')

// ---- policy text edits: every control starts from the GENERATED text and changes one thing ----
const TIER = '(SELECT public.is_admin_tier())'
const ACT = '(SELECT public.is_active_user())'
const UID = '( SELECT auth.uid() AS uid)'
function blockOf(text, table, name) {
  const head = `CREATE POLICY "${name}" ON public."${table}"`
  const i = text.indexOf(head)
  if (i < 0) throw new Error(`b3a differential: no ${head} in the unit text`)
  return { i, j: text.indexOf(';\n', i) + 1 }
}
// edits: [from, to, nth = 0]: replaces the nth occurrence of `from` inside the one CREATE POLICY block; throws when absent.
function editBlock(block, edits, what) {
  let s = block
  for (const [from, to, nth = 0] of edits) {
    let at = -1
    for (let k = 0; k <= nth; k++) { at = s.indexOf(from, at + 1); if (at < 0) throw new Error(`b3a differential: ${what}: "${from}" #${nth} not found`) }
    s = s.slice(0, at) + to + s.slice(at + from.length)
  }
  if (s === block) throw new Error(`b3a differential: ${what}: the edit changed nothing`)
  return s
}
// The inject payload: the generated CREATE POLICY block of unit `label`, edited, preceded by its DROP.
const variant = (label, table, name, edits) => {
  const text = unitText(label)
  const { i, j } = blockOf(text, table, name)
  return `DROP POLICY "${name}" ON public."${table}";\n${editBlock(text.slice(i, j), edits, `${table}.${name}`)}`
}
// The whole unit file with one block edited (applied in place of the real unit).
const unitWith = (label, table, name, edits) => {
  const text = unitText(label)
  const { i, j } = blockOf(text, table, name)
  return text.slice(0, i) + editBlock(text.slice(i, j), edits, `${table}.${name}`) + text.slice(j)
}
const recreate = (table, name, cmd, using, check) =>
  `DROP POLICY "${name}" ON public.${table};\nCREATE POLICY "${name}" ON public.${table} FOR ${cmd} TO authenticated USING (${using})${check ? ` WITH CHECK (${check})` : ''};`
// The link test of an employees join (the spelling every B3a policy carries): user_id link OR array link.
const LINK_ANY = `((e.user_id = ${UID}) OR (${UID} = ANY (e.linked_user_ids)))`
const ONLY_USER = `(e.user_id = ${UID})`
const ONLY_ANY = `(${UID} = ANY (e.linked_user_ids))`
// The DMC lock test of the two hand-written cell-override policies and what a control replaces it with.
const LOCK = "(NOT ((d.review_status = 'approved'::text) OR ((d.review_status = 'pending'::text) AND (d.submitted_at IS NOT NULL))))"
const OVERRIDE_DELETE = 'sa_dmc_override: delete own or admin, unlocked'
const OVERRIDE_INSERT = 'sa_dmc_override: insert own or admin, unlocked'

// ---- the fixture ----
const batchCmds = baseline.policies.filter((e) => TABLES.includes(e.table)).map((e) => ({ table: e.table, cmd: e.cmd }))
const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({ dump, tables: TABLES, context: [...b3a.context.tables, COV], batchPolicyCmds: batchCmds, extraRows: b3a.extraRows, mustAllow: b3a.mustAllow.filter((m) => TABLES.includes(m.table)) })
  // U8's source guard needs the coverage table's prod policies in place; they are inert here (RLS off on a context table).
  + `\n${dump.policies.filter((p) => p.table === COV).map(policyDdl).join('\n')}\n`

const tableList = TABLES.map((t) => `'${t}'`).join(', ')
const POLICY_COLS = 'tablename, policyname, cmd, permissive, roles::text AS roles, qual, with_check'
const SNAP = `CREATE TABLE public.arm_pol_snap AS SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList});\n`
const SETUP = `${SNAP}${captureSql('before')}${INJECT_ADMIN}\n${captureSql('injected')}${UNINJECT_ADMIN}`
const FLOOR = 8300 // ~80% of the 10358 allowed cells the injected pass measures (coverage-floor probe of the main arm, 2026-11-17)
// The NOTICE is how the floor was read: ~80% of the allowed cells the injected pass measures.
const FLOOR_NOTE = `DO $n$ BEGIN RAISE NOTICE 'injected pass allowed cells: %', (SELECT count(*) FROM public.arm_matrix WHERE pass = 'injected'); END $n$;`

// Catalog: the 22 probed tables' policies keep names, cmd, permissive and roles (B3a moves nothing).
const CATALOG_SAME_SHAPE = `DO $cat$ DECLARE bad text[]; BEGIN
  SELECT array_agg(format('%s.%s (%s)', coalesce(c.tablename, s.tablename), coalesce(c.policyname, s.policyname),
                          CASE WHEN s.policyname IS NULL THEN 'added' WHEN c.policyname IS NULL THEN 'removed' ELSE 'cmd/permissive/roles differ' END))
    INTO bad
    FROM public.arm_pol_snap s
    FULL JOIN (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList})) c
      ON (s.tablename, s.policyname) = (c.tablename, c.policyname)
   WHERE s.cmd IS NULL OR c.cmd IS NULL OR (s.cmd, s.permissive, s.roles) IS DISTINCT FROM (c.cmd, c.permissive, c.roles);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'catalog: unexpected policy change(s): %', array_to_string(bad, ', '); END IF;
END $cat$;`
// After the restore the catalog is byte-for-byte the snapshot, both ways.
const CATALOG_SAME = `DO $same$ DECLARE a int; b int; BEGIN
  SELECT count(*) INTO a FROM (SELECT * FROM public.arm_pol_snap EXCEPT SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList})) x;
  SELECT count(*) INTO b FROM (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList}) EXCEPT SELECT * FROM public.arm_pol_snap) y;
  IF a + b > 0 THEN RAISE EXCEPTION 'catalog: restore is not byte-faithful: % policies missing or different, % extra or different', a, b; END IF;
END $same$;`
const CHECK_AFTER = `${captureSql('after')}
${leakCheckSql}
${compareSql({ from: 'injected', to: 'after', coverage: true, floor: FLOOR, tierFlip: true })}`

// One control: after all 8 units, `inject` changes one thing, CHECK_AFTER must fail with exactly `expectError`.
const control = (name, inject, expectError) => ({ name, inject, check: CHECK_AFTER, expectError })
// Three-way controls for the per-branch link tests of an employees join (the policy carries it `nth`-th in the text).
const linkControls = (tag, label, table, name, what, nth, userErr, arrayErr) => [
  control(`${tag}a ${table}.${name}: ${what} without (e.user_id = uid) loses its user_id-linked witness`, variant(label, table, name, [[LINK_ANY, ONLY_ANY, nth]]), userErr),
  control(`${tag}b ${table}.${name}: ${what} without (uid = ANY (e.linked_user_ids)) loses its array-linked witness`, variant(label, table, name, [[LINK_ANY, ONLY_USER, nth]]), arrayErr),
]

// The witness rows the per-branch controls pin. Row numbers were read from the executed controls (each reports its lost cells) and are
// cross-checked here against the columns that identify the row, so a fixture change that shifts a row number fails THIS arm instead of
// silently re-pointing a control at another row.
const D = (n) => `'${DET(n)}'`
const E = (n) => `'${EMP(n)}'`
const WITNESS = [
  ['dar_entries', `detachment_id = ${D(1)}`, [25]], ['dar_entries', `detachment_id = ${D(5)}`, [26]],
  ['dar_entries', `detachment_id = ${D(6)}`, [27]], ['dar_entries', `detachment_id = ${D(9)}`, [28]],
  ['dar_handover_notes', `detachment_id = ${D(1)}`, [25]], ['dar_handover_notes', `detachment_id = ${D(5)}`, [26]],
  ['dar_handover_notes', `detachment_id = ${D(6)}`, [27]], ['dar_handover_notes', `detachment_id = ${D(9)}`, [28]],
  ['dar_templates', `detachment_id = ${D(1)}`, [24]], ['dar_templates', `detachment_id = ${D(5)}`, [25]],
  ['sa_soundoffs', `sa_id = ${E(5)}`, [35]], ['sa_soundoffs', `sa_id = ${E(11)}`, [36]],
  ['sa_payroll_cell_overrides', `payroll_dmc_id = ${E(25)}`, [49, 50]], ['sa_payroll_cell_overrides', `payroll_dmc_id = ${E(26)}`, [51, 52]],
]
const WITNESS_CHECK = `DO $w$ DECLARE bad text[] := '{}'; got int[]; BEGIN
${WITNESS.map(([t, where, rows]) => `  SELECT array_agg(arm_row ORDER BY arm_row) INTO got FROM arm_src.${t} WHERE ${where};
  IF got IS DISTINCT FROM ARRAY[${rows.join(', ')}] THEN bad := bad || format('${t} (${where.replace(/'/g, "''")}): expected rows ${rows.join(',')}, got %s', got); END IF;`).join('\n')}
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'witness rows moved: %', array_to_string(bad, '; '); END IF;
END $w$;`

export default {
  fixture,
  // One psql session per arm is a ~15-identity capture. B2's measured ceiling was 97 s on a loaded Mac and CI runs ~3x slower than
  // local, so 300 s left too little margin; 600 s is the runner's ceiling (MAX_SPEC_SESSION_TIMEOUT_MS) and still kills a hung arm.
  sessionTimeoutMs: 600_000,
  // SETUP (the policy snapshot and the before / injected captures) is the same for every arm but one, so the runner builds it once
  // and each arm starts from a copy (`template` in scripts/verify-sql-arms.mjs). It leaves no session state the arms read: the units
  // never call auth.uid() or read request.jwt.claims while applying, and every capture sets its own.
  template: SETUP,
  payload: ALL_UNITS,
  arms: [
    // 1
    { name: 'pre-fix: without B3a the tier-only identities differ from the injected baseline (the oracle bites)', payload: 'SELECT 1;', check: CHECK_AFTER, expectError: "differential: 4700 unexpected cell(s): lost beyond_12_hours SELECT dm_only row 1; lost beyond_12_hours SELECT dm_only row 2" },
    // 2
    { name: 'B3a: after == injected for every identity, row and probe form (no declared deltas)', check: `${CATALOG_SAME_SHAPE}\n${FLOOR_NOTE}\n${CHECK_AFTER}`, expect: 'pass' },
    // 3-8: U5, the hand overrides (plan §3 H1..H5)
    control('H1 delete override with the tier hoisted out of the lock test: tier identities gain locked cell overrides', variant('U5', 'sa_payroll_cell_overrides', OVERRIDE_DELETE, [['WHERE ((NOT (', 'WHERE (((SELECT public.is_admin_tier()) OR NOT (']]), "differential: 152 unexpected cell(s): gained sa_payroll_cell_overrides DELETE admin row 13; gained sa_payroll_cell_overrides DELETE admin row 14"),
    control('H2 insert override with the tier hoisted out of the lock test: tier identities gain locked cell overrides', variant('U5', 'sa_payroll_cell_overrides', OVERRIDE_INSERT, [['WHERE ((NOT (', 'WHERE (((SELECT public.is_admin_tier()) OR NOT (']]), "differential: 5 unexpected cell(s): gained sa_payroll_cell_overrides INSERT admin row 40; gained sa_payroll_cell_overrides INSERT dm_only row 42; gained sa_payroll_cell_overrides INSERT super_admin row 43; gained sa_payroll_cell_overrides INSERT super_only row 41; gained sa_payroll_cell_overrides INSERT super_only row 45"),
    control('H3 delete override without the lock test: the owning SA gains the locked DMC row', variant('U5', 'sa_payroll_cell_overrides', OVERRIDE_DELETE, [[LOCK, 'true']]), "differential: 156 unexpected cell(s): gained sa_payroll_cell_overrides DELETE admin row 13; gained sa_payroll_cell_overrides DELETE admin row 14"),
    control('H4 delete override without the tier arm: tier-only identities lose their unlocked cells', variant('U5', 'sa_payroll_cell_overrides', OVERRIDE_DELETE, [[`OR ${TIER}`, 'OR false']]), "differential: 88 unexpected cell(s): lost sa_payroll_cell_overrides DELETE admin row 35; lost sa_payroll_cell_overrides DELETE admin row 36"),
    ...linkControls('H5', 'U5', 'sa_payroll_cell_overrides', OVERRIDE_DELETE, 'the ownership test', 0, "differential: 4 unexpected cell(s): lost sa_payroll_cell_overrides DELETE sa row 49; lost sa_payroll_cell_overrides DELETE sa row 50; lost sa_payroll_cell_overrides DELETE_PLAIN sa row 49; lost sa_payroll_cell_overrides DELETE_PLAIN sa row 50", "differential: 4 unexpected cell(s): lost sa_payroll_cell_overrides DELETE sa row 51; lost sa_payroll_cell_overrides DELETE sa row 52; lost sa_payroll_cell_overrides DELETE_PLAIN sa row 51; lost sa_payroll_cell_overrides DELETE_PLAIN sa row 52"),
    // kpi: the supervisor-widening control (an inactive-admin control cannot fail: is_admin_tier() itself requires status = 'active')
    control('kpi_daily_snapshots_admin_read with is_admin_or_supervisor() in place of the tier: the supervisor gains', recreate('kpi_daily_snapshots', 'kpi_daily_snapshots_admin_read', 'SELECT', `${ACT} AND (SELECT public.is_admin_or_supervisor())`), "differential: 1 unexpected cell(s): gained kpi_daily_snapshots SELECT supervisor row 1"),
    // 9-12: the plain per-branch controls, one link test or role arm removed each
    ...linkControls('N1', 'U7', 'dar_entries', 'dar_entries_select_scoped', 'the detachment-supervisor arm', 0, "differential: 3 unexpected cell(s): lost dar_entries SELECT supervisor row 25; lost dar_entries UPDATE supervisor row 25; lost dar_entries UPDATE_MOVE supervisor row 25", "differential: 4 unexpected cell(s): lost dar_entries SELECT supervisor row 26; lost dar_entries UPDATE supervisor row 26; lost dar_entries UPDATE_MOVE supervisor row 25; lost dar_entries UPDATE_MOVE supervisor row 26"),
    ...linkControls('N2', 'U7', 'dar_entries', 'dar_entries_select_scoped', 'the coverage arm', 1, "differential: 4 unexpected cell(s): lost dar_entries SELECT supervisor row 27; lost dar_entries UPDATE supervisor row 27; lost dar_entries UPDATE_MOVE supervisor row 26; lost dar_entries UPDATE_MOVE supervisor row 27", "differential: 3 unexpected cell(s): lost dar_entries SELECT supervisor row 28; lost dar_entries UPDATE supervisor row 28; lost dar_entries UPDATE_MOVE supervisor row 27"),
    ...linkControls('N3', 'U2', 'dar_handover_notes', 'dar_handover_notes_select_scoped', 'the detachment-supervisor arm', 0, "differential: 4 unexpected cell(s): lost dar_handover_notes DELETE supervisor row 25; lost dar_handover_notes SELECT supervisor row 25; lost dar_handover_notes UPDATE supervisor row 25; lost dar_handover_notes UPDATE_MOVE supervisor row 25", "differential: 5 unexpected cell(s): lost dar_handover_notes DELETE supervisor row 26; lost dar_handover_notes SELECT supervisor row 26; lost dar_handover_notes UPDATE supervisor row 26; lost dar_handover_notes UPDATE_MOVE supervisor row 25; lost dar_handover_notes UPDATE_MOVE supervisor row 26"),
    ...linkControls('N4', 'U2', 'dar_handover_notes', 'dar_handover_notes_select_scoped', 'the coverage arm', 1, "differential: 5 unexpected cell(s): lost dar_handover_notes DELETE supervisor row 27; lost dar_handover_notes SELECT supervisor row 27; lost dar_handover_notes UPDATE supervisor row 27; lost dar_handover_notes UPDATE_MOVE supervisor row 26; lost dar_handover_notes UPDATE_MOVE supervisor row 27", "differential: 4 unexpected cell(s): lost dar_handover_notes DELETE supervisor row 28; lost dar_handover_notes SELECT supervisor row 28; lost dar_handover_notes UPDATE supervisor row 28; lost dar_handover_notes UPDATE_MOVE supervisor row 27"),
    ...linkControls('N5', 'U2', 'dar_templates', 'dar_templates_select_supervisor_or_admin', 'the detachment-supervisor arm', 0, "differential: 1 unexpected cell(s): lost dar_templates SELECT supervisor row 24", "differential: 1 unexpected cell(s): lost dar_templates SELECT supervisor row 25"),
    ...linkControls('N10', 'U6', 'sa_soundoffs', 'sa_soundoffs: read own or admin', 'the SA link test', 0, "differential: 2 unexpected cell(s): lost sa_soundoffs SELECT guard row 21; lost sa_soundoffs SELECT sa row 35", "differential: 1 unexpected cell(s): lost sa_soundoffs SELECT sa row 36"),
    ...linkControls('N11', 'U5', 'sa_payroll_dmcs', 'sa_dmc: read own or admin', 'the SA link test', 0, "differential: 17 unexpected cell(s): lost sa_payroll_cell_overrides DELETE sa row 49; lost sa_payroll_cell_overrides DELETE sa row 50", "differential: 13 unexpected cell(s): lost sa_payroll_cell_overrides DELETE sa row 51; lost sa_payroll_cell_overrides DELETE sa row 52"),
    control("N13 duty_extensions read own or higher without the sa role arm is caught", variant('U3', 'duty_extensions', 'duty_ext: read own or higher', [["ARRAY['sa'::text, 'supervisor'::text]", "ARRAY['supervisor'::text]"]]), "differential: 67 unexpected cell(s): lost duty_extensions SELECT sa row 1; lost duty_extensions SELECT sa row 2"),
    control("N14 undertime_reports sa admin update without the supervisor role arm is caught", variant('U3', 'undertime_reports', 'undertime: sa admin update', [["ARRAY['sa'::text, 'supervisor'::text]", "ARRAY['sa'::text]"], ["ARRAY['sa'::text, 'supervisor'::text]", "ARRAY['sa'::text]"]]), "differential: 92 unexpected cell(s): lost undertime_reports UPDATE supervisor row 1; lost undertime_reports UPDATE supervisor row 2"),
    control("N15 beyond_12_hours read own or higher without the supervisor role arm is caught", variant('U3', 'beyond_12_hours', 'beyond_12: read own or higher', [["ARRAY['sa'::text, 'supervisor'::text]", "ARRAY['sa'::text]"]]), "differential: 22 unexpected cell(s): lost beyond_12_hours SELECT supervisor row 1; lost beyond_12_hours SELECT supervisor row 2"),
    control("N16 sa_soundoffs read own or admin without the supervisor role arm is caught", variant('U6', 'sa_soundoffs', 'sa_soundoffs: read own or admin', [["ARRAY['supervisor'::text]", 'ARRAY[]::text[]']]), "differential: 34 unexpected cell(s): lost sa_soundoffs SELECT supervisor row 1; lost sa_soundoffs SELECT supervisor row 2"),
    control('N17 biometric_scans: without the tier on BOTH its read and its ALL write policy the tier identities lose access (the exists-wrapped and exists-bare rules)', `${recreate('biometric_scans', 'biometric_scans_admin_read', 'SELECT', `${ACT} AND false`)}\n${recreate('biometric_scans', 'biometric_scans_admin_write', 'ALL', `${ACT} AND false`, `${ACT} AND false`)}`, "differential: 64 unexpected cell(s): lost biometric_scans DELETE admin row 1; lost biometric_scans DELETE admin row 2"),
    control('N18 a widened policy is caught', 'CREATE POLICY arm_widen ON public.dar_status_codes FOR INSERT TO authenticated WITH CHECK (true);', 'gained dar_status_codes INSERT'),
    { name: 'the witness rows the per-branch controls pin are the rows they are meant to be', check: WITNESS_CHECK, expect: 'pass' },
    // roles / permissive pin, forward and restore
    {
      name: 'N19 (emit-2 negative): a U2 whose dar_templates_admin_write goes TO public refuses with the roles/permissive pin',
      payload: unitWith('U2', 'dar_templates', 'dar_templates_admin_write', [['TO "authenticated"', 'TO public']]),
      check: 'SELECT 1;',
      expectError: 'roles/permissive differ: public.dar_templates.dar_templates_admin_write',
    },
    {
      name: 'a unit refuses an unexpected policy on its tables (postcondition bites)',
      fromTemplate: false, // never ran SETUP: its world is the bare fixture plus the stray policy
      setup: 'CREATE POLICY arm_stray ON public.dar_status_codes FOR SELECT TO authenticated USING (false);',
      check: 'SELECT 1;',
      expectError: 'unexpected policy public.dar_status_codes.arm_stray',
    },
    // source guard (R3-B1): a policy tightened after the drift check must not be reopened by the unit
    {
      name: 'source guard: U7 on a dar_entries_select_scoped tightened since the dump refuses, names the policy and leaves the tightened policy in place',
      payload: `ALTER POLICY "dar_entries_select_scoped" ON public."dar_entries" USING (false);
DO $deny$ BEGIN
  BEGIN
    EXECUTE $q$${unitText('U7')}$q$;
    RAISE EXCEPTION 'guard did not refuse the unit';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE '%source policy changed or missing%public.dar_entries.dar_entries_select_scoped%' THEN RAISE; END IF;
  END;
END $deny$;`,
      check: `DO $kept$ BEGIN
  IF (SELECT qual FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_entries' AND policyname = 'dar_entries_select_scoped') IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'the refused unit changed the tightened policy';
  END IF;
  IF (SELECT with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'dar_entries' AND policyname = 'dar_entries_write_admin') !~ 'profiles' THEN
    RAISE EXCEPTION 'the refused unit rewrote a sibling policy';
  END IF;
END $kept$;`,
      expect: 'pass',
    },
    // a unit is applied once: the source guard refuses a second pass (README step 7: --unit-state before any retry); atomic, so nothing moves
    {
      name: 'all eight units applied twice: the second pass is refused by the source guard',
      payload: `${ALL_UNITS}\n${ALL_UNITS}`,
      check: 'SELECT 1;',
      expectError: 'rls batch unit B3A U1: source policy changed or missing since the committed prod dump, nothing applied',
    },
    // restore leg
    {
      name: 'restore: B3a then the restore file puts every identity back to its own before',
      payload: ALL_UNITS + '\n' + RESTORE_FILE,
      check: `${CATALOG_SAME}\n${captureSql('after')}
${leakCheckSql}
${compareSql({ from: 'before', to: 'after' })}`,
      expect: 'pass',
    },
    {
      name: 'negative control: without the restore file the tier-only identities still differ from their own before (the restore arm bites)',
      payload: ALL_UNITS,
      check: `${captureSql('after')}\n${leakCheckSql}\n${compareSql({ from: 'before', to: 'after' })}`,
      expectError: "differential: 4700 unexpected cell(s): gained beyond_12_hours SELECT dm_only row 1; gained beyond_12_hours SELECT dm_only row 2",
    },
  ],
}
