// scripts/__tests__/rls-active-gate-matchers.test.ts
//
// Both directions on every rule of the active-account ratchet (scripts/check-rls-active-gate.mjs): what it must SEE (a role gate with no
// active check) and what it must still PASS (a wrapped gate, a helper-only gate). Plus the baseline's one-way ratchet and the CLI end to end.
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  readsRolesAsGate, hasStatusActive, calledNames, newFunctionIndex, indexMigration, closeSets, classifyText, policyHits, functionHits,
  ratchet, policyKey, functionKey, parseActiveGateOptOuts, extractDroppedFunctions,
} from '../lib/rls-active-gate-matchers.mjs'

// The helper bodies as the repo defines them today: is_admin_tier requires status = 'active'; is_admin is an alias; has_admin_tier_role is pure.
const HELPERS = `
CREATE OR REPLACE FUNCTION public.has_admin_tier_role(p_roles text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT coalesce(p_roles && ARRAY['admin','super_admin','department_manager']::text[], false)
$f$;
CREATE OR REPLACE FUNCTION public.is_admin_tier() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  SELECT coalesce((SELECT public.has_admin_tier_role(p.roles) FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.status = 'active'), false)
$f$;
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean LANGUAGE sql STABLE AS $f$ SELECT public.is_admin_tier() $f$;
CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql STABLE AS $f$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = (SELECT auth.uid()) AND status = 'active')
$f$;
`
const indexOf = (...sqls: string[]) => {
  const idx = newFunctionIndex()
  sqls.forEach((sql, i) => indexMigration(idx, `m${i}.sql`, sql))
  return idx
}
const setsOf = (...sqls: string[]) => closeSets(indexOf(HELPERS, ...sqls))

describe('readsRolesAsGate', () => {
  it.each([
    [`(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])`],
    [`roles && ARRAY['supervisor','sa']`],
    [`'sa' = ANY (p.roles)`],
    [`EXISTS (SELECT 1 FROM profiles WHERE roles @> ARRAY['guard'])`],
  ])('sees %s', (text) => expect(readsRolesAsGate(text)).toBe(true))
  it.each([
    [`SELECT roles FROM profiles WHERE id = auth.uid()`], // returns the column, tests nothing
    [`p_roles && ARRAY['admin']`], // a parameter, not the profiles column
    [`submitted_by = ( SELECT auth.uid() AS uid)`],
    [`note = 'roles @> admin'`], // inside a string
  ])('ignores %s', (text) => expect(readsRolesAsGate(text)).toBe(false))
})

describe('hasStatusActive', () => {
  it.each([
    [`p.status = 'active'`], [`(profiles.status = 'active'::text)`], [`v_status IS DISTINCT FROM 'active'`], [`p.status = 'active'`], [`status <> 'active'`], [`status IN ('active')`],
  ])('accepts %s', (t) => expect(hasStatusActive(t)).toBe(true))
  it.each([[`p.status = 'pending'`], [`status IN ('active','pending')`],
    [`review_status = 'active'`], [`v_new_status IS DISTINCT FROM 'active'`], [`e.review_status IN ('active')`], [`roles @> ARRAY['admin']`], [`'active' = 'active'`]])('rejects %s', (t) => expect(hasStatusActive(t)).toBe(false))
})

describe('hasStatusActive: documented blind spot', () => {
  // KNOWN LIMITATION (matchers header, docs/rls/README.md): any `status = 'active'` counts, whichever table / branch / row it is about.
  // This pins it so a future tightening is a deliberate change, not a surprise.
  it('a status = active on ANOTHER table still satisfies the active check for a raw roles read', () => {
    const sets = setsOf()
    const text = `(roles @> ARRAY['admin'] AND EXISTS (SELECT 1 FROM employees e WHERE e.status = 'active'))`
    expect(classifyText(text, sets)).toEqual({ isGate: true, hasActive: true })
  })
})

