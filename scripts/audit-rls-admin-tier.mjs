#!/usr/bin/env node
// scripts/audit-rls-admin-tier.mjs — the admin-tier catalog audit (docs/rls/README.md).
//
//   npm run verify:rls-admin-tier   after a from-zero replay (CI replay job): ratchet + contract + plan-cache probe + self-tests
//   npm run audit:rls-admin-tier    weekly against PROD (read-only): ratchet + contract, census floor
//   node scripts/audit-rls-admin-tier.mjs --write-baseline --docker[=name]   regenerate the baseline from the replay
//   node scripts/audit-rls-admin-tier.mjs --from-json=<file>   prod read saved from execute_sql
//                                   (file: {"policies": …, "functions": …, "helpers": …}; queries: --print-sql)
//
// (1) Ratchet: every policy that gates on 'admin' without the tier, directly or through a function
//     whose body does (transitively), compared BY IDENTITY (schema, table, name, cmd) with
//     docs/rls/admin-tier-baseline.json. A new identity fails. A stale entry fails on the replay
//     (batches must shrink the baseline) and warns on prod (prod can be ahead between apply and merge).
//     Unwrapped helper calls count as legacy too.
// (2) Helper contract (scripts/lib/admin-tier-contract.mjs) on the FINAL definitions.
// (3) Replay only: a forced-generic-plan cross-user probe through is_admin_tier() and is_admin(), in a
//     rolled-back transaction. generic_plans counts plans, not reuse; the proof that the SAME cached plan
//     answers for the next user is the IMMUTABLE self-test, which can only leak if the plan is reused.
// Scope: FUNCTIONS_SQL reads public sql/plpgsql functions only, so a policy that calls a function in another
// schema (or one written in another language) is not traced through its body; only its own text is judged.
// Self-tests (replay only, each rolled back) plant: a legacy policy, a split USING/WITH CHECK, an
// IMMUTABLE is_admin_tier() (contract AND probe must both flag), an anon grant, an unwrapped call, and a
// helper body swapped for an always-true / fixed-actor body with metadata and ACL untouched.
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { connectionFromArgv, queryJson, runScript, delimited, extractDelimited, assertDockerForWrites } from './lib/catalog-query.mjs'
import { classifyPredicate, legacyFunctionNames, unwrappedHelperCalls } from './lib/admin-tier-matchers.mjs'
import { helperFactsSql, contractProblems, ADMIN_TIER_HELPERS } from './lib/admin-tier-contract.mjs'
import { CENSUS_FLOOR } from './lib/policy-snapshot.mjs'

const BASELINE = 'docs/rls/admin-tier-baseline.json'
export const POLICIES_SQL = `SELECT schemaname::text AS schema, tablename::text AS "table", policyname::text AS name, cmd,
  qual AS "using", with_check AS "check" FROM pg_policies WHERE schemaname IN ('public', 'storage')`
export const FUNCTIONS_SQL = `SELECT p.proname::text AS name, p.prosrc AS body FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
  WHERE n.nspname = 'public' AND p.prokind = 'f' AND l.lanname IN ('sql', 'plpgsql')`

export const FUNCTIONS_FLOOR = 100

// The read must not be blind: policies, the four helpers and the function bodies the via-function trace depends on.
// Applies to every read, prod included.
export function censusProblems(cat) {
  const out = []
  if (cat.policies.length < CENSUS_FLOOR) out.push(`census saw ${cat.policies.length} policies (< ${CENSUS_FLOOR}); the read is blind`)
  const found = cat.helpers.filter((h) => h.found).length
  if (found !== ADMIN_TIER_HELPERS.length) out.push(`census found ${found} of ${ADMIN_TIER_HELPERS.length} helpers`)
  if (cat.functions.length < FUNCTIONS_FLOOR || !cat.functions.some((f) => f.name === 'is_admin_tier')) {
    out.push(`census saw ${cat.functions.length} public functions (< ${FUNCTIONS_FLOOR}) or no is_admin_tier(); the via-function trace is blind`)
  }
  return out
}

