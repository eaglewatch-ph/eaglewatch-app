// scripts/__tests__/generate-batch.test.ts
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b1 from '../rls-admin-tier/batches/b1.mjs'
import b2 from '../rls-admin-tier/batches/b2.mjs'
import { planBatch, renderFiles, diffPolicySets, diffFunctionSets, policyStages, unitState, explainPlan, main } from '../rls-admin-tier/generate-batch.mjs'
import { templateProblems } from '../rls-admin-tier/check-unit-template.mjs'

const UID = '( SELECT auth.uid() AS uid)'
const ACT = '( SELECT is_active_user() AS is_active_user)'
const MY = `( SELECT profiles.roles FROM profiles WHERE (profiles.id = ${UID}))`
const pol = (table: string, name: string, cmd: string, using: string | null, check: string | null = null, roles = ['authenticated']) =>
  ({ schema: 'public', table, name, cmd, permissive: 'PERMISSIVE', roles, using, check })

const dump = {
  taken_at: '2026-10-13T00:00:00Z', server_version: '17.6', tier_without_admin: 0, realtime: ['t_rt'],
  columns: { t1: [{ name: 'id', type: 'uuid' }], t_rt: [{ name: 'id', type: 'uuid' }], web: [{ name: 'id', type: 'uuid' }], profiles: [] },
  functions: [{ name: 'is_active_user', def: 'CREATE OR REPLACE FUNCTION public.is_active_user() …' }],
  policies: [
    pol('t1', 't1: admin_update', 'UPDATE', `(${ACT} AND (${MY} @> ARRAY['admin'::text]))`),
    pol('t1', 't1: authenticated read', 'SELECT', `(${ACT} AND true)`),
    pol('t_rt', 't_rt: read own or higher', 'SELECT', `(${ACT} AND ((submitted_by = ${UID}) OR (${MY} && ARRAY['sa'::text, 'admin'::text])))`),
    pol('t_rt', 't_rt write', 'ALL', `(is_active_user() AND (${MY} && ARRAY['admin'::text]))`, null, ['public']),
    pol('web', 'web_admin_select', 'SELECT', '( SELECT is_admin() AS is_admin)'),
  ],
}
const baseline = { policies: [
  { schema: 'public', table: 't1', name: 't1: admin_update', cmd: 'UPDATE', kind: 'literal' },
  { schema: 'public', table: 't_rt', name: 't_rt: read own or higher', cmd: 'SELECT', kind: 'literal' },
  { schema: 'public', table: 't_rt', name: 't_rt write', cmd: 'ALL', kind: 'literal' },
] }
const batch = {
  id: 'bt', title: 'test', expectCount: 3, expectActive: 1, match: /^(t1|t_rt)$/, dumpDate: '2026-10-13', functions: ['is_active_user'],
  units: [
    { label: 'U1', stamp: '20261013090000', slug: 'rls_bt_u1', tables: ['t1', 't_rt'] },
    { label: 'A1', stamp: '20261013090100', slug: 'rls_bt_a1', tables: ['web'], active: [{ table: 'web', name: 'web_admin_select' }] },
  ],
  overrides: {}, moves: { 't_rt|t_rt write': { roles: ['authenticated'] } },
}

describe('planBatch', () => {
  it('rewrites every baseline policy of the batch and nothing else', () => {
    const { units, problems } = planBatch(batch, dump, baseline)
    expect(problems).toEqual([])
    expect(units[0].rewritten.map((p: { name: string }) => p.name).sort()).toEqual(['t1: admin_update', 't_rt write', 't_rt: read own or higher'])
    expect(units[0].ddl.find((p: { name: string }) => p.name === 't1: authenticated read')).toBeUndefined()
  })
  it('expected sets hold every policy on the unit tables (untouched ones too)', () => {
    const { units } = planBatch(batch, dump, baseline)
    expect(units[0].expected).toHaveLength(4)
  })
  it('applies a move (TO authenticated) and keeps the bare is_active_user() as it is', () => {
    const w = planBatch(batch, dump, baseline).units[0].ddl.find((p: { name: string }) => p.name === 't_rt write')!
    expect(w.roles).toEqual(['authenticated'])
    expect(w.using).toContain('is_active_user() AND')
  })
  it('A unit: adds the active-user gate and moves is_admin() to the tier', () => {
    const a = planBatch(batch, dump, baseline).units[1]
    expect(a.ddl[0].using).toBe('(SELECT public.is_active_user()) AND ((SELECT public.is_admin_tier()))')
    expect(a.activeGated).toHaveLength(1)
  })
  it('refuses when the count differs from expectCount', () => {
    expect(planBatch({ ...batch, expectCount: 4 }, dump, baseline).problems.join()).toMatch(/expected 4 .*found 3/)
  })
  it('refuses when a baseline entry matching the batch is in no unit', () => {
    const b = { ...batch, units: [{ ...batch.units[0], tables: ['t1'] }, batch.units[1]], expectCount: 1 }
    expect(planBatch(b, dump, baseline).problems.join()).toMatch(/uncovered baseline entry .*t_rt/)
  })
  it('refuses residual admin without an override, and accepts the override', () => {
    const odd = { ...dump, policies: [...dump.policies.slice(1), pol('t1', 't1: admin_update', 'UPDATE', `(${ACT} AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ${UID}) AND ((p.roles && ARRAY['admin'::text]) OR (t1.x = ${UID}))))))`)] }
    expect(planBatch(batch, odd, baseline).problems.join()).toMatch(/t1: admin_update.*override/)
    const ok = planBatch({ ...batch, overrides: { 't1|t1: admin_update': { using: `(${ACT} AND ((SELECT public.is_admin_tier()) OR (t1.x = ${UID})))` } } }, odd, baseline)
    expect(ok.problems).toEqual([])
  })
  it('refuses a policy missing from the dump', () => {
    const d = { ...dump, policies: dump.policies.filter((p) => p.name !== 't1: admin_update') }
    expect(planBatch(batch, d, baseline).problems.join()).toMatch(/not in the prod dump/)
  })
  it('refuses an unused move key and an unused override key', () => {
    const m = planBatch({ ...batch, moves: { ...batch.moves, 't1|no such policy': { roles: ['authenticated'] } } }, dump, baseline)
    expect(m.problems.join()).toMatch(/unused move t1\|no such policy/)
    const o = planBatch({ ...batch, overrides: { 't1|no such policy': { using: 'true' } } }, dump, baseline)
    expect(o.problems.join()).toMatch(/unused override t1\|no such policy/)
    expect(planBatch(batch, dump, baseline).problems).toEqual([])
  })
  it('refuses a legacy-admin policy on a batch table that the baseline does not list', () => {
    const extra = pol('t1', 't1: sneaky admin', 'DELETE', `(${ACT} AND (${MY} @> ARRAY['admin'::text]))`)
    const r = planBatch(batch, { ...dump, policies: [...dump.policies, extra] }, baseline)
    expect(r.problems.join()).toMatch(/legacy admin policy not in the baseline: public\.t1\.t1: sneaky admin/)
    // a tier-aware policy on the same table is not legacy
    const ok = pol('t1', 't1: tier', 'DELETE', `(${ACT} AND (SELECT public.is_admin_tier()))`)
    expect(planBatch(batch, { ...dump, policies: [...dump.policies, ok] }, baseline).problems).toEqual([])
  })
  it('reports realtime-published tables and a non-zero tier_without_admin', () => {
    const r = planBatch(batch, { ...dump, tier_without_admin: 2 }, baseline)
    expect(r.realtime).toEqual(['t_rt'])
    expect(r.problems.join()).toMatch(/tier_without_admin = 2/)
  })
})

