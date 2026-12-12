// scripts/__tests__/admin-tier-matchers.test.ts
//
// Both directions on every rule, as in guard-matcher-audit.test.ts: what the ratchet must SEE, then
// what it must still PASS. Deleting either half is how a later "simplification" reopens the hole.
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  adminLiteralIsLegacy, calledFunctionNames, legacyFunctionNames, classifyPredicate,
  unwrappedHelperCalls, extractPolicyStatements, extractFunctionDefinitions, parseOptOuts,
  stripSqlComments,
} from '../lib/admin-tier-matchers.mjs'

describe('adminLiteralIsLegacy', () => {
  it.each([
    [`roles @> ARRAY['admin'::text]`],
    [`roles && ARRAY['admin','sa','supervisor']`],
    [`'admin' = ANY (roles)`],
    [`EXISTS (SELECT 1 FROM profiles p WHERE p.roles @> ARRAY['admin'])`],
    [`format('CREATE POLICY x ON t USING (roles @> ARRAY[''admin''])')`], // doubled quotes inside EXECUTE
    [`roles @> ARRAY['admin','supervisor']`], // multi-element @> is still legacy
    [`roles @> ARRAY['admin','super_admin','department_manager']`], // @> needs ALL three: not tier membership
    [`roles @> '{admin}'::text[]`], // array literal string form
    [`recorded_by_role = 'admin'`], // scalar
    [`(roles && ARRAY['admin','super_admin','department_manager']) OR roles @> ARRAY['admin']`], // one tier atom must not exempt another
    // Every 'admin' = ANY form is legacy (owner 2026-10-09), even the full triplet the 3 prod policies use:
    [`('admin' = ANY (roles)) OR ('super_admin' = ANY (roles)) OR ('department_manager' = ANY (roles))`],
    // …and in pg_policies' own deparse (kpi_daily_snapshots_admin_read, prod 2026-10-08):
    [`(EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ( SELECT auth.uid() AS uid)) AND (('admin'::text = ANY (profiles.roles)) OR ('super_admin'::text = ANY (profiles.roles)) OR ('department_manager'::text = ANY (profiles.roles))))))`],
    [`format('… (''admin'' = ANY (p.roles)) OR (''super_admin'' = ANY (p.roles)) OR (''department_manager'' = ANY (p.roles)) …')`],
    // Codex review #1 (C2): elements are parsed EXACTLY and case-sensitively, not word-matched.
    [`roles && ARRAY['admin','SUPER_ADMIN','DEPARTMENT_MANAGER']`], // wrong case: not the stored role names
    [`roles && ARRAY['admin','super_admin,department_manager']`], // ONE element holding a comma, not two roles
    [`roles && ARRAY['admin','super_admin',lower(x)]`], // an expression element: membership cannot be established
    [`roles && ARRAY['admin','super_admin','department_manager', some_col]`], // a column element too
    [`roles && ARRAY['admin','super_admin','department_manager_x']`], // near-miss spelling
    [`roles && '{admin,"super_admin,department_manager"}'::text[]`], // quoted comma in a '{…}' literal is one element
    [`roles && '{admin,SUPER_ADMIN,department_manager}'::text[]`],
    [`format('… roles && ARRAY[''admin'',''super_admin,department_manager''] …')`], // doubled quotes in an EXECUTE string
  ])('flags %s', (t) => expect(adminLiteralIsLegacy(t)).toBe(true))

  it.each([
    [`roles && ARRAY['admin','super_admin','department_manager']`],
    // a superset of the tier is tier-aware (sa_other: sa or admin insert own, 20261007150000):
    [`(roles && ARRAY['admin'::text, 'super_admin'::text, 'department_manager'::text, 'sa'::text])`],
    [`roles && ARRAY['super_admin'::text]`], // no 'admin' literal at all
    [`(SELECT public.is_admin_tier())`],
    [`kind = 'admin_digest'`], // not the 'admin' literal
    [`roles && '{admin,super_admin,department_manager}'::text[]`],
    [`roles && ARRAY['admin', 'super_admin', 'department_manager']::text[]`], // repo spelling
    [`roles && ARRAY['admin'::text, 'super_admin'::text, 'department_manager'::text]`], // deparsed
    [`roles && ARRAY['admin'::character varying, 'super_admin'::character varying, 'department_manager'::character varying]`],
    [`roles && ARRAY[\n  'department_manager',\n  'super_admin',\n  'admin'\n]`], // order and whitespace are free
    [`roles && '{ admin , "super_admin", department_manager }'::text[]`],
    [`format('… roles && ARRAY[''admin'', ''super_admin'', ''department_manager''] …')`], // doubled quotes in an EXECUTE string
    // pg_get_expr deparse of a mixed-in tier array
    [`(( SELECT profiles.roles FROM profiles WHERE (profiles.id = ( SELECT auth.uid() AS uid))) && ARRAY['admin'::text, 'super_admin'::text, 'department_manager'::text])`],
  ])('passes %s', (t) => expect(adminLiteralIsLegacy(t)).toBe(false))
})