// A classifier that cannot see 'admin' would report 0 legacy and, on prod where stale is only a warning, pass.
export function classifierCanary() {
  return classifyPredicate("roles @> ARRAY['admin'::text]", new Set()).length > 0
    ? null
    : "classifier canary failed: classifyPredicate no longer flags roles @> ARRAY['admin']"
}
// On prod, stale entries only warn (prod can be ahead of the merge). Most of the baseline going stale at once
// means the read or the classifier is blind, not that a hundred policies were fixed overnight.
export function blindProdRead(stale, baseline) {
  const live = baseline.policies.filter((p) => !p.prod_only).length
  // prod_only entries are on prod by design; they count in neither the numerator nor the denominator
  const staleLive = stale.filter((p) => !p.prod_only).length
  return live > 0 && staleLive * 2 >= live
    ? `${staleLive} of ${live} baseline entries look stale at once: the classifier or the read looks blind (or prod is ahead of main: a batch applied before its baseline PR merged)`
    : null
}

// kind: 'literal' (the policy text checks 'admin' without the tier; B1–B5 rewrite it) or 'via-function' (it only
// calls a function whose body does, listed in via; R1 clears it by rewriting the function).
// Anchored: a via-function reason ('calls fn(), whose body checks 'admin' without the tier') contains the same words.
export function tagLegacy({ reasons, ...p }) {
  const via = [...new Set(reasons.flatMap((r) => [...r.matchAll(/calls (\w+)\(\)/g)].map((m) => m[1])))].sort()
  const literal = reasons.some((r) => /^(?:USING|WITH CHECK) checks 'admin' without the tier/.test(r))
  return { ...p, kind: literal ? 'literal' : 'via-function', ...(via.length ? { via } : {}) }
}

const idKey = (p) => JSON.stringify([p.schema, p.table, p.name, p.cmd])

export function legacyPolicies(policies, fnRows) {
  const bodies = new Map()
  for (const f of fnRows) bodies.set(f.name, (bodies.get(f.name) ?? '') + '\n' + f.body) // overloads: any legacy body taints the name
  const legacyFns = legacyFunctionNames(bodies)
  const out = []
  for (const p of policies) {
    // USING and WITH CHECK are judged separately: a tier-aware USING must not hide an admin-only WITH CHECK.
    const reasons = [
      ...classifyPredicate(p.using ?? '', legacyFns).map((r) => `USING ${r}`),
      ...classifyPredicate(p.check ?? '', legacyFns).map((r) => `WITH CHECK ${r}`),
    ]
    if (reasons.length) out.push({ schema: p.schema, table: p.table, name: p.name, cmd: p.cmd, reasons })
  }
  return out.sort((a, b) => (idKey(a) < idKey(b) ? -1 : 1))
}

// Independent of the baseline: a bare helper call is never grandfathered.
export function unwrappedPolicies(policies) {
  const out = []
  for (const p of policies) {
    const helpers = [...unwrappedHelperCalls(p.using ?? ''), ...unwrappedHelperCalls(p.check ?? '')]
    if (helpers.length) out.push({ schema: p.schema, table: p.table, name: p.name, cmd: p.cmd, helpers })
  }
  return out
}

export function ratchet(legacy, baseline, mode) {
  const base = new Map(baseline.policies.map((p) => [idKey(p), p]))
  const now = new Map(legacy.map((p) => [idKey(p), p]))
  return {
    added: legacy.filter((p) => !base.has(idKey(p))),
    stale: baseline.policies.filter((p) => !now.has(idKey(p)) && !(mode === 'replay' && p.prod_only)),
  }
}