describe('diffPolicySets (prod vs replay, and --check-prod)', () => {
  it('is empty for whitespace-only differences', () => {
    const a = [pol('t1', 'x', 'SELECT', '(a\n  AND b)')]
    expect(diffPolicySets(a, [pol('t1', 'x', 'SELECT', '(a AND b)')], ['t1'])).toEqual([])
  })
  it('reports a change when only the whitespace INSIDE a string literal differs (Codex P2)', () => {
    const a = [pol('t1', 'x', 'SELECT', "(note = 'two  spaces')")]
    const b = [pol('t1', 'x', 'SELECT', "(note = 'two spaces')")]
    expect(diffPolicySets(a, b, ['t1']).join()).toMatch(/changed public\.t1\.x/)
    const c = [pol('t1', 'x', 'SELECT', '("q  id" = 1)')]
    const d = [pol('t1', 'x', 'SELECT', '("q id" = 1)')]
    expect(diffPolicySets(c, d, ['t1']).join()).toMatch(/changed public\.t1\.x/)
  })
  it('reports a changed, an added and a removed policy, only on the given tables', () => {
    const a = [pol('t1', 'x', 'SELECT', 'a'), pol('t1', 'gone', 'SELECT', 'a'), pol('other', 'z', 'SELECT', 'a')]
    const b = [pol('t1', 'x', 'SELECT', 'b'), pol('t1', 'new', 'SELECT', 'a'), pol('other', 'z', 'SELECT', 'CHANGED')]
    const d = diffPolicySets(a, b, ['t1']).join('\n')
    expect(d).toMatch(/changed public\.t1\.x/)
    expect(d).toMatch(/only in second: public\.t1\.new/)
    expect(d).toMatch(/only in first: public\.t1\.gone/)
    expect(d).not.toMatch(/other/)
  })
})

describe('renderFiles', () => {
  it('writes one migration per unit and one restore file with a section per unit', () => {
    const files = renderFiles(batch, planBatch(batch, dump, baseline), dump) as Record<string, string>
    expect(Object.keys(files).sort()).toEqual([
      'docs/runbooks/2026-10-13-rls-bt-restore.sql',
      'supabase/migrations/20261013090000_rls_bt_u1.sql',
      'supabase/migrations/20261013090100_rls_bt_a1.sql',
    ])
    const restore = files['docs/runbooks/2026-10-13-rls-bt-restore.sql']
    expect(restore).toMatch(/BEGIN RESTORE U1/)
    expect(restore).toMatch(/BEGIN RESTORE A1/)
    expect(files['supabase/migrations/20261013090000_rls_bt_u1.sql']).toMatch(/Generated by scripts\/rls-admin-tier\/generate-batch\.mjs bt/)
  })
  it('only a B unit that shares policies with the A unit carries the re-run precondition and header line', () => {
    // t1/t_rt are B tables of U1; make A1 re-gate one policy U1 rewrites
    const b2 = { ...batch, expectActive: 1, units: [batch.units[0], { ...batch.units[1], tables: ['t1'], active: [{ table: 't1', name: 't1: admin_update' }] }] }
    // pre-A1 prod: the shared policy carries no active-user gate
    const d2 = { ...dump, policies: dump.policies.map((p) => (p.name === 't1: admin_update' ? { ...p, using: `(${MY} @> ARRAY['admin'::text])` } : p)) }
    const plan = planBatch(b2, d2, baseline)
    expect(plan.problems).toEqual([])
    const f2 = renderFiles(b2, plan, d2) as Record<string, string>
    const u1 = f2['supabase/migrations/20261013090000_rls_bt_u1.sql']
    expect(u1).toContain("-- Must not be re-run after A1: it would drop A1's active-user gate on 1 shared policies (a precondition refuses).")
    expect(u1).toContain("RAISE EXCEPTION 'rls batch unit BT U1: A-unit already applied on (public.t1.t1: admin_update);")
    expect(f2['supabase/migrations/20261013090100_rls_bt_a1.sql']).not.toContain('A-unit already applied')
    expect(f2['docs/runbooks/2026-10-13-rls-bt-restore.sql']).toContain('-- A restore of A1 must be followed by a restore of the B unit(s) it shares policies with (U1), so those tables are wholly pre-batch; any restored state = do not merge, start again from Task 10 Step 1 in a later window.')
    // the plain batch (A1 on a different table) shares nothing
    const files = renderFiles(batch, planBatch(batch, dump, baseline), dump) as Record<string, string>
    for (const f of Object.values(files)) { expect(f).not.toContain('A-unit already applied'); expect(f).not.toContain('Must not be re-run'); expect(f).not.toContain('A restore of A1 must be followed') }
  })
  it('an A unit says it changes behaviour (M16); a B unit keeps the no-change line', () => {
    const files = renderFiles(batch, planBatch(batch, dump, baseline), dump) as Record<string, string>
    const a1 = files['supabase/migrations/20261013090100_rls_bt_a1.sql']
    const u1 = files['supabase/migrations/20261013090000_rls_bt_u1.sql']
    expect(a1).toContain("-- Behaviour change: inactive accounts lose these policies (owner decision 8); the is_admin() → tier swap itself changes no one's access.")
    expect(a1).not.toContain('Today every elevated profile holds')
    expect(u1).toContain("-- Today every elevated profile holds 'admin' (profiles_elevated_implies_admin), so the tier rewrite changes no one's access.")
    expect(u1).not.toContain('Behaviour change')
  })
})

describe('main (CLI argument guards)', () => {
  it('treats a bare --check-prod as a usage error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--check-prod'])).resolves.toBe(2)
    } finally { err.mockRestore() }
  })
})

describe('CLI --check-prod (the apply-window drift check)', () => {
  it('does not plan the batch, so it works after the baseline shrank, and exits 0 on an identical dump', async () => {
    // b1's committed dump against itself; the live baseline no longer holds B1's entries after Task 7
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--check-prod=docs/rls/batches/b1.prod.json'])).resolves.toBe(0)
    } finally { log.mockRestore() }
  })
})

// ---- B2 engine additions -------------------------------------------------------------------------------------------------
const TIERQ = '(SELECT public.is_admin_tier())'
const emit2 = { ...batch, emit: 2 }
// pre-A1 prod: the shared policy carries no active-user gate; one WITH CHECK-only policy for the per-clause check
const sharedDump = {
  ...dump,
  policies: [
    ...dump.policies.map((p) => (p.name === 't1: admin_update' ? { ...p, using: `(${MY} @> ARRAY['admin'::text])` } : p)),
    pol('t1', 't1: admin_insert', 'INSERT', null, `(${ACT} AND (${MY} @> ARRAY['admin'::text]))`),
  ],
}
const sharedBaseline = { policies: [...baseline.policies, { schema: 'public', table: 't1', name: 't1: admin_insert', cmd: 'INSERT', kind: 'literal' }] }
const sharedBatch = (extra = {}) => ({
  ...batch, ...extra, expectCount: 4, expectActive: 1,
  units: [batch.units[0], { ...batch.units[1], tables: ['t1'], active: [{ table: 't1', name: 't1: admin_update' }] }],
})

