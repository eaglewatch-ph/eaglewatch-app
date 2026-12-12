// scripts/__tests__/rls-differential.test.ts
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import b1Spec from '../sql-arms/20261013090600-rls-b1-differential.mjs'
import { IDENTITIES, uid, EMP, DET, CLI, orderFunctions, formsOf, rowsFor, fixtureSql, captureSql, compareSql, deltasSql, leakCheckSql } from '../lib/rls-differential.mjs'

describe('identities and probe forms', () => {
  it('cover plain admin, tier-only, injected tier, staff, inactive (incl. elevated), no profile, null and empty roles', () => {
    expect(IDENTITIES.map((i) => i.key)).toEqual([
      'admin', 'super_only', 'dm_only', 'super_admin', 'sa', 'supervisor', 'guard', 'discipline_officer',
      'inactive_admin', 'inactive_super_admin', 'inactive_supervisor', 'no_profile', 'null_roles', 'empty_roles',
    ])
  })
  it('expand a command into its probe forms; ALL into all eight', () => {
    expect(formsOf('UPDATE')).toEqual(['UPDATE', 'UPDATE_PLAIN', 'UPDATE_MOVE', 'UPDATE_SET'])
    expect(formsOf('DELETE')).toEqual(['DELETE', 'DELETE_PLAIN'])
    expect(formsOf('ALL')).toHaveLength(8)
  })
})

describe('rowsFor', () => {
  const cols = [{ name: 'id', type: 'uuid' }, { name: 'submitted_by', type: 'uuid' }, { name: 'status', type: 'text' }, { name: 'note', type: 'text' }]
  const rows = rowsFor('leave_applications', cols, ["(submitted_by = ( SELECT auth.uid() AS uid))", "(status = 'awarded'::text)"])
  it('varies only the columns the policies reference, over owners, employees and NULL', () => {
    const owners = new Set(rows.map((r) => r.submitted_by))
    expect(owners).toContain(`'${uid(7)}'`)
    expect(owners).toContain(`'${uid(8)}'`)
    expect(owners).toContain(`'${EMP(7)}'`)
    expect(owners).toContain(null)
    expect(rows.every((r) => r.note === undefined)).toBe(true)
  })
  it('uses the literals a policy compares a text column with, plus a miss and NULL', () => {
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(["'awarded'", "'arm-other'", null]))
  })
  it('always includes one all-NULL row', () => {
    expect(rows.some((r) => Object.values(r).every((v) => v === null))).toBe(true)
  })
  it('appends explicit compound rows (columns the table lacks are dropped)', () => {
    const r = rowsFor('leave_applications', cols, [], [{ status: "'awarded'", submitted_by: `'${uid(7)}'`, ghost: "'x'" }])
    expect(r.at(-1)).toEqual({ status: "'awarded'", submitted_by: `'${uid(7)}'` })
  })
})

describe('fixtureSql', () => {
  const dump = {
    columns: {
      t1: [{ name: 'id', type: 'uuid' }, { name: 'kind', type: 'employee_status_enum' }],
      t2: [{ name: 'id', type: 'uuid' }],
      profiles: [],
    },
    functions: [{ name: 'is_active_user', def: 'CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql AS $function$ select true $function$' }],
    policies: [
      // t1's policy references t2, which comes AFTER t1 in the table list
      { schema: 'public', table: 't1', name: 'p', cmd: 'SELECT', permissive: 'PERMISSIVE', roles: ['authenticated'], using: '(EXISTS ( SELECT 1 FROM t2))', check: null },
      { schema: 'public', table: 't2', name: 'q', cmd: 'UPDATE', permissive: 'PERMISSIVE', roles: ['authenticated'], using: 'true', check: null },
    ],
  }
  const sql = fixtureSql({ dump, tables: ['t1', 't2'], batchPolicyCmds: [{ table: 't2', cmd: 'UPDATE' }], mustAllow: [{ table: 't2', cmd: 'UPDATE_PLAIN', ident: 'guard' }] })
  it('maps a non-built-in column type to text and adds arm_row and arm_mark', () => {
    expect(sql).toMatch(/"kind" text/)
    expect(sql).toMatch(/arm_row int, arm_mark int/)
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY')
  })
  it('creates every table before any policy (a policy may reference a later table)', () => {
    const lastTable = sql.lastIndexOf('CREATE TABLE public."')
    const firstPolicy = sql.indexOf('CREATE POLICY "')
    expect(lastTable).toBeGreaterThan(-1)
    expect(firstPolicy).toBeGreaterThan(lastTable)
  })
  it('installs the plain-form probes and the definer reader', () => {
    for (const s of ['DELETE_PLAIN', 'UPDATE_PLAIN', 'UPDATE_MOVE', 'UPDATE_SET', 'arm_setlist', 'arm_present', 'SECURITY DEFINER']) expect(sql).toContain(s)
  })
  it('records expanded coverage forms and must-allow cells', () => {
    expect(sql).toContain("INSERT INTO public.arm_policy_cmds VALUES ('t2', 'UPDATE_PLAIN');")
    expect(sql).toContain("INSERT INTO public.arm_must_allow VALUES ('t2', 'UPDATE_PLAIN', 'guard');")
  })
  it('refuses a policy that casts to a non-built-in type (the fixture would not parse it)', () => {
    const d = { ...dump, policies: [{ ...dump.policies[0], using: "(kind = 'x'::employee_status_enum)" }] }
    expect(() => fixtureSql({ dump: d, tables: ['t1', 't2'], batchPolicyCmds: [] })).toThrow(/employee_status_enum/)
  })
})