function planCacheProbe(conn) {
  assertDockerForWrites(conn, 'the plan-cache probe')
  const T = 'a0000000-0000-4000-8000-00000000a001'
  const G = 'a0000000-0000-4000-8000-00000000a002'
  const claims = (u) => `SELECT set_config('request.jwt.claims', '{"sub":"${u}","role":"authenticated"}', true);`
  const probe = (fn, tag) => `
CREATE TABLE public.zz_plan_${tag} (id int); INSERT INTO public.zz_plan_${tag} VALUES (1), (2), (3);
ALTER TABLE public.zz_plan_${tag} ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.zz_plan_${tag} TO authenticated;
CREATE POLICY zz_plan_${tag}_read ON public.zz_plan_${tag} FOR SELECT TO authenticated USING ((SELECT public.${fn}()));
SET LOCAL ROLE authenticated;
${claims(T)}
-- Create this backend's temp schema BEFORE preparing: creating it later changes the effective
-- search_path, which invalidates cached plans and would turn "reuse" into a silent replan.
CREATE TEMP TABLE zz_${tag}_warm (x int);
PREPARE zz_q_${tag}(int) AS SELECT count(*) AS n FROM public.zz_plan_${tag} WHERE id > $1;
CREATE TEMP TABLE zz_${tag}_t1 AS EXECUTE zz_q_${tag}(0);
${claims(G)}
CREATE TEMP TABLE zz_${tag}_g2 AS EXECUTE zz_q_${tag}(0);
PREPARE zz_q2_${tag}(int) AS SELECT count(*) AS n FROM public.zz_plan_${tag} WHERE id > $1;
CREATE TEMP TABLE zz_${tag}_g1 AS EXECUTE zz_q2_${tag}(0);
${claims(T)}
CREATE TEMP TABLE zz_${tag}_t2 AS EXECUTE zz_q2_${tag}(0);
CREATE TEMP TABLE zz_${tag}_gen AS SELECT generic_plans AS n FROM pg_prepared_statements WHERE name = 'zz_q2_${tag}';
RESET ROLE;`
  return (setup = '') => {
    const out = runScript(conn, `BEGIN;
${setup}
SET LOCAL session_replication_role = replica;
INSERT INTO public.profiles (id, email, roles, status) VALUES
  ('${T}', 'tier@audit.invalid', ARRAY['super_admin','admin'], 'active'),
  ('${G}', 'guard@audit.invalid', ARRAY['guard'], 'active');
SET LOCAL session_replication_role = origin;
DO $g$ BEGIN EXECUTE format('GRANT TEMPORARY ON DATABASE %I TO authenticated', current_database()); END $g$;
SET LOCAL plan_cache_mode = force_generic_plan;
${probe('is_admin_tier', 'tier')}
${probe('is_admin', 'adm')}
${delimited(`SELECT json_build_object(
  'tier', json_build_array((SELECT n FROM zz_tier_t1), (SELECT n FROM zz_tier_g2), (SELECT n FROM zz_tier_g1), (SELECT n FROM zz_tier_t2), (SELECT n FROM zz_tier_gen)),
  'adm',  json_build_array((SELECT n FROM zz_adm_t1),  (SELECT n FROM zz_adm_g2),  (SELECT n FROM zz_adm_g1),  (SELECT n FROM zz_adm_t2),  (SELECT n FROM zz_adm_gen)))::text`)}ROLLBACK;`, { write: true })
    const r = JSON.parse(extractDelimited(out))
    const problems = []
    for (const [fn, [t1, g2, g1, t2, gen]] of Object.entries(r)) {
      if (gen < 2) problems.push(`plan-cache probe (${fn}) never ran a generic plan`)
      if (t1 !== 3 || t2 !== 3) problems.push(`plan-cache probe (${fn}): tier user saw ${t1}/${t2} rows, expected 3/3`)
      if (g1 !== 0 || g2 !== 0) problems.push(`plan-cache leak (${fn}): guard saw ${g1}/${g2} rows, expected 0/0`)
    }
    return problems
  }
}