describe('emit 2 (B2+ units and restore header; emit 1 untouched)', () => {
  const files2 = () => renderFiles(sharedBatch({ emit: 2 }), planBatch(sharedBatch({ emit: 2 }), sharedDump, sharedBaseline), sharedDump) as Record<string, string>
  const U1 = 'supabase/migrations/20261013090000_rls_bt_u1.sql'
  const A1 = 'supabase/migrations/20261013090100_rls_bt_a1.sql'
  it('plans cleanly and records the clauses each policy was rewritten in', () => {
    const plan = planBatch(sharedBatch({ emit: 2 }), sharedDump, sharedBaseline)
    expect(plan.problems).toEqual([])
    const byName = (n: string) => plan.units[0].ddl.find((p: { name: string }) => p.name === n)
    expect(byName('t1: admin_update').atomClauses).toEqual(['using'])
    expect(byName('t1: admin_insert').atomClauses).toEqual(['check'])
    // the A unit's copy of the shared policy INHERITS the B unit's clauses (its own pass records no atoms)
    expect(plan.units[1].ddl[0].atomClauses).toEqual(['using'])
  })
  it("the tier is asserted per rewritten clause: a WITH CHECK-only policy gets the check flag, not a contains-anywhere test", () => {
    const u1 = files2()[U1]
    expect(u1).toContain("('t1'::text, 't1: admin_insert'::text, false, true)")
    expect(u1).toContain("('t1'::text, 't1: admin_update'::text, true, false)")
    expect(u1).toContain("coalesce(r.with_check, '') !~ 'is_admin_tier\\(\\)'")
    expect(u1).not.toContain("r.body !~ 'is_admin_tier")
  })
  it("the A unit's DDL'd policies carry the same per-clause tier check as in their B unit", () => {
    const a1 = files2()[A1]
    expect(a1).toContain("('t1'::text, 't1: admin_update'::text, true, false)")
    expect(a1).toContain('no active-user gate')
  })
  it("asserts roles and permissive of every DDL'd policy with typed scalar comparisons (a move is honoured)", () => {
    const u1 = files2()[U1]
    expect(u1).toContain("WITH want(tbl, pol, perm, rls) AS (VALUES")
    expect(u1).toContain("('t_rt'::text, 't_rt write'::text, 'PERMISSIVE'::text, ARRAY['authenticated']::text[])")
    expect(u1).toContain('h.permissive::text IS DISTINCT FROM w.perm')
    expect(u1).toContain('(SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls')
    expect(u1).toContain("problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol)")
  })
  it('the residual regex also catches an array literal (Postgres word boundaries)', () => {
    expect(files2()[U1]).toContain(String.raw`IF r.body ~ '''admin''::text|''\{[^'']*\madmin\M' THEN`)
  })
  it('emit 2 units stay T1 units', () => {
    for (const f of [U1, A1]) expect(templateProblems(files2()[f], f)).toEqual([])
  })
  it('emit 1 (no emit field) renders none of the emit-2 SQL', () => {
    const b = sharedBatch()
    const f = renderFiles(b, planBatch(b, sharedDump, sharedBaseline), sharedDump) as Record<string, string>
    for (const text of Object.values(f)) {
      expect(text).not.toContain('roles/permissive differ')
      expect(text).not.toContain('not on the tier (')
    }
    expect(f[U1]).toContain("IF r.body ~ '''admin''::text' THEN")
    expect(f[U1]).toContain("IF r.body !~ 'is_admin_tier\\(\\)' THEN")
  })
  it("the restore header names the batch's own shared policies and no plan step", () => {
    const restore = files2()['docs/runbooks/2026-10-13-rls-bt-restore.sql']
    expect(restore).toContain('PRE-BT')
    expect(restore).toContain('public.t1.t1: admin_update')
    expect(restore).toContain('start again from the apply step in a later window')
    for (const bad of ['employees_name_audit', 'website_leads_trash', 'U5', 'Task 10', 'PRE-B1']) expect(restore).not.toContain(bad)
    expect(restore).toMatch(/BEGIN RESTORE A1/)
  })
  it("the restore header and the section order follow unitState's recover order, derived from the plan", () => {
    const restore = files2()['docs/runbooks/2026-10-13-rls-bt-restore.sql']
    expect(restore).toContain('which is the order the --unit-state recover list prints: the A unit(s) first (A1), then the B units sharing policies with them (U1).')
    expect(restore).not.toContain('then the remaining B units')
    expect(restore).not.toContain('newest first.')
    expect(restore.indexOf('-- BEGIN RESTORE A1')).toBeLessThan(restore.indexOf('-- BEGIN RESTORE U1'))
  })
  it('emit 2 restore sections check roles/permissive against the pre-batch policy; emit 1 restore is unchanged', () => {
    const restore = files2()['docs/runbooks/2026-10-13-rls-bt-restore.sql']
    for (const label of ['A1', 'U1']) {
      const section = restore.slice(restore.indexOf(`-- BEGIN RESTORE ${label}`), restore.indexOf(`-- END RESTORE ${label}`))
      expect(section).toContain('WITH want(tbl, pol, perm, rls) AS (VALUES')
      expect(section).toContain('(SELECT array_agg(x::text ORDER BY x::text COLLATE "C") FROM unnest(h.roles) x) IS DISTINCT FROM w.rls')
      expect(section).toContain("problems := problems || format('roles/permissive differ: public.%s.%s', r.tbl, r.pol)")
      expect(section).toContain("RAISE EXCEPTION 'rls batch restore " + label + ": %'")
      expect(section.match(/\bDECLARE\b/g)).toHaveLength(1)
      expect(section).toMatch(/\n\n  FOR r IN WITH want/)
    }
    expect(templateProblems(restore, 'restore.sql')).toEqual([])
    const b = sharedBatch()
    const f1 = renderFiles(b, planBatch(b, sharedDump, sharedBaseline), sharedDump) as Record<string, string>
    expect(f1['docs/runbooks/2026-10-13-rls-bt-restore.sql']).not.toContain('roles/permissive differ')
  })
})

describe('diffFunctionSets', () => {
  const f = (name: string, def = `CREATE FUNCTION public.${name}() …`) => ({ name, def })
  it('is empty for equal definitions, and ignores functions the batch does not name', () => {
    expect(diffFunctionSets([f('a'), f('z', 'x')], [f('a'), f('z', 'y')], ['a'])).toEqual([])
  })
  it('reports a changed definition and a function missing on either side', () => {
    expect(diffFunctionSets([f('a')], [f('a', 'changed')], ['a'])).toEqual(['function public.a'])
    expect(diffFunctionSets([f('a')], [], ['a'])).toEqual(['function public.a'])
    expect(diffFunctionSets([], [f('a')], ['a'])).toEqual(['function public.a'])
  })
  it('reports a named function that is absent from BOTH dumps (it was never compared)', () => {
    expect(diffFunctionSets([f('z')], [f('z')], ['a'])).toEqual(['function public.a: absent from the committed dump (and the fresh one)'])
  })
  it('compares overloads as a set', () => {
    expect(diffFunctionSets([f('a', '1'), f('a', '2')], [f('a', '2'), f('a', '1')], ['a'])).toEqual([])
    expect(diffFunctionSets([f('a', '1'), f('a', '2')], [f('a', '1')], ['a'])).toEqual(['function public.a'])
  })
})