describe('stripSqlComments', () => {
  it('drops comments but keeps string contents', () => {
    expect(stripSqlComments(`a -- roles @> ARRAY['admin']\nb /* 'admin' */ c '--keep'`))
      .toBe(`a \nb  c '--keep'`)
  })
  it('does not let an apostrophe inside a double-quoted identifier open a string', () => {
    expect(stripSqlComments(`CREATE POLICY "Guards can't read" ON t; -- roles @> ARRAY['admin'] note\nx`))
      .toBe(`CREATE POLICY "Guards can't read" ON t; \nx`)
  })
  it('keeps a -- or /* inside a double-quoted identifier, honouring "" escapes', () => {
    expect(stripSqlComments(`a "x--y" b "p""q'r" -- gone\nc "/*k" d`))
      .toBe(`a "x--y" b "p""q'r" \nc "/*k" d`)
  })
})

describe('legacyFunctionNames (transitive)', () => {
  const bodies = new Map([
    ['old_gate', `select exists (select 1 from profiles where roles @> array['admin'])`],
    ['wrapper', `select public.old_gate()`],
    ['wrapper2', `select wrapper() and true`],
    ['is_admin_tier', `select coalesce((select public.has_admin_tier_role(p.roles) from public.profiles p), false)`],
    ['has_admin_tier_role', `select coalesce(p_roles && array['admin','super_admin','department_manager']::text[], false)`],
    ['self_ref', `select self_ref()`],
  ])
  it('follows calls through any depth', () => {
    expect([...legacyFunctionNames(bodies)].sort()).toEqual(['old_gate', 'wrapper', 'wrapper2'])
  })
})

describe('classifyPredicate', () => {
  const legacy = new Set(['is_sa_supervisor_or_admin'])
  it('flags a literal and a legacy function; wrapping is NOT its job', () => {
    expect(classifyPredicate(`roles @> ARRAY['admin']`, legacy)).toHaveLength(1)
    expect(classifyPredicate(`(SELECT public.is_sa_supervisor_or_admin())`, legacy)[0]).toMatch(/is_sa_supervisor_or_admin/)
    expect(classifyPredicate(`is_active_user() AND public.is_admin_tier()`, legacy)).toEqual([])
    expect(unwrappedHelperCalls(`is_active_user() AND public.is_admin_tier()`)).toEqual(['is_admin_tier'])
  })
  it('passes the wrapped helper in repo and deparsed spellings', () => {
    expect(classifyPredicate(`(SELECT is_active_user()) AND (SELECT public.is_admin_tier())`, legacy)).toEqual([])
    expect(classifyPredicate(`(( SELECT is_active_user() AS is_active_user) AND ( SELECT is_admin() AS is_admin))`, legacy)).toEqual([])
    // classifyPredicate never judges wrapping, so pin the wrapping half separately:
    expect(unwrappedHelperCalls(`(SELECT is_active_user()) AND (SELECT public.is_admin_tier())`)).toEqual([])
    expect(unwrappedHelperCalls(`(( SELECT is_active_user() AS is_active_user) AND ( SELECT is_admin() AS is_admin))`)).toEqual([])
  })
})

describe('unwrappedHelperCalls', () => {
  it('does not confuse is_admin with is_admin_tier', () => {
    expect(unwrappedHelperCalls(`(SELECT is_admin_tier()) OR is_admin()`)).toEqual(['is_admin'])
  })
  it('accepts a helper inside a (SELECT …) wrapper expression, not only first in the select list (M4)', () => {
    expect(unwrappedHelperCalls(`(SELECT coalesce(public.is_admin_tier(), false))`)).toEqual([])
    expect(unwrappedHelperCalls(`( SELECT coalesce(is_admin(), false) AS "coalesce")`)).toEqual([])
    expect(unwrappedHelperCalls(`(SELECT nullif(coalesce(public.is_admin_or_supervisor(), false), false))`)).toEqual([])
  })
  it('still reports a helper that only shares a statement with a SELECT (M4 negative)', () => {
    // a later argument, a WHERE, or a call outside the wrapper is not the initplan's value
    expect(unwrappedHelperCalls(`(SELECT coalesce(x, public.is_admin_tier()))`)).toEqual(['is_admin_tier'])
    expect(unwrappedHelperCalls(`(SELECT 1 FROM t WHERE is_admin_tier())`)).toEqual(['is_admin_tier'])
    expect(unwrappedHelperCalls(`(SELECT coalesce(is_admin_tier(), false)) AND is_admin_tier()`)).toEqual(['is_admin_tier'])
    expect(unwrappedHelperCalls(`coalesce(is_admin_tier(), false)`)).toEqual(['is_admin_tier'])
  })
})

