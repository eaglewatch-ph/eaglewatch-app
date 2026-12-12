// scripts/sql-arms/20261030090700-rls-b2-differential.mjs
// replay-ok: Disposable SQL test fixture with synthetic rows, not a migration generator.
//
// Admin-tier batch B2 (Clients, detachments and deployment): the differential proof (spec §4). The fixture holds prod's
// policies on the 35 tables as dumped in docs/rls/batches/b2.prod.json, plus 3 CONTEXT tables the policies read but the batch
// does not change (employees, sa_client_heads, dar_supervisor_coverage: rows only, RLS off, never probed) and the dump's context
// functions (sa_head_client_ids, is_inspection_supervisor, ...). The payload is the 8 real unit files.
//
// ORACLE. For every identity (14 + anon), table, probe form (filtered and plain writes, changed-value updates with and without
// SELECT visibility) and row: after == injected (today's access with 'admin' injected into super_admin / DM), except A2's DECLARED
// per-identity deltas (b2.a2Deltas). Each declared delta must happen and, for a loss, be complete. A2 is the only place B2 changes
// anyone's behaviour: inactive admin-holders lose all 11 gated policies, and an inactive SUPERVISOR also loses the three mixed
// ones (ddo_regen_requests_read / _insert, detachment_ddos_read: `admin OR supervisor`, no gate today), including the
// INSERT-only policy. Deltas are filtered to forms the injected pass allowed (a form nobody could use cannot "happen"); REQUIRED
// then proves the filter ate none of the cells that must exist (ASSERT_DELTAS), including every form the fixture generates for the
// two ALL policies (read from arm_policy_cmds: never pruned by hand).
//
// WITNESSES. Every retained non-admin branch of a rewritten policy, and every sub-branch of a link test (employees.user_id = uid vs
// uid = ANY (linked_user_ids) / linked_user_ids @> [uid]), has a row only it admits (b2.extraRows) and the per-branch negative
// controls N3a..N5b, N12, N13 each remove ONE link test or branch and must lose exactly its witness row: that is also the executed
// check that each witness is admitted by exactly one branch (a second lost cell would be a non-exclusive witness).
//
// LEAK CHECK. After every capture, leakCheckSql proves each probe was undone (row counts, arm_mark) as the superuser.
// LIVENESS. compareSql(coverage) refuses an identity that allowed nothing (a broken JWT claim reads as anon), an empty "from"
// pass, a coverage floor miss, a mustAllow branch never exercised, and a tier-only identity that never gained access.
//
// CATALOG_MOVE. The 35 tables' policies keep names / cmd / permissive / roles, except detachment_shift_audit.admin_select
// {public} -> {authenticated} (spec §4), which must have happened. The restore arm proves the reviewed restore file puts everyone
// back to their own "before" and the catalog byte-for-byte.
//
// The lock-contention (wall-clock) probes live in 20261030090701-rls-b2-lock-probes.mjs: timing arms are never frozen.
import { readFileSync } from 'node:fs'
import b2 from '../rls-admin-tier/batches/b2.mjs'
import { restoreSectionSql } from '../rls-admin-tier/sections.mjs'
import { fixtureSql, captureSql, uid, EMP, DET, compareSql, deltasSql, leakCheckSql, formsOf, INJECT_ADMIN, UNINJECT_ADMIN } from '../lib/rls-differential.mjs'

const dump = JSON.parse(readFileSync('docs/rls/batches/b2.prod.json', 'utf8'))
const baseline = JSON.parse(readFileSync('docs/rls/batches/b2.baseline-before.json', 'utf8'))
const TABLES = [...new Set(b2.units.flatMap((u) => u.tables))]
const FILES = b2.units.map((u) => `supabase/migrations/${u.stamp}_${u.slug}.sql`)
const TEXTS = FILES.map((f) => readFileSync(f, 'utf8'))
const ALL_UNITS = TEXTS.join('\n')
const unitIx = (label) => { const i = b2.units.findIndex((u) => u.label === label); if (i < 0) throw new Error('no unit ' + label); return i }
const unitText = (label) => TEXTS[unitIx(label)]
const unitBody = (label) => unitText(label).split('-- BEGIN UNIT')[1].split('-- END UNIT')[0]
const B_UNITS = b2.units.filter((u) => u.label !== 'A2').map((u) => unitText(u.label)).join('\n') // U1..U7
const A2_FILE = unitText('A2')
const RESTORE_FILE = readFileSync(`docs/runbooks/${b2.dumpDate}-rls-b2-restore.sql`, 'utf8')