describe('CLI --check-prod also compares function definitions', () => {
  const run = async (mutate: (d: any) => void) => {
    const d = JSON.parse(readFileSync('docs/rls/batches/b1.prod.json', 'utf8'))
    mutate(d)
    const dir = mkdtempSync(join(tmpdir(), 'cp-'))
    const file = join(dir, 'fresh.json')
    writeFileSync(file, JSON.stringify(d))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const code = await main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', `--check-prod=${file}`])
      return { code, err: err.mock.calls.map((c) => c.join(' ')).join('\n') }
    } finally { err.mockRestore(); log.mockRestore() }
  }
  it('refuses a changed function definition (policies equal)', async () => {
    const r = await run((d) => { d.functions.find((x: any) => x.name === 'is_admin_tier').def += '\n-- edited' })
    expect(r.code).toBe(1)
    expect(r.err).toContain('✗ prod changed since the committed dump: function public.is_admin_tier')
  })
  it('refuses a function missing from the fresh dump', async () => {
    const r = await run((d) => { d.functions = d.functions.filter((x: any) => x.name !== 'is_active_user') })
    expect(r.code).toBe(1)
    expect(r.err).toContain('✗ prod changed since the committed dump: function public.is_active_user')
  })
  it('exits 0 on an identical dump', async () => { expect((await run(() => {})).code).toBe(0) })
})

describe('main (usage errors)', () => {
  it('an unknown batch id is a usage error naming the missing file', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['nope', '--prod-json=x.json'])).resolves.toBe(2)
      expect(err.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('unknown batch nope: no scripts/rls-admin-tier/batches/nope.mjs')
    } finally { err.mockRestore() }
  })
  it('a bare --unit-state is a usage error; a missing stage file is a usage error naming the file (temp dir, nothing in docs/)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const dir = mkdtempSync(join(tmpdir(), 'us-'))
    try {
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--unit-state'])).resolves.toBe(2)
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--unit-state=docs/rls/batches/b1.prod.json', `--batches-dir=${dir}`])).resolves.toBe(2)
      expect(err.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(`${dir}/b1.baseline-before.json`)
      writeFileSync(join(dir, 'b1.baseline-before.json'), '{}')
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--unit-state=docs/rls/batches/b1.prod.json', `--batches-dir=${dir}`])).resolves.toBe(2)
      expect(err.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(`${dir}/b1.stage-b.json`)
    } finally { err.mockRestore() }
  })
  it('conflicting action flags are a usage error naming the conflict', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--check-prod=x.json', '--unit-state=y.json'])).resolves.toBe(2)
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--explain', '--write'])).resolves.toBe(2)
      const msg = err.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(msg).toContain('conflicting flags: --check-prod and --unit-state')
      expect(msg).toContain('conflicting flags: --explain and --write')
    } finally { err.mockRestore() }
  })
})

describe('main --print-sql (context tables)', () => {
  it('b2 lists the 3 context tables in the columns part but not in the policies part', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await expect(main(['b2', '--print-sql'])).resolves.toBe(0)
      const sql = log.mock.calls.map((c) => c.join(' ')).join('\n')
      const policies = sql.slice(sql.indexOf("'policies'"), sql.indexOf("'columns'"))
      const columns = sql.slice(sql.indexOf("'columns'"), sql.indexOf("'functions'"))
      for (const t of ['employees', 'sa_client_heads', 'dar_supervisor_coverage']) {
        expect(columns).toContain(`'${t}'`)
        expect(policies).not.toContain(`'${t}'`)
      }
      expect(columns).toContain("'profiles'")
      expect(policies).toContain("'detachments'")
    } finally { log.mockRestore() }
  })
})