describe('classifyText on policy expressions (deparsed snapshot text)', () => {
  const sets = setsOf()
  const wrappedLiteral = `(( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text]))`
  const bareLiteral = `(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])`
  it('a wrapped literal role gate passes', () => expect(classifyText(wrappedLiteral, sets)).toEqual({ isGate: true, hasActive: true }))
  it('a bare literal role gate fails', () => expect(classifyText(bareLiteral, sets)).toEqual({ isGate: true, hasActive: false }))
  it('a helper-only gate passes (is_admin_tier requires active)', () => expect(classifyText(`( SELECT is_admin_tier() AS is_admin_tier)`, sets)).toEqual({ isGate: true, hasActive: true }))
  it('every active-aware helper passes on its own', () => {
    const s = setsOf(`CREATE FUNCTION public.is_admin_or_supervisor() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() OR coalesce((SELECT p.roles && ARRAY['supervisor'] FROM public.profiles p WHERE p.id = auth.uid() AND p.status = 'active'), false) $f$;`)
    for (const h of ['is_admin_tier', 'is_admin', 'is_admin_or_supervisor']) expect(classifyText(`( SELECT ${h}() AS ${h})`, s)).toEqual({ isGate: true, hasActive: true })
  })
  it('has_admin_tier_role(roles) without an active check fails (it is pure)', () => {
    expect(classifyText(`has_admin_tier_role(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))))`, sets)).toEqual({ isGate: true, hasActive: false })
    expect(classifyText(`has_admin_tier_role(roles)`, sets)).toEqual({ isGate: true, hasActive: false })
  })
  it('has_admin_tier_role(roles) beside is_active_user() passes', () => {
    expect(classifyText(`(( SELECT is_active_user() AS is_active_user) AND has_admin_tier_role(roles))`, sets)).toEqual({ isGate: true, hasActive: true })
  })
  it('an active-aware helper does NOT cover a raw roles read elsewhere in the same text (R1-B3)', () => {
    const rawBranch = `(( SELECT is_admin_tier() AS is_admin_tier) OR (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['guard'::text]))`
    expect(classifyText(rawBranch, sets)).toEqual({ isGate: true, hasActive: false })
    // ... nor a non-active gate (the pure has_admin_tier_role) beside it
    expect(classifyText(`(( SELECT is_admin_tier() AS is_admin_tier) OR has_admin_tier_role(roles))`, sets)).toEqual({ isGate: true, hasActive: false })
  })
  it('the same text with a direct active check on the raw branch passes (the wrapped form)', () => {
    const wrapped = `(( SELECT is_admin_tier() AS is_admin_tier) OR (( SELECT is_active_user() AS is_active_user) AND (( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['guard'::text])))`
    expect(classifyText(wrapped, sets)).toEqual({ isGate: true, hasActive: true })
    expect(classifyText(`(( SELECT is_admin_tier() AS is_admin_tier) OR ((roles @> ARRAY['guard']) AND status = 'active'))`, sets)).toEqual({ isGate: true, hasActive: true })
  })
  it('two active-aware helpers together still pass', () => {
    const s = setsOf(`CREATE FUNCTION public.is_admin_or_supervisor() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() OR coalesce((SELECT p.roles && ARRAY['supervisor'] FROM public.profiles p WHERE p.id = auth.uid() AND p.status = 'active'), false) $f$;`)
    expect(classifyText(`(is_admin_tier() OR is_admin_or_supervisor())`, s)).toEqual({ isGate: true, hasActive: true })
  })
  it('a policy with no role gate at all is not a gate', () => expect(classifyText(`(owner_id = ( SELECT auth.uid() AS uid))`, sets).isGate).toBe(false))
  it('a policy calling a function that gates on roles WITHOUT an active check fails', () => {
    const s = setsOf(`CREATE FUNCTION public.legacy_gate() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND roles @> ARRAY['supervisor']) $f$;`)
    expect(classifyText(`( SELECT legacy_gate() AS legacy_gate)`, s)).toEqual({ isGate: true, hasActive: false })
  })
  it('a policy calling a function that gates on roles WITH an active check passes', () => {
    const s = setsOf(`CREATE FUNCTION public.good_gate() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND status = 'active' AND roles @> ARRAY['supervisor']) $f$;`)
    expect(classifyText(`( SELECT good_gate() AS good_gate)`, s)).toEqual({ isGate: true, hasActive: true })
  })
})