// ---- policy text edits: every control starts from the GENERATED text and changes one thing ----
const TIER = '(SELECT public.is_admin_tier())'
const ACT = '(SELECT public.is_active_user())'
const UID = '( SELECT auth.uid() AS uid)'
function blockOf(text, table, name) {
  const head = `CREATE POLICY "${name}" ON public."${table}"`
  const i = text.indexOf(head)
  if (i < 0) throw new Error(`b2 differential: no ${head} in the unit text`)
  return { i, j: text.indexOf(';\n', i) + 1 }
}
// edits: [from, to, nth = 0]: replaces the nth occurrence of `from` inside the one CREATE POLICY block; throws when absent.
function editBlock(block, edits, what) {
  let s = block
  for (const [from, to, nth = 0] of edits) {
    let at = -1
    for (let k = 0; k <= nth; k++) { at = s.indexOf(from, at + 1); if (at < 0) throw new Error(`b2 differential: ${what}: "${from}" #${nth} not found`) }
    s = s.slice(0, at) + to + s.slice(at + from.length)
  }
  if (s === block) throw new Error(`b2 differential: ${what}: the edit changed nothing`)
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
// The link test of an employees join: user_id link OR array link, in the two spellings the generated text uses.
const LINK_CONTAINS = `((e.user_id = ${UID}) OR (e.linked_user_ids @> ARRAY[${UID}]))`
const LINK_ANY = `((e.user_id = ${UID}) OR (${UID} = ANY (e.linked_user_ids)))`
const ONLY_USER = `(e.user_id = ${UID})`
const ONLY_CONTAINS = `(e.linked_user_ids @> ARRAY[${UID}])`
const ONLY_ANY = `(${UID} = ANY (e.linked_user_ids))`

// The U3 restore section with admin_select recreated TO authenticated instead of TO public (the restore roles pin must refuse it).
const U3_RESTORE = restoreSectionSql(RESTORE_FILE, 'U3', 'restore file')
if (U3_RESTORE.error) throw new Error(U3_RESTORE.error)
const ADMIN_SELECT_HEAD = 'CREATE POLICY "admin_select" ON public."detachment_shift_audit"\n      AS PERMISSIVE FOR SELECT TO public'
if (!U3_RESTORE.sql.includes(ADMIN_SELECT_HEAD)) throw new Error('b2 differential: the U3 restore section no longer recreates admin_select TO public')
const U3_RESTORE_WRONG_ROLES = U3_RESTORE.sql.replace(ADMIN_SELECT_HEAD, ADMIN_SELECT_HEAD.replace('TO public', 'TO authenticated'))

// ---- the fixture ----
const A2 = b2.units.find((u) => u.active).active
const polCmd = (table, name) => dump.policies.find((p) => p.table === table && p.name === name).cmd
const batchCmds = [
  ...baseline.policies.map((e) => ({ table: e.table, cmd: e.cmd })),
  ...A2.map((a) => ({ table: a.table, cmd: polCmd(a.table, a.name) })),
]
const fixture = `CREATE EXTENSION dblink;\n` + fixtureSql({ dump, tables: TABLES, context: b2.context.tables, batchPolicyCmds: batchCmds, extraRows: b2.extraRows, mustAllow: b2.mustAllow })

// ---- A2's declared deltas ----
const MIXED = new Set(b2.a2Deltas.mixed.policies)
const A2_DELTAS = A2.flatMap((a) => {
  const cmd = polCmd(a.table, a.name)
  const idents = MIXED.has(a.name) ? [...b2.a2Deltas.all, ...b2.a2Deltas.mixed.idents] : b2.a2Deltas.all
  return formsOf(cmd).flatMap((form) => idents.map((ident) => ({ k: 'lost', ident, table: a.table, cmd: form })))
})
const tableList = TABLES.map((t) => `'${t}'`).join(', ')
const POLICY_COLS = 'tablename, policyname, cmd, permissive, roles::text AS roles, qual, with_check'
const SNAP = `CREATE TABLE public.arm_pol_snap AS SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList});\n`
const SETUP = `${SNAP}${captureSql('before')}${INJECT_ADMIN}\n${captureSql('injected')}${UNINJECT_ADMIN}`
const FLOOR = 14500 // ~80% of the 18169 allowed cells the injected pass measures (NOTICE of the main arm, 2026-10-29)
// Forms with no allowed cell for an identity before A2 cannot "happen": keep only the forms where the oracle pass allowed
// something. The harness checks the rest (complete loss) on what remains.
const DECLARE_A2 = `${deltasSql(A2_DELTAS)}
DELETE FROM public.arm_deltas x WHERE NOT EXISTS (
  SELECT 1 FROM public.arm_matrix m WHERE m.pass = 'injected' AND (m.ident, m.tbl, m.cmd) = (x.ident, x.tbl, x.cmd));`
// M1: after the filter every declared delta that must exist still exists (the filter cannot silently eat them).
const ADMIN_HOLDERS = b2.a2Deltas.all
const SELECT_POLICIES = A2.filter((a) => polCmd(a.table, a.name) === 'SELECT')
const ALL_POLICIES = A2.filter((a) => polCmd(a.table, a.name) === 'ALL')
const UPDATE_POLICIES = A2.filter((a) => polCmd(a.table, a.name) === 'UPDATE')
const INSERT_POLICIES = A2.filter((a) => polCmd(a.table, a.name) === 'INSERT')
const cells = (idents, table, cmds) => idents.flatMap((i) => cmds.map((c) => `('${i}', '${table}', '${c}')`))
const REQUIRED = [
  ...SELECT_POLICIES.flatMap((a) => cells(ADMIN_HOLDERS, a.table, ['SELECT'])),
  ...UPDATE_POLICIES.flatMap((a) => cells(ADMIN_HOLDERS, a.table, ['UPDATE', 'UPDATE_PLAIN'])), // ddo_regen_requests_admin_update
  ...INSERT_POLICIES.flatMap((a) => cells(ADMIN_HOLDERS, a.table, ['INSERT'])), // ddo_regen_requests_insert: the INSERT-only policy
  ...cells(b2.a2Deltas.mixed.idents, 'ddo_regen_requests', ['SELECT', 'INSERT']),
  ...cells(b2.a2Deltas.mixed.idents, 'detachment_ddos', ['SELECT']),
]
// The two ALL policies: EVERY form the fixture generates for their tables (arm_policy_cmds), for both admin-holders.
const ALL_TABLES = [...new Set(ALL_POLICIES.map((a) => `'${a.table}'`))].join(', ')
const ASSERT_DELTAS = `DO $d$ DECLARE gone text[]; total int; allforms text; BEGIN
  SELECT array_agg(format('%s %s %s', r.ident, r.tbl, r.cmd) ORDER BY r.tbl, r.cmd, r.ident) INTO gone
    FROM (VALUES ${[...new Set(REQUIRED)].join(', ')}) r(ident, tbl, cmd)
   WHERE NOT EXISTS (SELECT 1 FROM public.arm_deltas x WHERE x.k = 'lost' AND (x.ident, x.tbl, x.cmd) = (r.ident, r.tbl, r.cmd));
  IF gone IS NOT NULL THEN RAISE EXCEPTION 'A2 deltas filtered away (the oracle allowed nothing there): %', array_to_string(gone, ', '); END IF;
  SELECT array_agg(format('%s %s %s', i.ident, c.tbl, c.cmd) ORDER BY c.tbl, c.cmd, i.ident) INTO gone
    FROM (SELECT DISTINCT tbl, cmd FROM public.arm_policy_cmds WHERE tbl IN (${ALL_TABLES})) c, (VALUES ${ADMIN_HOLDERS.map((i) => `('${i}')`).join(', ')}) i(ident)
   WHERE NOT EXISTS (SELECT 1 FROM public.arm_deltas x WHERE x.k = 'lost' AND (x.ident, x.tbl, x.cmd) = (i.ident, c.tbl, c.cmd));
  IF gone IS NOT NULL THEN RAISE EXCEPTION 'A2 deltas filtered away on an ALL policy (every generated form must be declared): %', array_to_string(gone, ', '); END IF;
  SELECT string_agg(format('%s:%s', tbl, cmd), ' ' ORDER BY tbl, cmd) INTO allforms FROM (SELECT DISTINCT tbl, cmd FROM public.arm_policy_cmds WHERE tbl IN (${ALL_TABLES})) z;
  SELECT count(*) INTO total FROM public.arm_matrix WHERE pass = 'injected';
  RAISE NOTICE 'injected pass allowed cells: %; ALL-policy forms required for both admin-holders: %', total, allforms;
END $d$;`
// M4b: the catalog moved exactly as declared: same names, command, permissive flag and roles, except
// detachment_shift_audit.admin_select public -> authenticated (spec §4), which must have happened.
const CATALOG_MOVE = `DO $cat$ DECLARE bad text[]; moved int; BEGIN
  SELECT array_agg(format('%s.%s (%s)', coalesce(c.tablename, s.tablename), coalesce(c.policyname, s.policyname),
                          CASE WHEN s.policyname IS NULL THEN 'added' WHEN c.policyname IS NULL THEN 'removed' ELSE 'cmd/permissive/roles differ' END))
    INTO bad
    FROM public.arm_pol_snap s
    FULL JOIN (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList})) c
      ON (s.tablename, s.policyname) = (c.tablename, c.policyname)
   WHERE (s.cmd IS NULL OR c.cmd IS NULL OR (s.cmd, s.permissive, s.roles) IS DISTINCT FROM (c.cmd, c.permissive, c.roles))
     AND NOT (s.tablename = 'detachment_shift_audit' AND s.policyname = 'admin_select'
              AND s.roles = '{public}' AND c.roles = '{authenticated}' AND s.cmd = c.cmd AND s.permissive = c.permissive);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'catalog: unexpected policy change(s): %', array_to_string(bad, ', '); END IF;
  SELECT count(*) INTO moved FROM public.arm_pol_snap s JOIN pg_policies c ON (s.tablename, s.policyname) = (c.tablename, c.policyname)
   WHERE s.tablename = 'detachment_shift_audit' AND s.policyname = 'admin_select' AND s.roles = '{public}' AND c.roles::text = '{authenticated}';
  IF moved <> 1 THEN RAISE EXCEPTION 'catalog: detachment_shift_audit.admin_select did not move public -> authenticated'; END IF;
END $cat$;`
// M4a: after the restore the catalog is byte-for-byte the snapshot, both ways.
const CATALOG_SAME = `DO $same$ DECLARE a int; b int; BEGIN
  SELECT count(*) INTO a FROM (SELECT * FROM public.arm_pol_snap EXCEPT SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList})) x;
  SELECT count(*) INTO b FROM (SELECT ${POLICY_COLS} FROM pg_policies WHERE schemaname = 'public' AND tablename IN (${tableList}) EXCEPT SELECT * FROM public.arm_pol_snap) y;
  IF a + b > 0 THEN RAISE EXCEPTION 'catalog: restore is not byte-faithful: % policies missing or different, % extra or different', a, b; END IF;
END $same$;`
const FP = `SELECT md5(string_agg(concat_ws('|', tablename, policyname, cmd, permissive, roles::text, coalesce(qual, '<null>'), coalesce(with_check, '<null>')), E'\\n' ORDER BY tablename, policyname)) AS fp FROM pg_policies WHERE schemaname = 'public'`
const FP_SAME = (a, b, what) => `DO $fp$ DECLARE was text; now_ text; BEGIN
  SELECT fp INTO was FROM public.${a};
  SELECT fp INTO now_ FROM public.${b};
  IF was IS NULL OR now_ IS NULL THEN RAISE EXCEPTION 'fingerprint missing (was %, now %)', was, now_; END IF;
  IF was <> now_ THEN RAISE EXCEPTION '${what} changed the policy catalog (% -> %)', was, now_; END IF;
END $fp$;`
const CHECK_AFTER = `${DECLARE_A2}
${ASSERT_DELTAS}
${captureSql('after')}
${leakCheckSql}
${compareSql({ from: 'injected', to: 'after', coverage: true, floor: FLOOR, tierFlip: true })}`

// The witness rows the per-branch controls pin. Row numbers were read from the executed controls (each reports exactly one lost
// cell) and are cross-checked by the 'witness rows' arm below against the columns that identify the row, so a fixture change
// that shifts a row number fails THAT arm instead of silently re-pointing a control at another row.
const D = (n) => `'${DET(n)}'`
const WITNESS = {
  N3A: { table: 'guard_requests', where: `detachment_id = ${D(1)}`, row: 46 }, // detachment supervisor linked by user_id only
  N3B: { table: 'guard_requests', where: `detachment_id = ${D(5)}`, row: 47 }, // detachment supervisor linked by linked_user_ids only
  N4A: { table: 'guard_requests', where: `subject_guard_id = '${EMP(7)}'`, row: 21 }, // subject guard linked by user_id
  N4B: { table: 'guard_requests', where: `subject_guard_id = '${EMP(6)}'`, row: 22 }, // subject guard linked by linked_user_ids
  N5: { table: 'detachment_shift_change_requests', where: `requested_by = '${uid(5)}' AND detachment_id = ${D(4)}`, row: 37 }, // SA head branch
  N5A: { table: 'detachment_shift_change_requests', where: `requested_by = '${uid(5)}' AND detachment_id = ${D(3)}`, row: 35 }, // same-client, user_id link
  N5B: { table: 'detachment_shift_change_requests', where: `requested_by = '${uid(5)}' AND detachment_id = ${D(8)}`, row: 36 }, // same-client, array link
  N12: { table: 'detachment_posts', where: `detachment_id = ${D(6)}`, row: 26 }, // coverage-only (is_inspection_supervisor)
  N13: { table: 'augmentation_reports', where: `submitted_by = '${uid(6)}' AND detachment_id = ${D(5)}`, row: 77 }, // array-linked supervisor insert
}
const WITNESS_CHECK = `DO $w$ DECLARE bad text[] := '{}'; got int[]; BEGIN
${Object.entries(WITNESS).map(([k, w]) => `  SELECT array_agg(arm_row) INTO got FROM arm_src.${w.table} WHERE ${w.where};
  IF got IS DISTINCT FROM ARRAY[${w.row}] THEN bad := bad || format('${k} (${w.table}): expected row ${w.row}, got %s', got); END IF;`).join('\n')}
  IF cardinality(bad) > 0 THEN RAISE EXCEPTION 'witness rows moved: %', array_to_string(bad, '; '); END IF;
END $w$;`
const W = (k) => WITNESS[k].row

// One control: after all 8 units, `inject` changes one thing, CHECK_AFTER must fail with exactly `expectError`.
const control = (name, inject, expectError) => ({ name, inject, check: CHECK_AFTER, expectError })
// Per-branch controls: exactly one lost cell, the witness row. `row` was read from the executed run and cross-checked with
// SELECT arm_row FROM arm_src.<table> WHERE <the witness's columns> (see the report).
const lostOne = (table, form, ident, row) => `differential: 1 unexpected cell(s): lost ${table} ${form} ${ident} row ${row}`

export default {
  fixture,
  // One psql session per arm is a 15-identity capture (~18k cells). Measured 2026-10-29 on a loaded Mac: the template build took
  // up to 97 s, and CI ran B1 (a smaller spec) ~3x slower than local, so 300 s left only ~3% margin. 600 s is the runner's
  // ceiling (MAX_SPEC_SESSION_TIMEOUT_MS) and still kills a hung arm. An unloaded local run on 2026-10-30 took 352 s in total.
  sessionTimeoutMs: 600_000,
  // SETUP (the policy snapshot and the before / injected captures) is the same for every arm but one, so the runner builds it
  // once and each arm starts from a copy (`template` in scripts/verify-sql-arms.mjs). It leaves no session state the arms read:
  // the units never call auth.uid() or read request.jwt.claims while applying, and every capture sets its own.
  template: SETUP,
  payload: ALL_UNITS,
  arms: [
    // 1
    { name: 'pre-fix: without B2 the tier-only identities differ from the injected baseline (the oracle bites)', payload: 'SELECT 1;', check: CHECK_AFTER, expectError: 'unexpected cell(s): lost augmentation_reports INSERT dm_only row 79; lost augmentation_reports INSERT super_only row 78' },
    // 2
    { name: 'B2 + A2: after == injected for every identity, row and probe form, except the declared A2 deltas', check: `${CATALOG_MOVE}\n${CHECK_AFTER}`, expect: 'pass' },
    // 3-5: A2's mixed policies (admin OR supervisor); 4 and 5 are the plan's N2 (supervisor-only, then literal)
    control("negative control: ddo_regen_requests_read without its supervisor arm is caught", recreate('ddo_regen_requests', 'ddo_regen_requests_read', 'SELECT', `${ACT} AND ${TIER}`), 'lost ddo_regen_requests SELECT supervisor'),
    // The supervisor arm loses its ownership bound (requested_by = auth.uid()) while the admin arm keeps it: only the supervisor gains.
    // (Dropping the conjunct from the whole WITH CHECK also gains every tier identity, and those cells sort first.)
    control('negative control: ddo_regen_requests_insert whose supervisor arm is no longer bound to requested_by = auth.uid() is caught',
      variant('A2', 'ddo_regen_requests', 'ddo_regen_requests_insert', [[`(requested_by = ${UID}) AND (${TIER} OR `, `((requested_by = ${UID}) AND ${TIER}) OR (`]]),
      'differential: 24 unexpected cell(s): gained ddo_regen_requests INSERT supervisor row 1; '),
    // The plan's literal N2: the requested_by = auth.uid() bound is dropped from BOTH arms. The tier identities gain first (they sort
    // before supervisor), which pins the admin arm's bound; the supervisor-only variant above no longer covers it.
    control('N2 (plan, literal): ddo_regen_requests_insert with no requested_by = auth.uid() bound on either arm is caught on the admin arm',
      variant('A2', 'ddo_regen_requests', 'ddo_regen_requests_insert', [[`(requested_by = ${UID}) AND `, '']]),
      'differential: 121 unexpected cell(s): gained ddo_regen_requests INSERT admin row 1; '),
    // 6-12: per-branch controls, each removes ONE link test and must lose exactly its witness row
    control('N3a guard_requests.scoped_read: the detachment-supervisor branch without (e.user_id = uid) loses the user_id-linked supervisor row', variant('U4', 'guard_requests', 'scoped_read', [[LINK_CONTAINS, ONLY_CONTAINS, 0]]), lostOne('guard_requests', 'SELECT', 'supervisor', W('N3A'))),
    control('N3b guard_requests.scoped_read: the detachment-supervisor branch without (e.linked_user_ids @> uid) loses the array-linked supervisor row', variant('U4', 'guard_requests', 'scoped_read', [[LINK_CONTAINS, ONLY_USER, 0]]), lostOne('guard_requests', 'SELECT', 'supervisor', W('N3B'))),
    control('N4a guard_requests.scoped_read: the subject-guard EXISTS without (e.user_id = uid) loses the guard row', variant('U4', 'guard_requests', 'scoped_read', [[LINK_CONTAINS, ONLY_CONTAINS, 1]]), lostOne('guard_requests', 'SELECT', 'guard', W('N4A'))),
    control('N4b guard_requests.scoped_read: the subject-guard EXISTS without (e.linked_user_ids @> uid) loses the array-linked supervisor row', variant('U4', 'guard_requests', 'scoped_read', [[LINK_CONTAINS, ONLY_USER, 1]]), lostOne('guard_requests', 'SELECT', 'supervisor', W('N4B'))),
    control('N5 detachment_shift_change_requests.sa_or_admin_insert without the sa_head_client_ids() branch loses the SA-head row', variant('U3', 'detachment_shift_change_requests', 'sa_or_admin_insert', [[' OR (EXISTS ( SELECT 1 FROM detachments hd WHERE ((hd.id = detachment_shift_change_requests.detachment_id) AND (hd.client_id IN ( SELECT sa_head_client_ids() AS sa_head_client_ids)))))', '']]), lostOne('detachment_shift_change_requests', 'INSERT', 'sa', W('N5'))),
    control('N5a same policy, SA same-client branch without (e.user_id = uid) loses the user_id-linked SA row', variant('U3', 'detachment_shift_change_requests', 'sa_or_admin_insert', [[LINK_ANY, ONLY_ANY]]), lostOne('detachment_shift_change_requests', 'INSERT', 'sa', W('N5A'))),
    control('N5b same policy, SA same-client branch without (uid = ANY (e.linked_user_ids)) loses the array-linked SA row', variant('U3', 'detachment_shift_change_requests', 'sa_or_admin_insert', [[LINK_ANY, ONLY_USER]]), lostOne('detachment_shift_change_requests', 'INSERT', 'sa', W('N5B'))),
    // 13-14
    control("negative control: unmanned_reviews read sa+ without the sa role is caught", variant('U3', 'unmanned_post_reviews', 'unmanned_reviews: read sa+', [["ARRAY['sa'::text, 'supervisor'::text]", "ARRAY['supervisor'::text]"]]), 'lost unmanned_post_reviews SELECT sa'),
    control('negative control: a widened policy is caught', 'CREATE POLICY arm_widen ON public.clients FOR INSERT TO authenticated WITH CHECK (true);', 'gained clients INSERT'),
    // 15-17: A2 (17 is N10)
    control('negative control: A2 not applied on idof_import_runs is caught', recreate('idof_import_runs', 'idof_import_runs_read', 'SELECT', TIER), 'declared delta did not happen: lost inactive_admin idof_import_runs SELECT'),
    control('negative control: A2 gating only the admin arm of detachment_ddos_read leaves the inactive supervisor with every row (missing delta)',
      recreate('detachment_ddos', 'detachment_ddos_read', 'SELECT', `(${ACT} AND ${TIER}) OR (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND (profiles.roles && ARRAY['supervisor'::text]))))`),
      'declared delta did not happen: lost inactive_supervisor detachment_ddos SELECT'),
    {
      name: 'N10 (executed M15 negative): an A2 unit whose ddo_regen_requests_insert lost its is_active_user() gate refuses with the postcondition',
      payload: `${B_UNITS}\n${unitWith('A2', 'ddo_regen_requests', 'ddo_regen_requests_insert', [[`${ACT} AND `, '']])}`,
      check: 'SELECT 1;',
      expectError: 'no active-user gate: public.ddo_regen_requests.ddo_regen_requests_insert',
    },
    // 18-19: emit-2 roles/permissive pin, forward and restore
    {
      name: 'N11 (emit-2 negative): a U3 whose admin_select stays TO public refuses with the roles/permissive pin',
      payload: `${unitWith('U3', 'detachment_shift_audit', 'admin_select', [['TO "authenticated"', 'TO public']])}`,
      check: 'SELECT 1;',
      expectError: 'roles/permissive differ: public.detachment_shift_audit.admin_select',
    },
    {
      name: 'N11r (restore pin negative): the U3 restore section recreating admin_select TO authenticated refuses with the restore roles/permissive pin',
      payload: `${ALL_UNITS}\n${U3_RESTORE_WRONG_ROLES}`,
      check: 'SELECT 1;',
      expectError: 'rls batch restore U3: roles/permissive differ: public.detachment_shift_audit.admin_select',
    },
    // 20-21: coverage-only and array-link witnesses
    control('N12 detachment_posts_select_scoped without OR is_inspection_supervisor(detachment_id) loses the coverage-only row', variant('U2', 'detachment_posts', 'detachment_posts_select_scoped', [[' OR is_inspection_supervisor(detachment_id)', '']]), lostOne('detachment_posts', 'SELECT', 'supervisor', W('N12'))),
    control("N13 aug: insert own, supervisor branch without (uid = ANY (e.linked_user_ids)) loses the array-linked supervisor row", variant('U4', 'augmentation_reports', 'aug: insert own', [[LINK_ANY, ONLY_USER]]), lostOne('augmentation_reports', 'INSERT', 'supervisor', W('N13'))),
    // 22
    { name: 'the witness rows the per-branch controls pin are the rows they are meant to be', check: WITNESS_CHECK, expect: 'pass' },
    // 23
    {
      name: 'a unit refuses an unexpected policy on its tables (postcondition bites)',
      fromTemplate: false, // never ran SETUP: its world is the bare fixture plus the stray policy
      setup: 'CREATE POLICY arm_stray ON public.store_types FOR SELECT TO authenticated USING (false);',
      check: 'SELECT 1;',
      expectError: 'unexpected policy public.store_types.arm_stray',
    },
    // 24
    {
      name: 'U1..U7 applied twice before A2: the catalog fingerprint is unchanged by the second pass (a B re-run before A2 is a no-op), then A2: behaviour is injected + A2 deltas',
      payload: `${B_UNITS}\nCREATE TABLE public.arm_fp1 AS ${FP};\n${B_UNITS}\nCREATE TABLE public.arm_fp2 AS ${FP};\n${A2_FILE}`,
      check: `${FP_SAME('arm_fp1', 'arm_fp2', 'applying U1..U7 a second time')}\n${CHECK_AFTER}`,
      expect: 'pass',
    },
    // 25
    {
      name: 'all eight units applied, then U1, U4, U6, U7 and A2 again (U2/U3/U5 refuse after A2): the fingerprint is unchanged and behaviour is still injected + A2 deltas',
      payload: `${ALL_UNITS}\nCREATE TABLE public.arm_fp AS ${FP};\n${['U1', 'U4', 'U6', 'U7', 'A2'].map(unitText).join('\n')}\nCREATE TABLE public.arm_fp_after AS ${FP};`,
      check: `${FP_SAME('arm_fp', 'arm_fp_after', 're-applying U1, U4, U6, U7 and A2')}\n${CHECK_AFTER}`,
      expect: 'pass',
    },
    // 26-28
    ...['U5', 'U2', 'U3'].map((label) => ({
      name: `${label} re-run after A2 refuses (its DROP/CREATE would drop A2's active-user gate on the shared policies)`,
      payload: `${ALL_UNITS}\n${unitBody(label)}`,
      check: 'SELECT 1;',
      expectError: 'A-unit already applied',
    })),
    // 29-30
    {
      name: 'restore: B2 + A2 then the restore file puts every identity back to its own before',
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
      expectError: 'unexpected cell(s): gained augmentation_reports INSERT dm_only row 79; gained augmentation_reports INSERT super_only row 78',
    },
  ],
}