describe('extractPolicyStatements', () => {
  it('finds top-level, DO-body and EXECUTE-string policies', () => {
    const sql = `
CREATE POLICY "a: read" ON public.t FOR SELECT USING (roles @> ARRAY['admin']);
DO $$ BEGIN
  CREATE POLICY "b: read" ON public.t FOR SELECT USING ((SELECT public.is_admin_tier()));
  EXECUTE format('CREATE POLICY %I ON public.t USING (roles @> ARRAY[''admin''])', 'c');
END $$;
ALTER POLICY "d" ON public.t USING (true);`
    const got = extractPolicyStatements(sql).map((p) => p.name)
    expect(got).toEqual(['a: read', 'b: read', '%I', 'd'])
    expect(adminLiteralIsLegacy(extractPolicyStatements(sql)[2].text)).toBe(true)
  })
  it('splits USING from WITH CHECK so a tier-aware USING cannot hide an admin-only WITH CHECK', () => {
    const [p] = extractPolicyStatements(`CREATE POLICY "w" ON public.t FOR UPDATE
  USING ((SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) && ARRAY['admin','super_admin','department_manager'])
  WITH CHECK ((SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']);`)
    expect(classifyPredicate(p.using, new Set())).toEqual([])
    expect(classifyPredicate(p.check, new Set())).toHaveLength(1)
  })
})

describe('a JSON literal naming admin (M5)', () => {
  // Ruling: a '{"role":"admin"}'::jsonb literal reads as a legacy admin literal and the author opts out with
  // `-- admin-tier-ok: <object> — <reason>` (parseOptOuts). Pinned so a change to that is deliberate.
  it('is judged legacy today', () => {
    expect(adminLiteralIsLegacy(`payload @> '{"role":"admin"}'::jsonb`)).toBe(true)
  })
  it('and the opt-out marker is the documented way through', () => {
    const { objects, problems } = parseOptOuts(`-- admin-tier-ok: public.f — json payload key, not a role check`)
    expect(problems).toEqual([])
    expect([...objects]).toEqual(['public.f'])
  })
})

describe('extractFunctionDefinitions', () => {
  it('reads dollar-quoted public functions and returns schema-qualified names (callers filter by schema)', () => {
    const sql = `CREATE OR REPLACE FUNCTION public.f(a int) RETURNS boolean LANGUAGE sql AS $fn$ select 'admin' = 'x' $fn$;
CREATE FUNCTION auth.g() RETURNS int LANGUAGE sql AS $fn1$ select 1 $fn1$;
CREATE FUNCTION h() RETURNS int LANGUAGE sql AS 'select 2';`
    expect(extractFunctionDefinitions(sql).map((f) => `${f.schema}.${f.name}`)).toEqual(['public.f', 'auth.g', 'public.h'])
  })
  it('gives a BEGIN ATOMIC function its own body and never absorbs the next function', () => {
    const sql = `CREATE FUNCTION public.a() RETURNS boolean LANGUAGE sql BEGIN ATOMIC select roles @> ARRAY['admin'] from profiles; END;
CREATE FUNCTION public.b() RETURNS int LANGUAGE sql AS $fn$ select 1 $fn$;`
    const defs = extractFunctionDefinitions(sql)
    expect(defs.map((f) => f.name)).toEqual(['a', 'b'])
    expect(defs[0].body).toMatch(/ARRAY\['admin'\]/)
    expect(defs[1].body.trim()).toBe('select 1')
  })
  it('does not let a function with no body at all swallow the next one', () => {
    const sql = `CREATE FUNCTION public.ext() RETURNS int LANGUAGE c;
CREATE FUNCTION public.b() RETURNS int LANGUAGE sql AS 'select 1';`
    expect(extractFunctionDefinitions(sql).map((f) => f.name)).toEqual(['b'])
  })
})

// M3: extractFunctionDefinitions reads AS-quoted bodies and BEGIN ATOMIC, not the SQL-standard
// `LANGUAGE sql RETURN expr;` form (PG14+). The repo has none today; this pins that, so the day one lands the
// test reds and the extractor must learn the form (otherwise a legacy 'admin' check hides in its body).
// A header runs from CREATE FUNCTION to the first ; or $; RETURNS does not match the word-bounded RETURN.
const returnBodyFunctions = (sql: string) =>
  [...stripSqlComments(sql).matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b[^;$]*?\bRETURN\b/gi)].map((m) => m[0])