describe('policyHits: USING and WITH CHECK are judged separately', () => {
  const sets = setsOf()
  const bare = `(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])`
  const wrapped = `(( SELECT is_active_user() AS is_active_user) AND ${bare})`
  const pol = (using: string | null, check: string | null) => ({ schema: 'public', table: 't', name: 'p', cmd: 'ALL', using, check })
  it('wrapped USING, bare CHECK -> one hit on the check', () => expect(policyHits([pol(wrapped, bare)], sets).map((h: any) => h.part)).toEqual(['check']))
  it('bare USING, wrapped CHECK -> one hit on using', () => expect(policyHits([pol(bare, wrapped)], sets).map((h: any) => h.part)).toEqual(['using']))
  it('both wrapped -> none; null parts are skipped', () => {
    expect(policyHits([pol(wrapped, wrapped), pol(wrapped, null)], sets)).toEqual([])
  })
})

describe('functionHits on migration text', () => {
  const hitNames = (...sqls: string[]) => {
    const idx = indexOf(HELPERS, ...sqls)
    return functionHits(idx, closeSets(idx)).map((h: any) => `${h.name}/${h.arity}`)
  }
  it('a function reading profiles.roles for the caller with no status fails', () => {
    expect(hitNames(`CREATE FUNCTION public.f1(p int) RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) $f$;`)).toEqual(['f1/1'])
  })
  it('the same function with status = active, is_active_user() or is_admin_tier() passes', () => {
    expect(hitNames(
      `CREATE FUNCTION public.f2() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND status = 'active' AND roles @> ARRAY['admin']) $f$;`,
      `CREATE FUNCTION public.f3() RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN IF NOT public.is_active_user() THEN RETURN false; END IF; RETURN (SELECT roles @> ARRAY['sa'] FROM profiles WHERE id = auth.uid()); END $f$;`,
      `CREATE FUNCTION public.f4() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() $f$;`,
    )).toEqual([])
  })
  it('a function calling has_admin_tier_role(roles) with no active check fails; the pure helper itself is not a hit', () => {
    expect(hitNames(`CREATE FUNCTION public.f5(p_actor uuid) RETURNS boolean LANGUAGE plpgsql AS $f$ DECLARE v text[]; BEGIN SELECT roles INTO v FROM profiles WHERE id = p_actor; RETURN public.has_admin_tier_role(v); END $f$;`)).toEqual(['f5/1'])
  })
  it('a wrapper of an unchecked gate function is itself a hit (transitive)', () => {
    expect(hitNames(
      `CREATE FUNCTION public.g1() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles && ARRAY['sa']) $f$;`,
      `CREATE FUNCTION public.g2() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.g1() $f$;`,
    ).sort()).toEqual(['g1/0', 'g2/0'])
  })
  it('the LATEST definition wins: a later CREATE OR REPLACE that adds the check clears the hit; a DROP removes it', () => {
    const bad = `CREATE FUNCTION public.h1() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) $f$;`
    const fixed = `CREATE OR REPLACE FUNCTION public.h1() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND status = 'active' AND roles @> ARRAY['admin']) $f$;`
    expect(hitNames(bad)).toEqual(['h1/0'])
    expect(hitNames(bad, fixed)).toEqual([])
    expect(hitNames(bad, `DROP FUNCTION IF EXISTS public.h1();`)).toEqual([])
  })
  it('a function body mixing an active helper with a raw roles read is a hit; the wrapped form passes (R1-B3, closeSets)', () => {
    expect(hitNames(
      `CREATE FUNCTION public.m1() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() OR EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['guard']) $f$;`,
    )).toEqual(['m1/0'])
    expect(hitNames(
      `CREATE FUNCTION public.m2() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() OR EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND status = 'active' AND roles @> ARRAY['guard']) $f$;`,
    )).toEqual([])
  })
  it('a wrapper of a mixed (hit) function is not active either; a helper of only active helpers is', () => {
    const idx = indexOf(HELPERS,
      `CREATE FUNCTION public.m3() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() OR EXISTS (SELECT 1 FROM profiles WHERE roles @> ARRAY['guard']) $f$;`,
      `CREATE FUNCTION public.m4() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.m3() $f$;`,
      `CREATE FUNCTION public.m5() RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() AND public.is_admin() $f$;`)
    const sets = closeSets(idx)
    expect([...sets.active].filter((n) => /^m\d$/.test(n)).sort()).toEqual(['m5'])
    expect(functionHits(idx, sets).map((h: any) => h.name).sort()).toEqual(['m3', 'm4'])
  })
  it('DROP then CREATE in ONE file keeps the function; CREATE then DROP removes it (R1-B4)', () => {
    const bad = `CREATE FUNCTION public.d1() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) $f$;`
    expect(hitNames(`DROP FUNCTION IF EXISTS public.d1();\n${bad}`)).toEqual(['d1/0'])
    expect(hitNames(`${bad}\nDROP FUNCTION IF EXISTS public.d1();`)).toEqual([])
  })
  it('an opt-out with a reason clears a function; one without a reason is a problem', () => {
    const fn = `CREATE FUNCTION public.o1() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND roles @> ARRAY['admin']) $f$;`
    expect(hitNames(`-- active-gate-ok: o1 — explicit-actor display helper, never a caller gate\n${fn}`)).toEqual([])
    expect(parseActiveGateOptOuts(`-- active-gate-ok: o1`).problems).toHaveLength(1)
  })
  it('#2176: the reclassify_employee/9 re-creation is cleared by its opt-out and flagged again without it', () => {
    const sql = readFileSync('supabase/migrations/20270110100100_reclassify_employee_active_gate_opt_out.sql', 'utf8')
    expect(parseActiveGateOptOuts(sql).problems).toEqual([])
    expect(hitNames(sql)).toEqual([])
    expect(hitNames(sql.replace(/^--\s*active-gate-ok:.*$/m, ''))).toEqual(['reclassify_employee/9'])
  })
  it('overloads are told apart by arity', () => {
    expect(hitNames(
      `CREATE FUNCTION public.k1(a int) RETURNS boolean LANGUAGE sql AS $f$ SELECT public.is_admin_tier() $f$;`,
      `CREATE FUNCTION public.k1(a int, b int) RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM profiles WHERE roles @> ARRAY['sa']) $f$;`,
    )).toEqual(['k1/2'])
  })
})