describe('DET / CLI ids', () => {
  it('have the uid/EMP shape, padded to 12 digits, in their own ranges', () => {
    expect(DET(3)).toBe('00000000-0000-4000-a000-000000000003')
    expect(CLI(12)).toBe('00000000-0000-4000-b000-000000000012')
    expect(DET(1)).not.toBe(CLI(1))
  })
  it('never collide with the owner values rowsFor varies a uuid column over', () => {
    const rows = rowsFor('t', [{ name: 'c', type: 'uuid' }], ['(c = x)'])
    const seen = new Set(rows.map((r) => r.c))
    for (const n of [1, 2, 3, 99]) { expect(seen).not.toContain(`'${DET(n)}'`); expect(seen).not.toContain(`'${CLI(n)}'`) }
  })
})

describe('orderFunctions', () => {
  const fn = (name: string, calls: string[] = []) => ({ name, def: `CREATE FUNCTION public.${name}() RETURNS int LANGUAGE sql AS $f$ SELECT ${calls.map((c) => `public.${c}()`).join(' + ') || '1'} $f$` })
  it('puts a function after the one its definition names, with the name as tie-break', () => {
    const out = orderFunctions([fn('a_caller', ['z_callee']), fn('z_callee'), fn('m_free'), fn('b_free')]).map((f) => f.name)
    expect(out).toEqual(['b_free', 'm_free', 'z_callee', 'a_caller'])
  })
  it('orders a chain regardless of input order', () => {
    const fns = [fn('c', ['b']), fn('b', ['a']), fn('a')]
    expect(orderFunctions(fns).map((f) => f.name)).toEqual(['a', 'b', 'c'])
    expect(orderFunctions([...fns].reverse()).map((f) => f.name)).toEqual(['a', 'b', 'c'])
  })
  it('does not treat a longer name that merely contains another as a dependency', () => {
    // the SHORTER name's body mentions the longer name; without the identifier boundary is_admin_tier_x would also look like a
    // dependency of is_admin (a false cycle)
    expect(orderFunctions([fn('is_admin', ['is_admin_tier_x']), fn('is_admin_tier_x')]).map((f) => f.name)).toEqual(['is_admin_tier_x', 'is_admin'])
  })
  it('throws on a cycle, naming the functions', () => {
    expect(() => orderFunctions([fn('p', ['q']), fn('q', ['p']), fn('r')])).toThrow(/cycle.*p.*q/)
  })
})

