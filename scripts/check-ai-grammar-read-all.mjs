#!/usr/bin/env node
// Catalog tripwire for public.ai_grammar_viewer_reads_all() (#1650), run after a from-zero replay.
//
//   node scripts/check-ai-grammar-read-all.mjs --docker            # the one supabase_db_* container (CI)
//   node scripts/check-ai-grammar-read-all.mjs --docker=<container>
//   node scripts/check-ai-grammar-read-all.mjs --print-sql
//   node scripts/check-ai-grammar-read-all.mjs --docker --no-self-test
//
// WHY. The helper copies the read-all arm of "guard_uirs: read scoped" and of "sa_critical_incidents: read own or
// higher". When it answers true the app skips the readable-id pre-read and the service-role rates/coaching functions
// return counts and narrative text for every report. A later migration that tightens either policy, changes its roles,
// or adds a RESTRICTIVE SELECT/ALL policy would leave the helper wider than RLS. A DO block inside a migration can only
// judge the state at its own position, so this asserts the COMPOSED catalog: the complete pinned definition of both
// policies, no other SELECT-applicable policy, no RESTRICTIVE SELECT/ALL policy, and the helper's own body
// (scripts/lib/ai-grammar-read-all-invariant.mjs). Any difference: "revisit ai_grammar_viewer_reads_all (#1650)".
//
// 🚨 THE SELF-TEST IS THE POINT, AND IT RUNS BY DEFAULT. A catalog check that matches nothing reports a clean run
// exactly like a compliant database. So each drift shape is MANUFACTURED inside a rolled-back transaction and the check
// must report it; the controls prove it does not cry wolf. A shape it cannot catch fails the step.
// Local docker only: the self-test runs ALTER/CREATE POLICY and CREATE OR REPLACE FUNCTION (queryJson refuses setup
// SQL on any other connection kind).

import process from 'node:process'
import { connectionFromArgv, queryJson } from './lib/catalog-query.mjs'
import { buildCatalogSql, evaluate, censusProblems, HINT, HELPER_SIGNATURE } from './lib/ai-grammar-read-all-invariant.mjs'

const argv = process.argv.slice(2)
if (argv.includes('--print-sql')) { console.log(buildCatalogSql()); process.exit(0) }

const conn = connectionFromArgv(argv)
if (conn.kind !== 'docker') {
  console.error('check-ai-grammar-read-all: pass --docker[=container] (a from-zero replay; this check has no production arm)')
  process.exit(2)
}

/** One round trip: optional planted DDL, then the catalog read, all rolled back. */
const read = (setup = '') => queryJson(conn, buildCatalogSql(), { setup })
const keyOf = (f) => `${f.kind}\t${f.object}`

// `ALTER POLICY … USING ((<live expr>) AND false)` built from the live expression, so the case cannot rot when the
// pinned policy is rewritten; it raises if the policy is missing so a rename cannot make it pass vacuously.
const tighten = (table, policy) => `DO $st$ DECLARE e text; BEGIN
  SELECT pg_get_expr(p.polqual, p.polrelid) INTO e FROM pg_policy p
   WHERE p.polrelid = 'public.${table}'::regclass AND p.polname = '${policy}';
  IF e IS NULL THEN RAISE EXCEPTION 'self-test: policy ${policy} not found'; END IF;
  EXECUTE format('ALTER POLICY %I ON public.${table} USING ((%s) AND false)', '${policy}', e);
END $st$;`
const UIR = { table: 'guard_uirs', policy: 'guard_uirs: read scoped', object: 'guard_uirs: "guard_uirs: read scoped"' }
const CI = { table: 'sa_critical_incidents', policy: 'sa_critical_incidents: read own or higher', object: 'sa_critical_incidents: "sa_critical_incidents: read own or higher"' }
const helperDef = (body) => `CREATE OR REPLACE FUNCTION ${HELPER_SIGNATURE.replace('(text)', '(p_kind text)')} RETURNS boolean
  LANGUAGE sql STABLE SET search_path TO '' AS $f$ ${body} $f$;`