describe('calledNames / extractDroppedFunctions', () => {
  it('strips the schema, lower-cases and ignores names inside strings', () => {
    expect([...calledNames(`(SELECT PUBLIC.Is_Admin_Tier()) AND x = 'not_a_call(1)'`)]).toContain('is_admin_tier')
    expect([...calledNames(`x = 'not_a_call(1)'`)]).not.toContain('not_a_call')
  })
  it('reads DROP FUNCTION with arities', () => {
    expect(extractDroppedFunctions(`DROP FUNCTION IF EXISTS public.a(uuid, int), public.b();`)).toEqual([
      { schema: 'public', name: 'a', arity: 2 }, { schema: 'public', name: 'b', arity: 0 },
    ])
  })
})

describe('ratchet: the baseline may only shrink', () => {
  const fnHit = (name: string) => ({ schema: 'public', name, arity: 0 })
  it('a hit missing from the baseline is added (fail)', () => {
    expect(ratchet([fnHit('a'), fnHit('b')], [fnHit('a')], functionKey)).toEqual({ added: [fnHit('b')], stale: [] })
  })
  it('a baseline entry that is no longer a hit is stale (fail: delete it in the same PR)', () => {
    expect(ratchet([fnHit('a')], [fnHit('a'), fnHit('gone')], functionKey)).toEqual({ added: [], stale: [fnHit('gone')] })
  })
  it('equal sets are clean; policy identity includes the part', () => {
    expect(ratchet([fnHit('a')], [fnHit('a')], functionKey)).toEqual({ added: [], stale: [] })
    const p = { schema: 'public', table: 't', name: 'n', cmd: 'ALL', part: 'using' }
    expect(ratchet([p], [{ ...p, part: 'check' }], policyKey).added).toEqual([p])
  })
})