// ---- --unit-state ----------------------------------------------------------------------------------------------------------
describe('policyStages / unitState (synthetic two-B-unit + one-A-unit batch)', () => {
  const mk = (table: string, name: string, using: string) => pol(table, name, 'SELECT', using)
  const admin = `(${MY} @> ARRAY['admin'::text])`
  const prod = {
    ...dump,
    columns: { ...dump.columns, t2: [{ name: 'id', type: 'uuid' }] },
    policies: [
      mk('t1', 't1: admin_read', admin), // B U1 + A1 (shared)
      mk('t1', 't1: write', `(${ACT} AND ${admin})`), // B U1 only
      mk('t1', 't1: untouched', `(${ACT} AND true)`), // on a B table, no unit touches it
      mk('t2', 't2: admin_read', admin), // B U2 + A1 (shared)
      mk('t2', 't2: write', `(${ACT} AND ${admin})`), // B U2 only
      mk('web', 'web_admin_select', '( SELECT is_admin() AS is_admin)'), // A1 only
    ],
  }
  const bl = { policies: ['t1|t1: admin_read', 't1|t1: write', 't2|t2: admin_read', 't2|t2: write'].map((k) => ({ schema: 'public', table: k.split('|')[0], name: k.split('|')[1], cmd: 'SELECT', kind: 'literal' })) }
  const b3 = {
    id: 'bs', title: 's', emit: 2, expectCount: 4, expectActive: 3, match: /^(t1|t2)$/, dumpDate: '2026-10-13', functions: [],
    units: [
      { label: 'U1', stamp: '1', slug: 'u1', tables: ['t1'] },
      { label: 'U2', stamp: '2', slug: 'u2', tables: ['t2'] },
      { label: 'A1', stamp: '3', slug: 'a1', tables: ['t1', 't2', 'web'], active: [{ table: 't1', name: 't1: admin_read' }, { table: 't2', name: 't2: admin_read' }, { table: 'web', name: 'web_admin_select' }] },
    ],
    overrides: {}, moves: {},
  }
  const plan = planBatch(b3, prod, bl)
  const withPolicies = (policies: unknown[]) => ({ ...prod, policies })
  // replace the dump's text of each policy a unit DDLs (apply) or restore it to the pre-batch text (restore)
  const applyUnits = (base: any[], labels: string[]) => labels.reduce((acc, l) => {
    const u = plan.units.find((x: any) => x.label === l)
    return acc.map((p: any) => u.ddl.find((d: any) => d.table === p.table && d.name === p.name) ?? p)
  }, base)
  const restoreUnits = (base: any[], labels: string[]) => labels.reduce((acc, l) => {
    const u = plan.units.find((x: any) => x.label === l)
    return acc.map((p: any) => u.before.find((d: any) => d.table === p.table && d.name === p.name) ?? p)
  }, base)
  const stages = { before: prod, b: withPolicies(applyUnits(prod.policies, ['U1', 'U2'])), a: withPolicies(applyUnits(prod.policies, ['U1', 'U2', 'A1'])) }
  const state = (policies: any[]) => {
    const r = unitState(plan, stages, withPolicies(policies))
    return { s: Object.fromEntries(r.units.map((u: any) => [u.label, u.state])), recover: r.recover, problems: r.problems }
  }

  it('the synthetic batch plans cleanly and A1 shares one policy with each B unit', () => {
    expect(plan.problems).toEqual([])
    expect(plan.units[2].ddl).toHaveLength(3)
    expect(plan.units[0].sharedWithActive[0].pairs).toHaveLength(1)
  })
  it('policyStages reads before / b / a / unknown per policy', () => {
    const fresh = withPolicies(applyUnits(prod.policies, ['U1']))
    const st = policyStages(plan, stages, fresh)
    expect(st.get('t1|t1: admin_read')).toBe('b')
    expect(st.get('t1|t1: write')).toBe('a') // untouched by A: b == a, reads a
    expect(st.get('t2|t2: admin_read')).toBe('before')
    expect(st.get('web|web_admin_select')).toBe('before') // A-only: before == b, reads before
  })
  it('nothing applied: every unit not applied (the untouched policy on a B table does not count), recover empty', () => {
    expect(state(prod.policies)).toEqual({ s: { U1: 'not applied', U2: 'not applied', A1: 'not applied' }, recover: [], problems: [] })
  })
  it('forward prefixes: U1; U1+U2; all three', () => {
    const one = state(applyUnits(prod.policies, ['U1']))
    expect(one.s).toEqual({ U1: 'applied', U2: 'not applied', A1: 'not applied' })
    expect(one.recover).toEqual(['U1']) // A1's shared policy sits at b: nothing of its own to undo
    expect(one.problems).toEqual([])
    const two = state(applyUnits(prod.policies, ['U1', 'U2']))
    expect(two.s).toEqual({ U1: 'applied', U2: 'applied', A1: 'not applied' })
    const all = state(applyUnits(prod.policies, ['U1', 'U2', 'A1']))
    expect(all.s).toEqual({ U1: 'applied', U2: 'applied', A1: 'applied' })
    expect(all.recover).toEqual(['A1', 'U2', 'U1'])
    expect(all.problems).toEqual([])
  })
  it('restore prefixes after all units: A1 restored, then U2, then U1', () => {
    const all = applyUnits(prod.policies, ['U1', 'U2', 'A1'])
    const r1 = state(restoreUnits(all, ['A1']))
    expect(r1.s).toEqual({ U1: 'partial', U2: 'partial', A1: 'not applied' }) // shared policies back at before, the rest still b
    expect(r1.recover).toEqual(['U2', 'U1'])
    expect(r1.problems).toEqual([])
    const r2 = state(restoreUnits(all, ['A1', 'U2']))
    expect(r2.s).toEqual({ U1: 'partial', U2: 'not applied', A1: 'not applied' })
    expect(r2.recover).toEqual(['U1'])
    const r3 = state(restoreUnits(all, ['A1', 'U2', 'U1']))
    expect(r3.s).toEqual({ U1: 'not applied', U2: 'not applied', A1: 'not applied' })
    expect(r3.recover).toEqual([])
    expect(r3.problems).toEqual([])
  })
  it('flags an A unit applied while a B unit it shares policies with is not applied (only A1 applied)', () => {
    const r = state(applyUnits(prod.policies, ['A1']))
    expect(r.s).toEqual({ U1: 'partial', U2: 'partial', A1: 'applied' })
    expect(r.recover).toEqual(['A1', 'U2', 'U1'])
    expect(r.problems.join('\n')).toMatch(/A1 is applied but U1 is partial/)
  })
  it('restoring a B unit out of order (U2 before A1) leaves A1 partial', () => {
    const r = state(restoreUnits(applyUnits(prod.policies, ['U1', 'U2', 'A1']), ['U2']))
    expect(r.s).toEqual({ U1: 'applied', U2: 'not applied', A1: 'partial' })
    expect(r.recover).toEqual(['A1', 'U1']) // A1 still has policies at a
  })
  it('an altered definition reads unknown: the unit is unknown, a problem is raised, and it stays on the recover list', () => {
    const bad = applyUnits(prod.policies, ['U1']).map((p: any) => (p.name === 't1: write' ? { ...p, using: `(${TIERQ} AND false)` } : p))
    const r = state(bad)
    expect(r.s.U1).toBe('unknown')
    expect(r.problems.join()).toMatch(/public\.t1\.t1: write matches no committed stage/)
    expect(r.recover).toContain('U1')
  })
  it('an A unit whose only non-b policy is unknown is still restorable: it is on the recover list and a problem is raised', () => {
    const bad = applyUnits(prod.policies, ['U1', 'U2']).map((p: any) => (p.name === 'web_admin_select' ? { ...p, using: '( SELECT false)' } : p))
    const r = state(bad)
    expect(r.s.A1).toBe('unknown')
    expect(r.problems.join()).toMatch(/A1: public\.web\.web_admin_select matches no committed stage/)
    expect(r.recover).toEqual(['A1', 'U2', 'U1'])
  })
  it('a changed role set is unknown too (exact definitions, not helper-name heuristics)', () => {
    const bad = applyUnits(prod.policies, ['U1']).map((p: any) => (p.name === 't1: admin_read' ? { ...p, roles: ['public'] } : p))
    expect(state(bad).s.U1).toBe('unknown')
  })
})

describe('unitState edges', () => {
  const admin = `(${MY} @> ARRAY['admin'::text])`
  const two = {
    ...dump, columns: { ...dump.columns, ta: [{ name: 'id', type: 'uuid' }], tb: [{ name: 'id', type: 'uuid' }] },
    policies: [pol('ta', 'p: admin', 'SELECT', admin), pol('tb', 'p: admin', 'SELECT', admin)], // same policy name on two tables
  }
  const bat = {
    id: 'bq', title: 'q', emit: 2, expectCount: 2, expectActive: 0, match: /^(ta|tb)$/, dumpDate: '2026-10-13', functions: [],
    units: [{ label: 'U1', stamp: '1', slug: 'u1', tables: ['ta'] }, { label: 'U2', stamp: '2', slug: 'u2', tables: ['tb'] }], overrides: {}, moves: {},
  }
  const blq = { policies: ['ta', 'tb'].map((t) => ({ schema: 'public', table: t, name: 'p: admin', cmd: 'SELECT', kind: 'literal' })) }
  const plan = planBatch(bat, two, blq)
  const after = (t: string) => plan.units.find((u: any) => u.tables[0] === t).ddl[0]
  const withP = (policies: unknown[]) => ({ ...two, policies })
  const stages = { before: two, b: withP([after('ta'), after('tb')]), a: withP([after('ta'), after('tb')]) }
  const run = (policies: unknown[]) => unitState(plan, stages, withP(policies))
  it('plans cleanly', () => expect(plan.problems).toEqual([]))
  it('the same policy name on two tables is classified independently', () => {
    const r = run([after('ta'), two.policies[1]])
    expect(r.units.map((u: any) => [u.label, u.state])).toEqual([['U1', 'applied'], ['U2', 'not applied']])
    expect(r.recover).toEqual(['U1'])
    expect(r.problems).toEqual([])
  })
  it('a policy absent from the fresh dump reads unknown, raises a problem and stays on the recover list', () => {
    const r = run([after('ta')]) // tb's policy was dropped
    expect(r.units.map((u: any) => [u.label, u.state])).toEqual([['U1', 'applied'], ['U2', 'unknown']])
    expect(r.problems.join()).toMatch(/U2: public\.tb\.p: admin matches no committed stage/)
    expect(r.recover).toContain('U2')
  })
})