function main() {
  const argv = process.argv.slice(2)
  const has = (f) => argv.includes(f)
  if (has('--print-sql')) {
    console.log(`-- policies\n${POLICIES_SQL};\n-- functions\n${FUNCTIONS_SQL};\n-- helpers\n${helperFactsSql()};`)
    return 0
  }
  const conn = connectionFromArgv(argv)
  if (conn.kind === 'none') {
    if (has('--skip-without-url')) { console.log('audit-rls-admin-tier: SKIPPED (no DATABASE_URL)'); return 0 }
    console.error('audit-rls-admin-tier: pass --docker[=name], --prod with DATABASE_URL, or --from-json=<file>')
    return 2
  }
  const replay = conn.kind === 'docker'
  const read = (setup = '') => ({
    policies: queryJson(conn, POLICIES_SQL, { setup, key: 'policies' }),
    functions: queryJson(conn, FUNCTIONS_SQL, { setup, key: 'functions' }),
    helpers: queryJson(conn, helperFactsSql(), { setup, key: 'helpers' }),
  })
  const cat = read()
  const problems = [...censusProblems(cat)]
  const warnings = []
  const canary = classifierCanary()
  if (canary) problems.push(canary)

  const legacy = legacyPolicies(cat.policies, cat.functions)
  if (has('--write-baseline')) {
    if (!replay) { console.error('--write-baseline only from a local replay'); return 2 }
    if (problems.length) {
      console.error(`audit-rls-admin-tier: refusing to write the baseline from a blind read, nothing written:\n${problems.map((p) => `  • ${p}`).join('\n')}`)
      return 1
    }
    // Only a missing file means "no old baseline"; any other read/parse error aborts, so prod_only entries are never dropped silently.
    const old = (() => {
      try { return JSON.parse(readFileSync(BASELINE, 'utf8')) } catch (e) { if (e?.code === 'ENOENT') return { policies: [] }; throw e }
    })()
    const prodOnly = old.policies.filter((p) => p.prod_only)
    const policies = [...legacy.map(tagLegacy), ...prodOnly].sort((a, b) => (idKey(a) < idKey(b) ? -1 : 1))
    writeFileSync(BASELINE, JSON.stringify({
      about: 'Legacy admin-gated policies still allowed (identity = schema, table, name, cmd). Batches B1–B5 remove every kind:literal entry; R1 removes the kind:via-function ones (it rewrites the functions). prod_only entries exist only on prod and need a reason. Regenerate: node scripts/audit-rls-admin-tier.mjs --write-baseline --docker=<container>.',
      policies,
    }, null, 2) + '\n')
    const viaOnly = policies.filter((p) => p.kind === 'via-function').length
    console.log(`audit-rls-admin-tier: wrote ${policies.length} baseline entries (${policies.length - viaOnly} literal incl. ${prodOnly.length} prod-only, ${viaOnly} via-function)`)
    return 0
  }

  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'))
  const { added, stale } = ratchet(legacy, baseline, replay ? 'replay' : 'prod')
  if (!replay) { const blind = blindProdRead(stale, baseline); if (blind) problems.push(blind) }
  for (const p of added) problems.push(`NEW legacy policy ${p.schema}.${p.table} | ${p.name} (${p.cmd}): ${p.reasons.join('; ')}`)
  for (const p of stale) (replay ? problems : warnings).push(`baseline entry ${p.schema}.${p.table} | ${p.name} (${p.cmd}) is no longer legacy: remove it from ${BASELINE}`)
  for (const p of unwrappedPolicies(cat.policies)) problems.push(`${p.schema}.${p.table} | ${p.name} (${p.cmd}) calls ${p.helpers.join(', ')}() outside (SELECT …)`)
  for (const p of contractProblems(cat.helpers)) problems.push(`helper contract: ${p}`)

  if (replay) {
    const probe = planCacheProbe(conn)
    problems.push(...probe())
    const victim = cat.policies.find((p) => p.cmd === 'SELECT' && p.schema === 'public')
    if (!has('--no-self-test') && !victim) problems.push('SELF-TEST FAILED: no public SELECT policy to use as the victim table')
    if (!has('--no-self-test') && victim) {
      const tbl = `public."${victim.table}"`
      const GATE_FN = `CREATE FUNCTION public.zz_selftest_gate() RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $f$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND roles @> ARRAY['admin']::text[]) $f$;\n`
      const WRAP_FN = `CREATE FUNCTION public.zz_selftest_wrap() RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $f$ SELECT public.zz_selftest_gate() $f$;\n`
      const selfTests = [
        ['planted legacy policy', `CREATE POLICY zz_selftest_legacy ON ${tbl} FOR SELECT USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']);`,
          (c) => ratchet(legacyPolicies(c.policies, c.functions), JSON.parse(readFileSync(BASELINE, 'utf8')), 'replay').added.some((p) => p.name === 'zz_selftest_legacy')],
        // The via-function path: no policy on the replay calls a legacy function, so plant one (and a 2-hop wrapper).
        ['planted policy calling a legacy function (via-function, 1 hop)', GATE_FN + `CREATE POLICY zz_selftest_via1 ON ${tbl} FOR SELECT USING ((SELECT public.zz_selftest_gate()));`,
          (c) => ratchet(legacyPolicies(c.policies, c.functions), JSON.parse(readFileSync(BASELINE, 'utf8')), 'replay').added
            .some((p) => p.name === 'zz_selftest_via1' && p.reasons.some((r) => /calls zz_selftest_gate\(\)/.test(r)))],
        ['planted policy calling a wrapper of a legacy function (via-function, 2 hops)', GATE_FN + WRAP_FN + `CREATE POLICY zz_selftest_via2 ON ${tbl} FOR SELECT USING ((SELECT public.zz_selftest_wrap()));`,
          (c) => ratchet(legacyPolicies(c.policies, c.functions), JSON.parse(readFileSync(BASELINE, 'utf8')), 'replay').added
            .some((p) => p.name === 'zz_selftest_via2' && p.reasons.some((r) => /calls zz_selftest_wrap\(\)/.test(r)))],
        ['planted unwrapped helper call', `CREATE POLICY zz_selftest_bare ON ${tbl} FOR SELECT USING (public.is_admin_tier());`,
          (c) => unwrappedPolicies(c.policies).some((p) => p.name === 'zz_selftest_bare')],
        ['tier-aware USING with an admin-only WITH CHECK', `CREATE POLICY zz_selftest_split ON ${tbl} FOR UPDATE
  USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin','super_admin','department_manager'])
  WITH CHECK ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']);`,
          (c) => legacyPolicies(c.policies, c.functions).some((p) => p.name === 'zz_selftest_split')],
        ['IMMUTABLE is_admin_tier() (contract)', 'ALTER FUNCTION public.is_admin_tier() IMMUTABLE;',
          (c) => contractProblems(c.helpers).some((p) => /is_admin_tier\(\) volatility/.test(p))],
        ['anon grant on is_admin_tier()', 'GRANT EXECUTE ON FUNCTION public.is_admin_tier() TO anon;',
          (c) => contractProblems(c.helpers).some((p) => /is_admin_tier\(\) executable by anon/.test(p))],
        ['always-true has_admin_tier_role() body (metadata and ACL untouched)',
          `CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $b$ SELECT true $b$;`,
          (c) => contractProblems(c.helpers).some((p) => /has_admin_tier_role\(text\[\]\) body differs/.test(p))],
      ]
      for (const [label, setup, caught] of selfTests) if (!caught(read(setup))) problems.push(`SELF-TEST FAILED: ${label} was not flagged`)
      if (!probe('ALTER FUNCTION public.is_admin_tier() IMMUTABLE;').some((p) => /plan-cache leak \(tier\)/.test(p))) {
        problems.push('SELF-TEST FAILED: IMMUTABLE is_admin_tier() did not leak through the plan-cache probe (the probe has no teeth)')
      }
    }
  }

  for (const w of warnings) console.warn(`audit-rls-admin-tier: warning: ${w}`)
  if (problems.length) {
    console.error(`audit-rls-admin-tier: FAIL\n\n${problems.map((p) => `  • ${p}`).join('\n')}\n`)
    return 1
  }
  console.log(`audit-rls-admin-tier: OK (${cat.policies.length} policies, ${legacy.length} legacy = baseline, ${stale.length} stale, helper contract holds${replay ? ', plan-cache probe clean, self-tests bite' : ''})`)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main())