describe('check-rls-active-gate.mjs end to end', () => {
  const run = (...args: string[]) => {
    try {
      return { code: 0, out: execFileSync('node', ['scripts/check-rls-active-gate.mjs', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
    } catch (e: any) { return { code: e.status as number, out: String(e.stdout) + String(e.stderr) } }
  }
  const tmpDirs: string[] = []
  afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }) })
  const scratch = () => { const d = mkdtempSync(path.join(tmpdir(), 'active-gate-lint-')); tmpDirs.push(d); return d }
  const copyMigrations = () => {
    const dir = scratch()
    for (const f of readdirSync('supabase/migrations')) copyFileSync(path.join('supabase/migrations', f), path.join(dir, f))
    return dir
  }
  const baseline = () => JSON.parse(readFileSync('docs/rls/active-gate-baseline.json', 'utf8'))

  it('the repo itself is clean', () => {
    const r = run()
    expect(r.out).toMatch(/check-rls-active-gate: OK/)
    expect(r.code).toBe(0)
  })
  it('a planted bare policy in the snapshot fails (using AND check)', () => {
    const snap = JSON.parse(readFileSync('docs/rls/policies.snapshot.json', 'utf8'))
    snap.policies.push({ schema: 'public', table: 'planted', name: 'planted: admin read', cmd: 'ALL', permissive: 'PERMISSIVE', roles: ['authenticated'],
      using: `(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])`,
      check: `(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) @> ARRAY['admin'::text])` })
    const file = path.join(scratch(), 'snap.json')
    writeFileSync(file, JSON.stringify(snap))
    const r = run('--snapshot', file)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/policy "planted: admin read" on public\.planted \(ALL\) USING is a role gate with no active-account check/)
    expect(r.out).toMatch(/policy "planted: admin read" on public\.planted \(ALL\) WITH CHECK|CHECK is a role gate/)
  })
  it('a planted unwrapped-literal function in a new migration fails; the same function with the active check passes', () => {
    const dir = copyMigrations()
    writeFileSync(path.join(dir, '20991231000000_planted.sql'),
      `CREATE FUNCTION public.planted_gate() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND roles @> ARRAY['supervisor']) $f$;`)
    const bad = run('--dir', dir)
    expect(bad.code).toBe(1)
    expect(bad.out).toMatch(/function public\.planted_gate\/0 gates on roles with no active-account check/)
    writeFileSync(path.join(dir, '20991231000000_planted.sql'),
      `CREATE FUNCTION public.planted_gate() RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND status = 'active' AND roles @> ARRAY['supervisor']) $f$;`)
    expect(run('--dir', dir).code).toBe(0)
  })
  it('a later migration that re-creates a baselined function fails: the entry is pinned to its reviewed definition (R4-B1)', () => {
    const dir = copyMigrations()
    // sa_save_dmc/15 is baselined; a replacement that drops its status check is still the same schema.name/arity hit.
    writeFileSync(path.join(dir, '20991231000001_replace_baselined.sql'),
      `CREATE OR REPLACE FUNCTION public.sa_save_dmc(${Array.from({ length: 15 }, (_, i) => 'p' + i + ' text').join(', ')}) RETURNS boolean LANGUAGE sql AS $f$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND roles @> ARRAY['supervisor']) $f$;`)
    const r = run('--dir', dir)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/function public\.sa_save_dmc\/15 gates on roles with no active-account check/)
    expect(r.out).toMatch(/baseline function public\.sa_save_dmc\/15 is no longer a hit in 20261231100100_sa_dmc_print\.sql/)
  })
  it('a baseline entry that is no longer a hit fails (the baseline must shrink)', () => {
    const b = baseline()
    b.functions.push({ schema: 'public', name: 'zz_fixed_long_ago', arity: 0 })
    const file = path.join(scratch(), 'baseline.json')
    writeFileSync(file, JSON.stringify(b))
    const r = run('--baseline', file)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/baseline function public\.zz_fixed_long_ago\/0 is no longer a hit/)
  })
  it('a hit missing from the baseline fails', () => {
    const b = baseline()
    const dropped = b.functions.shift()
    const file = path.join(scratch(), 'baseline.json')
    writeFileSync(file, JSON.stringify(b))
    const r = run('--baseline', file)
    expect(r.code).toBe(1)
    expect(r.out).toContain(`function public.${dropped.name}/${dropped.arity} gates on roles`)
  })
  it('--write-baseline refuses to grow an existing baseline', () => {
    const b = baseline()
    b.functions.shift()
    const file = path.join(scratch(), 'baseline.json')
    writeFileSync(file, JSON.stringify(b))
    const r = run('--write-baseline', '--baseline', file)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/may only shrink; refusing to add 1 entry/)
  })
  it('--write-baseline without an existing file needs --init', () => {
    const r = run('--write-baseline', '--baseline', path.join(scratch(), 'missing.json'))
    expect(r.code).toBe(2)
  })
  it('a blind read (empty migrations folder) fails instead of reporting no hits', () => {
    const r = run('--dir', scratch())
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/looks blind/)
  })
})