describe('SQL-standard RETURN bodies (M3)', () => {
  it('the detector sees a RETURN body and ignores RETURNS and AS bodies', () => {
    expect(returnBodyFunctions(`CREATE FUNCTION public.f() RETURNS boolean LANGUAGE sql RETURN true;`)).toHaveLength(1)
    expect(returnBodyFunctions(`create or replace function public.f(a int) returns int language sql stable return a + 1;`)).toHaveLength(1)
    expect(returnBodyFunctions(`CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS $fn$ select 1 $fn$;`)).toEqual([])
    expect(returnBodyFunctions(`CREATE FUNCTION public.f() RETURNS int LANGUAGE plpgsql AS $fn$ BEGIN RETURN 1; END $fn$;`)).toEqual([])
    expect(returnBodyFunctions(`-- CREATE FUNCTION f() RETURNS int LANGUAGE sql RETURN 1;`)).toEqual([])
  })
  it('no migration in the repo uses one (fails when one appears; then teach extractFunctionDefinitions the form)', () => {
    const dir = 'supabase/migrations'
    const hits = readdirSync(dir).filter((n) => n.endsWith('.sql'))
      .filter((n) => returnBodyFunctions(readFileSync(path.join(dir, n), 'utf8')).length > 0)
    expect(hits).toEqual([])
  })
})

describe('parseOptOuts', () => {
  it('requires a reason after an em dash', () => {
    const { objects, problems } = parseOptOuts(`-- admin-tier-ok: notify_new_website_lead — 'admin' is a registry source, not a role\n-- admin-tier-ok: lazy`)
    expect([...objects]).toEqual(['notify_new_website_lead'])
    expect(problems[0]).toMatch(/lazy.*reason/)
  })
})

describe('calledFunctionNames', () => {
  it('strips schema and lower-cases', () => {
    expect([...calledFunctionNames(`(SELECT PUBLIC.Is_Admin_Tier()) AND coalesce(x, y)`)]).toContain('is_admin_tier')
  })
})

describe('check-rls-admin-tier.mjs end to end', () => {
  // stdio pipes stderr too, so an expected FAIL block never prints into the vitest output.
  const run = (...args: string[]) => {
    try {
      return { code: 0, out: execFileSync('node', ['scripts/check-rls-admin-tier.mjs', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
    } catch (e: any) { return { code: e.status as number, out: String(e.stdout) + String(e.stderr) } }
  }
  const runDir = (dir: string) => run('--dir', dir)
  const tmpDirs: string[] = []
  afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }) })
  const copyRepo = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'admin-tier-lint-'))
    tmpDirs.push(dir)
    for (const f of readdirSync('supabase/migrations')) copyFileSync(path.join('supabase/migrations', f), path.join(dir, f))
    return dir
  }
  it('the repo itself is clean', () => {
    const r = run()
    expect(r.out).toMatch(/check-rls-admin-tier: OK/)
    expect(r.code).toBe(0)
  })
  it('a planted legacy policy in a new migration fails', () => {
    const dir = copyRepo()
    writeFileSync(path.join(dir, '20991231000000_planted.sql'),
      `CREATE POLICY "planted" ON public.t FOR SELECT USING ((SELECT roles FROM public.profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin']);`)
    const r = runDir(dir)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/20991231000000_planted\.sql: policy "planted"/)
  })
  it('a new policy calling an OLD legacy function fails (transitive)', () => {
    const dir = copyRepo()
    writeFileSync(path.join(dir, '20991231000000_planted.sql'),
      `CREATE POLICY "planted2" ON public.t FOR SELECT USING ((SELECT public.ci_caller_is_admin()));`)
    const r = runDir(dir)
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/calls ci_caller_is_admin\(\), whose body checks 'admin' without the tier/)
  })
  it('a bare --dir with no value prints usage and exits 2', () => {
    const r = run('--dir')
    expect(r.code).toBe(2)
    expect(r.out).toMatch(/usage/i)
  })
  it('a non-role literal in a new function needs an opt-out with a reason', () => {
    const dir = copyRepo()
    const fn = `CREATE OR REPLACE FUNCTION public.planted_fn() RETURNS text LANGUAGE sql AS $$ SELECT 'admin' $$;`
    writeFileSync(path.join(dir, '20991231000000_planted.sql'), fn)
    expect(runDir(dir).code).toBe(1)
    writeFileSync(path.join(dir, '20991231000000_planted.sql'), `-- admin-tier-ok: planted_fn — returns a registry source label, not a role\n${fn}`)
    expect(runDir(dir).code).toBe(0)
  })
})