// ---- --explain -------------------------------------------------------------------------------------------------------------
describe('explainPlan', () => {
  const kinds = {
    ...dump,
    columns: { ...dump.columns, tx: [{ name: 'id', type: 'uuid' }] },
    policies: [
      pol('tx', 'tx: myroles', 'SELECT', `(${ACT} AND (${MY} @> ARRAY['admin'::text]))`),
      pol('tx', 'tx: myroles-p', 'SELECT', `(${ACT} AND (( SELECT p.roles FROM profiles p WHERE (p.id = ${UID})) @> ARRAY['admin'::text]))`),
      pol('tx', 'tx: wrapped', 'SELECT', `(${ACT} AND ( SELECT (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ${UID}) AND (p.roles && ARRAY['admin'::text])))) AS "exists"))`),
      pol('tx', 'tx: bare', 'SELECT', `(${ACT} AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ${UID}) AND (p.roles @> ARRAY['admin'::text])))))`),
      pol('tx', 'tx: profiles', 'SELECT', `(${ACT} AND ((EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND (profiles.roles && ARRAY['admin'::text, 'supervisor'::text])))) OR (owner_id = ${UID})))`),
      pol('tx', 'tx: any', 'INSERT', null, `(${ACT} AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND ('admin'::text = ANY (profiles.roles))))))`, ['public']),
      pol('tx', 'tx: hand', 'SELECT', 'HAND-ORIGINAL'),
    ],
  }
  const eb = {
    id: 'bx', title: 'x', expectCount: 7, expectActive: 0, match: /^tx$/, dumpDate: '2026-10-13', functions: [],
    units: [{ label: 'U1', stamp: '1', slug: 'u1', tables: ['tx'] }],
    overrides: { 'tx|tx: hand': { using: `(${ACT} AND (${TIERQ} OR (owner_id = ${UID})))` } },
    moves: { 'tx|tx: any': { roles: ['authenticated'] } },
  }
  const ebl = { policies: kinds.policies.map((p) => ({ schema: 'public', table: 'tx', name: p.name, cmd: p.cmd, kind: 'literal' })) }
  it('one row per rewritten policy with rules, clauses, retained arms, A-gate and role move; then per-rule counts', () => {
    const plan = planBatch(eb, kinds, ebl)
    expect(plan.problems).toEqual([])
    const out = explainPlan(plan) as string
    const rows = out.split('\n').filter((l) => l.startsWith('| U1'))
    expect(rows).toHaveLength(7)
    const row = (n: string) => rows.find((r) => r.includes(n))!
    expect(row('tx: myroles ')).toContain('myroles [admin]')
    expect(row('tx: myroles-p')).toContain('myroles-p [admin]')
    expect(row('tx: wrapped')).toContain('exists-wrapped [admin]')
    expect(row('tx: bare')).toContain('exists-bare [admin]')
    expect(row('tx: profiles')).toContain('exists-profiles [admin, supervisor] → TIER OR supervisor')
    expect(row('tx: profiles')).toMatch(/\| 2 \| no \|/) // the supervisor arm of the mixed list + the owner_id arm
    expect(row('tx: any')).toContain('exists-profiles-any [admin]')
    expect(row('tx: any')).toMatch(/\| CHECK \|/)
    expect(row('tx: any')).toContain('public → authenticated')
    expect(row('tx: hand')).toContain('override')
    for (const r of ['myroles', 'myroles-p', 'exists-wrapped', 'exists-bare', 'exists-profiles', 'exists-profiles-any', 'override']) expect(out).toContain(`- ${r}: 1`)
    expect(out).toContain('Rewritten policies: 7')
  })
  it('B1 smoke: --explain on the committed dump prints 78 rows and exits 0', async () => {
    const chunks: string[] = []
    const w = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { chunks.push(String(s)); return true }) as never)
    try {
      await expect(main(['b1', '--prod-json=docs/rls/batches/b1.prod.json', '--baseline=docs/rls/batches/b1.baseline-before.json', '--explain'])).resolves.toBe(0)
    } finally { w.mockRestore() }
    const out = chunks.join('')
    expect(out.split('\n').filter((l) => /^\| U\d /.test(l))).toHaveLength(78)
  })
})

describe('B1 generated files are current (never hand-edited)', () => {
  it('regenerating from the committed dump reproduces every file byte for byte', () => {
    const prod = JSON.parse(readFileSync('docs/rls/batches/b1.prod.json', 'utf8'))
    const before = JSON.parse(readFileSync('docs/rls/batches/b1.baseline-before.json', 'utf8'))
    const plan = planBatch(b1, prod, before)
    expect(plan.problems).toEqual([])
    const files = renderFiles(b1, plan, prod) as Record<string, string>
    expect(Object.keys(files)).toHaveLength(8)
    for (const [file, text] of Object.entries(files)) expect(readFileSync(file, 'utf8')).toBe(text)
  })
})

describe('B2 generated files are current (never hand-edited)', () => {
  it('regenerating from the committed dump reproduces every file byte for byte', () => {
    const prod = JSON.parse(readFileSync('docs/rls/batches/b2.prod.json', 'utf8'))
    const before = JSON.parse(readFileSync('docs/rls/batches/b2.baseline-before.json', 'utf8'))
    const plan = planBatch(b2, prod, before)
    expect(plan.problems).toEqual([])
    expect(before.policies).toHaveLength(71)
    const files = renderFiles(b2, plan, prod) as Record<string, string>
    expect(Object.keys(files)).toHaveLength(9)
    for (const [file, text] of Object.entries(files)) expect(readFileSync(file, 'utf8')).toBe(text)
  })
})

describe('CLI --check-prod on the committed B2 dump', () => {
  it('exits 0 against itself (policies and the 8 named functions equal)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await expect(main(['b2', '--prod-json=docs/rls/batches/b2.prod.json', '--check-prod=docs/rls/batches/b2.prod.json'])).resolves.toBe(0)
      expect(log.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('on 35 tables and 8 functions')
    } finally { log.mockRestore() }
  })
})