describe('fixtureSql with context tables and functions', () => {
  const fnDef = (name: string, body: string) => ({ name, def: `CREATE OR REPLACE FUNCTION public.${name}() RETURNS uuid[] LANGUAGE sql STABLE AS $f$ ${body} $f$` })
  const dump = {
    columns: {
      batch_t: [{ name: 'id', type: 'uuid' }, { name: 'client_id', type: 'uuid' }],
      ctx_t: [{ name: 'client_id', type: 'uuid' }, { name: 'user_id', type: 'uuid' }],
      profiles: [],
    },
    functions: [
      { name: 'is_active_user', def: 'CREATE OR REPLACE FUNCTION public.is_active_user() RETURNS boolean LANGUAGE sql AS $f$ select true $f$' },
      fnDef('a_scope', 'SELECT public.z_ids()'),
      fnDef('z_ids', 'SELECT coalesce(array_agg(client_id), \'{}\') FROM public.ctx_t'),
    ],
    policies: [{ schema: 'public', table: 'batch_t', name: 'p', cmd: 'SELECT', permissive: 'PERMISSIVE', roles: ['authenticated'], using: '(client_id = ANY ((SELECT public.a_scope())))', check: null }],
  }
  const args = { dump, tables: ['batch_t'], context: ['ctx_t'], batchPolicyCmds: [{ table: 'batch_t', cmd: 'SELECT' }], extraRows: { ctx_t: [{ client_id: `'${CLI(1)}'`, user_id: `'${uid(6)}'` }] } }
  const sql = fixtureSql(args)
  const at = (needle: string) => { const i = sql.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i }
  it('creates the context table with arm_row, RLS off, SELECT to authenticated, and never lists it as a probed table', () => {
    expect(sql).toContain('CREATE TABLE public."ctx_t" ("client_id" uuid, "user_id" uuid, arm_row int);')
    expect(sql).toContain('GRANT SELECT ON public."ctx_t" TO authenticated;')
    expect(sql).not.toContain('ALTER TABLE public."ctx_t" ENABLE ROW LEVEL SECURITY')
    expect(sql).not.toContain("INSERT INTO public.arm_tables VALUES ('ctx_t'")
    expect(sql).not.toContain('arm_src."ctx_t"')
  })
  it('seeds the context table with the extra rows; an extraRows key the table lacks throws, naming table and column', () => {
    expect(sql).toContain(`INSERT INTO public."ctx_t" ("client_id", "user_id", arm_row) VALUES ('${CLI(1)}', '${uid(6)}', 1);`)
    expect(() => fixtureSql({ ...args, extraRows: { ctx_t: [{ client_id: `'${CLI(1)}'`, ghost: "'x'" }] } })).toThrow(/ctx_t.*ghost/)
    expect(() => fixtureSql({ ...args, extraRows: { batch_t: [{ ghost: "'x'" }] } })).toThrow(/batch_t.*ghost/)
  })
  it('creates the profile-only helpers first, then every table, then the other functions callee-first, then rows, then policies', () => {
    const iHelper = at('CREATE OR REPLACE FUNCTION public.is_active_user()')
    const iBatch = at('CREATE TABLE public."batch_t"')
    const iCtx = at('CREATE TABLE public."ctx_t"')
    const iZ = at('CREATE OR REPLACE FUNCTION public.z_ids()')
    const iA = at('CREATE OR REPLACE FUNCTION public.a_scope()')
    const iRow = at('INSERT INTO public."ctx_t"')
    const iPolicy = at('CREATE POLICY "p"')
    expect(iHelper).toBeLessThan(Math.min(iBatch, iCtx))
    expect(Math.max(iBatch, iCtx)).toBeLessThan(iZ)
    expect(iZ).toBeLessThan(iA)
    expect(iA).toBeLessThan(iRow)
    expect(iRow).toBeLessThan(iPolicy)
  })
  it('refuses a context table that is also a batch table, or has no dumped columns', () => {
    expect(() => fixtureSql({ ...args, context: ['batch_t'] })).toThrow(/batch_t.*both/)
    expect(() => fixtureSql({ ...args, context: ['nope'] })).toThrow(/nope.*columns/)
  })
  it('emits the B1 fixture unchanged when there is no context and no extra function (sha256 pin of the pre-context text)', () => {
    expect(createHash('sha256').update(b1Spec.fixture).digest('hex')).toBe('98a04133af4becef243d931cd6c331b310c527eb2cda8d49ae51dffcbb5bddd2')
  })
})

describe('capture / compare builders', () => {
  it('captures every identity and anon (anon with a json claim, never an empty string)', () => {
    const sql = captureSql('before')
    for (const i of IDENTITIES) expect(sql).toContain(`'${i.key}'`)
    expect(sql).toContain('SET ROLE anon')
    expect(sql).toContain(`'{"role":"anon"}'`)
  })
  it('compare checks unexpected cells, declared deltas per identity, complete losses, must-allow, coverage and the tier flip', () => {
    const sql = compareSql({ from: 'injected', to: 'after', coverage: true, floor: 100, tierFlip: true })
    for (const s of ["'injected'", "RAISE EXCEPTION 'differential: % unexpected cell(s): %'", 'declared delta did not happen',
      'declared loss incomplete', 'ownership branch never exercised', 'coverage', 'tier-only identities never gained'])
      expect(sql).toContain(s)
  })
  it('compare refuses an empty from pass, dead tier identities, and counts only authenticated identities as everybody', () => {
    const on = compareSql({ from: 'injected', to: 'after', coverage: true, floor: 1 })
    const off = compareSql({ from: 'injected', to: 'after' })
    for (const sql of [on, off]) expect(sql).toContain('captured zero allowed cells')
    expect(on).toContain('identity liveness')
    expect(on).toContain("ARRAY['admin', 'super_only', 'dm_only', 'super_admin']")
    expect(on).toContain(`IN (0, ${IDENTITIES.length} * c.nrows)`)
    expect(off).not.toContain('identity liveness')
  })
  it('leak check compares every fixture table with its built row count and arm_mark', () => {
    for (const s of ['capture leaked rows into', 'capture leaked arm_mark', 'arm_tables']) expect(leakCheckSql).toContain(s)
  })
  it('deltas are rows of (k, ident, tbl, cmd)', () => {
    expect(deltasSql([{ k: 'lost', ident: 'inactive_admin', table: 'w', cmd: 'SELECT' }])).toContain("('lost', 'inactive_admin', 'w', 'SELECT')")
  })
})