// #2702: the two function-body refusal forms (a) and (c); an inline status-variable refusal is deliberately not read. ALLOW = the real spelling passes; DENY = the near miss that must stay a hit (a loosening that lets a
// real gap through would make an inactive account pass a role gate).
describe('functionHits: refusal forms for function bodies (#2702)', () => {
  const hitNames = (...sqls: string[]) => {
    const idx = indexOf(HELPERS, ...sqls)
    return functionHits(idx, closeSets(idx)).map((h: any) => `${h.name}/${h.arity}`)
  }
  const fn = (name: string, args: string, body: string) => `CREATE OR REPLACE FUNCTION public.${name}(${args}) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $f$ ${body} $f$;`
  // The raw roles read that makes each sample function a role gate (the gate the refusal has to cover).
  const RAW = `IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.roles && ARRAY['super_admin']::text[]) THEN RAISE EXCEPTION 'no'; END IF;`

  describe('(a) a first-statement PERFORM of a raising active helper', () => {
    const raisingHelper = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF auth.uid() IS NULL OR NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; RETURN NULL; END`)
    const caller = (first: string) => fn('ack', 'p_id int', `BEGIN ${first} ${RAW} RETURN NULL; END`)
    it('ALLOW: PERFORM actor_chk(true) first, helper raises for an inactive account', () => {
      expect(hitNames(raisingHelper, caller('PERFORM public.actor_chk(true);'))).toEqual([])
    })
    it('DENY: a helper whose body has no active check (inactive accounts reach the raw roles read)', () => {
      const noActive = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF auth.uid() IS NULL THEN RAISE EXCEPTION 'anon'; END IF; RETURN NULL; END`)
      expect(hitNames(noActive, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
    it('DENY: a helper that RETURNs false for inactive instead of raising (PERFORM discards the result)', () => {
      const returning = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF NOT (SELECT public.is_active_user()) THEN RETURN NULL; END IF; RETURN NULL; END`)
      expect(hitNames(returning, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
    it('DENY: the refusal only fires under an AND (inactive callers skip it)', () => {
      const conditional = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF p_admin_only AND NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; RETURN NULL; END`)
      expect(hitNames(conditional, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
    it('DENY: the active check is not the helper\'s first IF (it may be nested behind another branch)', () => {
      const later = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF p_admin_only THEN NULL; END IF; IF NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; RETURN NULL; END`)
      expect(hitNames(later, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
    it('DENY: the PERFORM is not the first statement, or the result is used rather than performed', () => {
      expect(hitNames(raisingHelper, caller(`IF p_id = 0 THEN RETURN NULL; END IF; PERFORM public.actor_chk(true);`))).toEqual(['ack/1'])
      expect(hitNames(raisingHelper, caller('IF public.actor_chk(true) IS NULL THEN NULL; END IF;'))).toEqual(['ack/1'])
    })
    it('DENY: the PERFORM carries a FROM / WHERE, so the helper may run zero times', () => {
      expect(hitNames(raisingHelper, caller('PERFORM public.actor_chk(true) FROM unnest(ARRAY[]::int[]) x;'))).toEqual(['ack/1'])
      expect(hitNames(raisingHelper, caller('PERFORM public.actor_chk(true) WHERE p_id > 0;'))).toEqual(['ack/1'])
    })
    it('DENY: the helper\'s refusal sits in a loop (an empty loop returns normally) or after a CASE statement', () => {
      const loop = fn('actor_chk', 'p_admin_only boolean', `DECLARE r record; BEGIN FOR r IN SELECT 1 WHERE p_admin_only LOOP IF NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; END LOOP; RETURN NULL; END`)
      expect(hitNames(loop, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
      const cased = fn('actor_chk', 'p_admin_only boolean', `BEGIN CASE WHEN p_admin_only THEN NULL; ELSE NULL; END CASE; IF NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; RETURN NULL; END`)
      expect(hitNames(cased, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
    it('DENY: the helper\'s first IF sits INSIDE a CASE statement branch (it runs only when that branch is taken)', () => {
      const inCase = fn('actor_chk', 'p_admin_only boolean', `BEGIN CASE WHEN p_admin_only THEN IF NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; ELSE NULL; END CASE; RETURN NULL; END`)
      expect(hitNames(inCase, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
    it('DENY: a negated or compared helper call is not NOT <active>: NOT NOT is_active_user() raises for ACTIVE accounts', () => {
      for (const cond of ['NOT NOT (SELECT public.is_active_user())', 'NOT (SELECT public.is_active_user()) = p_admin_only']) {
        const wrong = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF ${cond} THEN RAISE EXCEPTION 'inactive'; END IF; RETURN NULL; END`)
        expect(hitNames(wrong, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
      }
    })
    it('DENY: the raise is swallowed by an EXCEPTION WHEN handler in the helper', () => {
      const swallowed = fn('actor_chk', 'p_admin_only boolean', `BEGIN IF NOT (SELECT public.is_active_user()) THEN RAISE EXCEPTION 'inactive'; END IF; RETURN NULL; EXCEPTION WHEN OTHERS THEN RETURN NULL; END`)
      expect(hitNames(swallowed, caller('PERFORM public.actor_chk(true);'))).toEqual(['ack/1'])
    })
  })

  describe('(c) a roles read that only picks an audit label', () => {
    const audit = (extra = '', label = `CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin' ELSE 'admin' END`) =>
      fn('save_cfg', 'p_x int', `DECLARE v_uid uuid := (SELECT auth.uid()); BEGIN IF NOT (SELECT public.is_admin_tier()) THEN RAISE EXCEPTION 'no'; END IF; ${extra}
        INSERT INTO public.audit_log (actor_id, actor_role, action) VALUES (v_uid, ${label}, 'cfg.update'); RETURN NULL; END`)
    it('ALLOW: the label CASE beside an active-aware helper gate (INSERT … VALUES)', () => expect(hitNames(audit())).toEqual([]))
    it('ALLOW: the label CASE in an INSERT … SELECT list', () => {
      const sel = fn('save_cfg', 'p_x int', `DECLARE v_uid uuid := (SELECT auth.uid()); BEGIN IF NOT (SELECT public.is_admin_tier()) THEN RAISE EXCEPTION 'no'; END IF;
        INSERT INTO public.audit_log (actor_id, actor_role, action) SELECT v_uid, CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin' ELSE 'admin' END, 'cfg.update'; RETURN NULL; END`)
      expect(hitNames(sel)).toEqual([])
    })
    it('DENY: a real roles decision beside the label with no active check still fails', () => {
      const real = fn('save_cfg', 'p_x int', `DECLARE v_uid uuid := (SELECT auth.uid()); BEGIN IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND p.roles && ARRAY['admin']::text[]) THEN RAISE EXCEPTION 'no'; END IF;
        INSERT INTO public.audit_log (actor_id, actor_role, action) VALUES (v_uid, CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin' ELSE 'admin' END, 'cfg.update'); RETURN NULL; END`)
      expect(hitNames(real)).toEqual(['save_cfg/1'])
    })
    it('DENY: the same CASE outside an audit_log insert is a role decision', () => {
      const other = fn('save_cfg', 'p_x int', `DECLARE v_uid uuid := (SELECT auth.uid()); BEGIN
        INSERT INTO public.notes (author, kind) VALUES (v_uid, CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin' ELSE 'admin' END); RETURN NULL; END`)
      expect(hitNames(other)).toEqual(['save_cfg/1'])
    })
    it('DENY: the CASE steers a value that is not a literal label, or filters rows (WHERE) of the audit insert', () => {
      const nonLiteral = audit('', `CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN p_x::text ELSE 'admin' END`)
      expect(hitNames(nonLiteral.replace('public.is_admin_tier()', 'public.has_admin_tier_role(ARRAY[]::text[])'))).toEqual(['save_cfg/1'])
      const filter = fn('save_cfg', 'p_x int', `DECLARE v_uid uuid := (SELECT auth.uid()); BEGIN
        INSERT INTO public.audit_log (actor_id, actor_role, action) SELECT v_uid, 'x', 'cfg.update' WHERE CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin' ELSE 'admin' END = 'super_admin'; RETURN NULL; END`)
      expect(hitNames(filter)).toEqual(['save_cfg/1'])
    })
    it('DENY: the CASE is a parenthesised WHERE condition of an INSERT … SELECT (it decides whether the audit row is written)', () => {
      const where = fn('save_cfg', 'p_x int', `DECLARE v_uid uuid := (SELECT auth.uid()); BEGIN
        INSERT INTO public.audit_log (actor_id, actor_role, action) SELECT v_uid, 'x', 'cfg.update' WHERE (CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_uid AND 'super_admin' = ANY (p.roles)) THEN 'super_admin' ELSE 'admin' END) = 'super_admin'; RETURN NULL; END`)
      expect(hitNames(where)).toEqual(['save_cfg/1'])
      const having = where.replace('WHERE (CASE', 'FROM public.profiles pp GROUP BY pp.id HAVING (CASE')
      expect(hitNames(having)).toEqual(['save_cfg/1'])
    })
    it('DENY: a non-active gate (has_admin_tier_role) beside the label still fails', () => {
      const pure = audit().replace('public.is_admin_tier()', 'public.has_admin_tier_role(ARRAY[]::text[])')
      expect(hitNames(pure)).toEqual(['save_cfg/1'])
    })
  })
})