export const SELF_TEST_CASES = [
  { name: 'uir-policy-tightened', why: '(a) the policy gains `AND false`: the helper would still say read-all',
    setup: tighten(UIR.table, UIR.policy), expect: [['policy-definition', UIR.object]] },
  { name: 'ci-policy-tightened', why: '(a) the same on the CI policy',
    setup: tighten(CI.table, CI.policy), expect: [['policy-definition', CI.object]] },
  { name: 'uir-policy-roles-changed', why: '(b) the policy is re-targeted to another role set',
    setup: `ALTER POLICY "${UIR.policy}" ON public.${UIR.table} TO authenticated, service_role;`, expect: [['policy-definition', UIR.object]] },
  { name: 'ci-policy-roles-changed', why: '(b) the same on the CI policy',
    setup: `ALTER POLICY "${CI.policy}" ON public.${CI.table} TO authenticated, service_role;`, expect: [['policy-definition', CI.object]] },
  { name: 'restrictive-for-all', why: '(c) a RESTRICTIVE FOR ALL policy narrows every read, including the read-all arm',
    setup: `CREATE POLICY zz_selftest_all ON public.${UIR.table} AS RESTRICTIVE FOR ALL TO authenticated USING (false);`,
    expect: [['restrictive-select-policy', 'guard_uirs: "zz_selftest_all"']] },
  { name: 'restrictive-for-select', why: '(d) a RESTRICTIVE FOR SELECT policy, on the CI table',
    setup: `CREATE POLICY zz_selftest_sel ON public.${CI.table} AS RESTRICTIVE FOR SELECT TO authenticated USING (false);`,
    expect: [['restrictive-select-policy', 'sa_critical_incidents: "zz_selftest_sel"']] },
  { name: 'helper-body-edited', why: '(e) the helper body is edited while the policies stay put',
    setup: helperDef('select true'), expect: [['helper-body', HELPER_SIGNATURE]] },
  { name: 'helper-dropped', why: 'the helper function is gone',
    setup: `DROP FUNCTION ${HELPER_SIGNATURE};`, expect: [['helper-missing', HELPER_SIGNATURE]] },
  { name: 'policy-dropped', why: 'the pinned policy was dropped or renamed',
    setup: `DROP POLICY "${UIR.policy}" ON public.${UIR.table};`, expect: [['policy-missing', UIR.object]] },
  { name: 'extra-permissive-select', why: 'a new permissive SELECT policy appears: re-read the helper',
    setup: `CREATE POLICY zz_selftest_perm ON public.${CI.table} AS PERMISSIVE FOR SELECT TO authenticated USING (true);`,
    expect: [['extra-select-policy', 'sa_critical_incidents: "zz_selftest_perm"']] },
  { name: 'extra-permissive-all', why: 'a new permissive FOR ALL policy also applies to SELECT',
    setup: `CREATE POLICY zz_selftest_perm_all ON public.${UIR.table} AS PERMISSIVE FOR ALL TO authenticated USING (true);`,
    expect: [['extra-select-policy', 'guard_uirs: "zz_selftest_perm_all"']] },
  { name: 'control-insert-and-restrictive-update', why: 'policies that never apply to SELECT must stay silent',
    setup: `CREATE POLICY zz_selftest_ins ON public.${UIR.table} AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (false);
CREATE POLICY zz_selftest_upd ON public.${CI.table} AS RESTRICTIVE FOR UPDATE TO authenticated USING (false);`, expect: [] },
  { name: 'control', why: 'nothing planted, nothing new reported', setup: '', expect: [] },
]

let failed = 0
const baseRows = read()
for (const p of censusProblems(baseRows)) { console.error(`check-ai-grammar-read-all: ${p}`); failed += 1 }
const live = evaluate(baseRows)
const baseline = new Set(live.map(keyOf))

if (argv.includes('--no-self-test')) {
  console.log('check-ai-grammar-read-all: SELF-TEST SKIPPED (--no-self-test) — a clean result below proves nothing on its own')
} else {
  for (const c of SELF_TEST_CASES) {
    const got = new Set(evaluate(read(c.setup)).map(keyOf))
    const want = new Set([...baseline, ...c.expect.map((e) => e.join('\t'))])
    const missing = [...want].filter((x) => !got.has(x))
    const extra = [...got].filter((x) => !want.has(x))
    if (missing.length || extra.length) {
      failed += 1
      console.error(`\n✗ self-test ${c.name} — ${c.why}`)
      for (const m of missing) console.error(`    NOT REPORTED (the check is blind to this): ${m.replace(/\t/g, '  ')}`)
      for (const x of extra) console.error(`    REPORTED BUT NOT EXPECTED: ${x.replace(/\t/g, '  ')}`)
    }
  }
  if (!failed) console.log(`check-ai-grammar-read-all: self-test ${SELF_TEST_CASES.length}/${SELF_TEST_CASES.length} — every planted drift caught, the controls stayed silent`)
}

if (live.length) {
  console.error(`\nai_grammar_viewer_reads_all drift — ${live.length} finding(s). ${HINT}:`)
  for (const f of live) console.error(`  ${f.kind.padEnd(26)} ${f.object}\n      ${f.detail}`)
  failed += 1
}
if (failed) process.exit(1)
console.log('check-ai-grammar-read-all: ✓ both policies, their only SELECT-applicable siblings (none) and the helper body match the pins')