describe('b2 stage dumps are consistent', () => {
  const read = (f: string) => JSON.parse(readFileSync(`docs/rls/batches/${f}.json`, 'utf8'))
  const prod = read('b2.prod')
  const stageB = read('b2.stage-b')
  const stageA = read('b2.stage-a')
  const before = read('b2.baseline-before')
  const tables = [...new Set(b2.units.flatMap((u: { tables: string[] }) => u.tables))] as string[]
  const plan = planBatch(b2, prod, before)
  const names = (rows: { table: string; name: string }[]) => rows.map((p) => `changed public.${p.table}.${p.name}`).sort()

  it('the plan is clean and the dumps cover the same tables', () => {
    expect(plan.problems).toEqual([])
    expect(tables).toHaveLength(35)
    for (const d of [stageB, stageA]) expect(d.policies.filter((p: { table: string }) => tables.includes(p.table))).toHaveLength(prod.policies.filter((p: { table: string }) => tables.includes(p.table)).length)
  })
  it('stage-b differs from prod on exactly the 71 rewritten policies', () => {
    expect(diffPolicySets(prod.policies, stageB.policies, tables)).toEqual(names(before.policies))
    expect(before.policies).toHaveLength(71)
  })
  it("stage-a differs from stage-b on exactly A2's 11 policies", () => {
    const a2 = b2.units.find((u: { label: string }) => u.label === 'A2')!.active as { table: string; name: string }[]
    expect(a2).toHaveLength(11)
    expect(diffPolicySets(stageB.policies, stageA.policies, tables)).toEqual(names(a2))
  })
  // Policies on B2's tables that a LATER migration changed on purpose; the snapshot is the current replay, so these are the
  // only ones allowed to differ from stage-a. Anything else that differs is drift.
  const ACTIVE_WRAP_CHANGES = [
    // 20261128090100_rls_inactive_sweep_b_policies.sql (#2069): wrapped in (SELECT public.is_active_user()) AND (...)
    'changed public.detachment_post_proposal_items.post_proposal_items_supervisor_select',
    'changed public.detachment_post_proposal_items.post_proposal_items_supervisor_write',
  ]
  const LINKED_READ_CHANGES = [
    // 20261214100000_rls_supervisor_linked_read.sql (#1590): the supervisor branch also accepts auth.uid() = ANY (e.linked_user_ids)
    'changed public.augmentation_reports.aug: read scoped',
    'changed public.guard_movement_reports.gmv: read scoped',
  ]
  const EDIT_RIGHT_CHANGES = [
    // 20270116100800_clients_write_policies_edit_right.sql (#2798): the admin-tier arm also requires (SELECT master_sheet_can_edit())
    'changed public.clients.clients: admin_delete',
    'changed public.clients.clients: admin_insert',
    'changed public.clients.clients: admin_update',
  ]
  const CLIENTS_EDIT_CHANGES = [
    // 20270328110200_supervisor_write_policies.sql: the admin-tier arm also requires (SELECT can_edit_admin_section('clients'))
    'changed public.detachment_supervisor_allowance.dsa: admin write',
    'changed public.detachment_supervisors.detachment_supervisors: admin_delete',
    'changed public.detachment_supervisors.detachment_supervisors: admin_insert',
    'changed public.detachment_supervisors.detachment_supervisors: admin_update',
  ]
  const ALLOWANCE_READ_CHANGES = [
    // 20270328100000_allowance_table_read_rules.sql: the read rule names the active account, the admin tier and the viewer's own rows
    'changed public.detachment_supervisor_allowance.dsa: authenticated read',
  ]
  const STAFF_READ_CHANGES = [
    // 20270406100000_staff_table_read_rules.sql: the read rules of these tables name the admin tier (temp_out_guards: or the sa role)
    'changed public.guard_slot_history.Authenticated users can read guard slot history',
    'changed public.roster_drafts.roster_drafts_select',
    'changed public.temp_out_guards.temp_out_read',
  ]
  // Policies a LATER migration ADDED on B2's tables (restrictive back-to-duty gates), each pinned to the cmd it creates below.
  // 20270115100300_gm_one_open_rbtd_per_guard.sql (#2609 PR 3a)
  const LATER_ADDED_POLICIES = [
    { name: 'gmv: rbtd insert on roster', cmd: 'INSERT' },
    { name: 'gmv: rbtd update needs deployment edit', cmd: 'UPDATE' },
    { name: 'gmv: rbtd delete needs deployment edit', cmd: 'DELETE' },
    // 20270118140100_gm_insert_on_roster.sql (#2838)
    { name: 'gmv: supervisor insert on roster', cmd: 'INSERT' },
    // 20270121130000_movement_write_containment.sql (#2900 PR 0)
    { name: 'gmv: admin update needs deployment edit', cmd: 'UPDATE' },
    { name: 'gmv: admin delete needs deployment edit', cmd: 'DELETE' },
    { name: 'gmv: admin insert needs deployment edit or narrowed shape', cmd: 'INSERT' },
  ]
  const LATER_ADDED = LATER_ADDED_POLICIES.map((p) => `only in second: public.guard_movement_reports.${p.name}`)
  // 20270131100000_gmta_session_insert_lockdown.sql (#3148): the session INSERT policy is dropped
  const LATER_REMOVED = ['only in first: public.guard_movement_transition_audit.gmta_admin_supervisor_insert']
  const LATER_CHANGES = [...ACTIVE_WRAP_CHANGES, ...LINKED_READ_CHANGES, ...EDIT_RIGHT_CHANGES, ...CLIENTS_EDIT_CHANGES, ...ALLOWANCE_READ_CHANGES, ...STAFF_READ_CHANGES, ...LATER_ADDED, ...LATER_REMOVED].sort()
  it('stage-a equals the committed policy snapshot on the 35 tables (the snapshot is the after-B2 replay), apart from the listed later changes', () => {
    const snap = JSON.parse(readFileSync('docs/rls/policies.snapshot.json', 'utf8'))
    expect(snap.policies.filter((p: { table: string }) => tables.includes(p.table))).toHaveLength(stageA.policies.filter((p: { table: string }) => tables.includes(p.table)).length + LATER_ADDED.length - LATER_REMOVED.length)
    // the removed policy is in stage-a and gone from the snapshot (a name-only list would let an unrelated removal through)
    const hasGmtaInsert = (rows: { table: string; name: string }[]) => rows.some((x) => x.table === 'guard_movement_transition_audit' && x.name === 'gmta_admin_supervisor_insert')
    expect(hasGmtaInsert(stageA.policies)).toBe(true)
    expect(hasGmtaInsert(snap.policies)).toBe(false)
    // each added policy exists in the snapshot and is the RESTRICTIVE policy for authenticated that the migration creates (a name-only list would let any policy through)
    for (const { name, cmd } of LATER_ADDED_POLICIES) {
      const s = snap.policies.find((x: { table: string; name: string }) => x.table === 'guard_movement_reports' && x.name === name)
      expect({ cmd: s?.cmd, permissive: s?.permissive, roles: s?.roles }).toEqual({ cmd, permissive: 'RESTRICTIVE', roles: ['authenticated'] })
    }
    expect(diffPolicySets(stageA.policies, snap.policies, tables)).toEqual(LATER_CHANGES)
    // and each later change is EXACTLY the active-user wrap of the stage-a text (a name-only list would let any edit through)
    type Pol = { table: string; name: string; cmd: string; permissive: string; roles: string[]; using: string | null; check: string | null }
    const wrap = (e: string | null) => (e === null ? null : `(( SELECT is_active_user() AS is_active_user) AND ${e})`)
    const parse = (id: string) => id.replace('changed public.', '').match(/^([^.]+)\.(.+)$/)!
    for (const id of ACTIVE_WRAP_CHANGES) {
      const [, table, name] = parse(id)
      const pick = (rows: Pol[]) => rows.find((x) => x.table === table && x.name === name)!
      const a = pick(stageA.policies), s = pick(snap.policies)
      expect({ cmd: s.cmd, permissive: s.permissive, roles: s.roles }).toEqual({ cmd: a.cmd, permissive: a.permissive, roles: a.roles })
      expect(s.using).toBe(wrap(a.using))
      expect(s.check).toBe(wrap(a.check))
    }
    // and each linked-read change is EXACTLY the stage-a text with the supervisor branch's `e.user_id = auth.uid()` widened by the linked_user_ids arm
    const userIdArm = '(e.user_id = ( SELECT auth.uid() AS uid))'
    const widenedArm = '((e.user_id = ( SELECT auth.uid() AS uid)) OR (( SELECT auth.uid() AS uid) = ANY (e.linked_user_ids)))'
    for (const id of LINKED_READ_CHANGES) {
      const [, table, name] = parse(id)
      const pick = (rows: Pol[]) => rows.find((x) => x.table === table && x.name === name)!
      const a = pick(stageA.policies), s = pick(snap.policies)
      expect({ cmd: s.cmd, permissive: s.permissive, roles: s.roles }).toEqual({ cmd: a.cmd, permissive: a.permissive, roles: a.roles })
      expect(a.using!.split(userIdArm)).toHaveLength(2) // exactly one arm to widen in the stage-a text
      expect(s.using).toBe(a.using!.replace(userIdArm, widenedArm))
      expect(s.check).toBe(a.check)
    }
    // and each edit-right change is EXACTLY the stage-a text with the edit-right arm added after the admin-tier arm
    const adminArm = '( SELECT is_admin_tier() AS is_admin_tier)'
    const editRightArm = `${adminArm} AND ( SELECT master_sheet_can_edit() AS master_sheet_can_edit)`
    const addEditRight = (e: string | null) => {
      if (e === null) return null
      expect(e.split(adminArm)).toHaveLength(2) // exactly one admin-tier arm in the stage-a text
      return e.replace(adminArm, editRightArm)
    }
    for (const id of EDIT_RIGHT_CHANGES) {
      const [, table, name] = parse(id)
      const pick = (rows: Pol[]) => rows.find((x) => x.table === table && x.name === name)!
      const a = pick(stageA.policies), s = pick(snap.policies)
      expect({ cmd: s.cmd, permissive: s.permissive, roles: s.roles }).toEqual({ cmd: a.cmd, permissive: a.permissive, roles: a.roles })
      expect(s.using).toBe(addEditRight(a.using))
      expect(s.check).toBe(addEditRight(a.check))
    }
    // and each Clients-edit change is EXACTLY the stage-a text with the Clients edit arm added after the admin-tier arm
    const clientsArm = `${adminArm} AND ( SELECT can_edit_admin_section('clients'::text) AS can_edit_admin_section)`
    const addClientsEdit = (e: string | null) => {
      if (e === null) return null
      expect(e.split(adminArm)).toHaveLength(2) // exactly one admin-tier arm in the stage-a text
      return e.replace(adminArm, clientsArm)
    }
    for (const id of CLIENTS_EDIT_CHANGES) {
      const [, table, name] = parse(id)
      const pick = (rows: Pol[]) => rows.find((x) => x.table === table && x.name === name)!
      const a = pick(stageA.policies), s = pick(snap.policies)
      expect({ cmd: s.cmd, permissive: s.permissive, roles: s.roles }).toEqual({ cmd: a.cmd, permissive: a.permissive, roles: a.roles })
      expect(s.using).toBe(addClientsEdit(a.using))
      expect(s.check).toBe(addClientsEdit(a.check))
    }
    // and the allowance read change is EXACTLY the text the migration writes, on the same cmd and roles
    for (const id of ALLOWANCE_READ_CHANGES) {
      const [, table, name] = parse(id)
      const pick = (rows: Pol[]) => rows.find((x) => x.table === table && x.name === name)!
      const a = pick(stageA.policies), s = pick(snap.policies)
      expect({ cmd: s.cmd, permissive: s.permissive, roles: s.roles }).toEqual({ cmd: a.cmd, permissive: a.permissive, roles: a.roles })
      expect(s.using).toBe(`(( SELECT is_active_user() AS is_active_user) AND (${adminArm} OR is_my_employee(employee_id)))`)
      expect(s.check).toBe(a.check)
    }
    // and each staff read change is EXACTLY the text the migration writes, on the same cmd and roles
    const tierRead = '(( SELECT is_active_user() AS is_active_user) AND ( SELECT is_admin_tier() AS is_admin_tier))'
    const saArm = '(( SELECT p.roles\n   FROM profiles p\n  WHERE (p.id = ( SELECT auth.uid() AS uid))) && ARRAY[\'sa\'::text])'
    for (const id of STAFF_READ_CHANGES) {
      const [, table, name] = parse(id)
      const pick = (rows: Pol[]) => rows.find((x) => x.table === table && x.name === name)!
      const a = pick(stageA.policies), s = pick(snap.policies)
      expect({ cmd: s.cmd, permissive: s.permissive, roles: s.roles }).toEqual({ cmd: a.cmd, permissive: a.permissive, roles: a.roles })
      expect(s.using).toBe(table === 'temp_out_guards'
        ? `(( SELECT is_active_user() AS is_active_user) AND (( SELECT is_admin_tier() AS is_admin_tier) OR ${saArm}))`
        : tierRead)
      expect(s.check).toBe(a.check)
    }
    // not vacuous: a one-policy edit to the snapshot is seen
    const edited = JSON.parse(JSON.stringify(snap))
    const p = edited.policies.find((x: { table: string; name: string }) => x.table === 'guard_requests' && x.name === 'scoped_read')
    p.using = p.using.replace('filing_supervisor_id', 'filing_supervisor_idx')
    expect(diffPolicySets(stageA.policies, edited.policies, tables)).toEqual([...LATER_CHANGES, 'changed public.guard_requests.scoped_read'].sort())
  })
  it('the stage dumps carry the same functions as prod (B2 changes no function body)', () => {
    expect(diffFunctionSets(prod.functions, stageB.functions, b2.functions)).toEqual([])
    expect(diffFunctionSets(prod.functions, stageA.functions, b2.functions)).toEqual([])
  })
  it('the CLI --unit-state reads the real stage files: exit 0 for each stage; exit 1 when one U4 policy is altered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b2us-'))
    const out: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')) })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const run = async (d: unknown, name: string) => {
      const file = join(dir, name)
      writeFileSync(file, JSON.stringify(d))
      out.length = 0
      const code = await main(['b2', '--prod-json=docs/rls/batches/b2.prod.json', `--unit-state=${file}`])
      return { code, text: out.join('\n') }
    }
    try {
      for (const [d, n] of [[prod, 'prod.json'], [stageB, 'b.json'], [stageA, 'a.json']] as const) expect((await run(d, n)).code).toBe(0)
      const altered = JSON.parse(JSON.stringify(stageB))
      const p = altered.policies.find((x: { table: string; name: string }) => x.table === 'guard_requests' && x.name === 'scoped_read')
      p.using = p.using.replace('filing_supervisor_id', 'filing_supervisor_idx')
      const r = await run(altered, 'altered.json')
      expect(r.code).toBe(1)
      expect(r.text).toContain('U4: unknown')
    } finally { log.mockRestore(); err.mockRestore() }
  })
  it('unitState: fresh = prod, stage-b, stage-a gives all not applied / only A2 not applied / all applied', () => {
    const stages = { before: prod, b: stageB, a: stageA }
    const s = (fresh: unknown) => {
      const r = unitState(plan, stages, fresh)
      return { s: Object.fromEntries(r.units.map((u: { label: string; state: string }) => [u.label, u.state])), recover: r.recover, problems: r.problems }
    }
    const labels = ['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'U7', 'A2']
    const all = (state: string) => Object.fromEntries(labels.map((l) => [l, state]))
    expect(s(prod)).toEqual({ s: all('not applied'), recover: [], problems: [] })
    expect(s(stageB)).toEqual({ s: { ...all('applied'), A2: 'not applied' }, recover: ['U5', 'U3', 'U2', 'U7', 'U6', 'U4', 'U1'], problems: [] })
    expect(s(stageA)).toEqual({ s: all('applied'), recover: ['A2', 'U5', 'U3', 'U2', 'U7', 'U6', 'U4', 'U1'], problems: [] })
  })
})
