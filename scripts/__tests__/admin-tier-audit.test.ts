// scripts/__tests__/admin-tier-audit.test.ts
import { describe, it, expect } from 'vitest'
import { legacyPolicies, unwrappedPolicies, ratchet, tagLegacy, censusProblems, classifierCanary, blindProdRead, FUNCTIONS_FLOOR } from '../audit-rls-admin-tier.mjs'

const pol = (name: string, using: string, check: string | null = null) => ({ schema: 'public', table: 't', name, cmd: 'SELECT', using, check })
const fns = [
  { name: 'is_admin', body: 'SELECT public.is_admin_tier()' },
  { name: 'old_gate', body: `select exists (select 1 from profiles where roles @> array['admin'])` },
]

describe('legacyPolicies', () => {
  it('finds literal and via-function legacy, passes the tier', () => {
    const got = legacyPolicies([
      pol('lit', `(SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text]`),
      pol('via', `( SELECT old_gate() AS old_gate)`),
      pol('ok', `( SELECT is_admin() AS is_admin)`),
      pol('bare', `is_admin_tier()`),
      pol('split', `(roles && ARRAY['admin'::text, 'super_admin'::text, 'department_manager'::text])`, `(roles @> ARRAY['admin'::text])`),
      // the deparsed '= ANY' triplet (3 prod policies): legacy since owner 2026-10-09, so it is in the baseline
      pol('triplet', `(('admin'::text = ANY (p.roles)) OR ('super_admin'::text = ANY (p.roles)) OR ('department_manager'::text = ANY (p.roles)))`),
      pol('superset', `(roles && ARRAY['admin'::text, 'super_admin'::text, 'department_manager'::text, 'sa'::text])`),
    ], fns)
    expect(got.map((p: { name: string }) => p.name)).toEqual(['lit', 'split', 'triplet', 'via'])
    expect(got.find((p: { name: string }) => p.name === 'split')!.reasons[0]).toMatch(/^WITH CHECK/)
  })
})

describe('unwrappedPolicies', () => {
  it('flags a bare call even on a policy whose identity is in the baseline', () => {
    // 'lit' is a baseline identity; rewriting it to a BARE helper call leaves the ratchet quiet
    // (no longer legacy) but must still fail here.
    const policies = [pol('lit', `is_admin_tier()`), pol('ok', `( SELECT is_admin_tier() AS is_admin_tier)`)]
    expect(legacyPolicies(policies, fns)).toEqual([])
    expect(unwrappedPolicies(policies).map((p: { name: string }) => p.name)).toEqual(['lit'])
  })
})

describe('ratchet', () => {
  const key = { schema: 'public', table: 't', cmd: 'SELECT' }
  const baseline = { policies: [{ ...key, name: 'lit' }, { ...key, name: 'gone' }, { ...key, name: 'photos', prod_only: true, reason: 'prod-only policy' }] }
  it('replay: new identity and stale non-prod-only entries fail', () => {
    const r = ratchet([{ ...key, name: 'lit', reasons: [] }, { ...key, name: 'new', reasons: [] }], baseline, 'replay')
    expect(r.added.map((p: { name: string }) => p.name)).toEqual(['new'])
    expect(r.stale.map((p: { name: string }) => p.name)).toEqual(['gone'])
  })
  it('prod: a same-name policy with a different cmd is a NEW identity', () => {
    const r = ratchet([{ ...key, cmd: 'UPDATE', name: 'lit', reasons: [] }], baseline, 'prod')
    expect(r.added.map((p: { name: string; cmd: string }) => `${p.name}/${p.cmd}`)).toEqual(['lit/UPDATE'])
  })
})

describe('via-function chains (2 hops)', () => {
  const chain = [
    { name: 'gate', body: `select exists (select 1 from profiles where roles @> array['admin'])` },
    { name: 'wrap', body: 'SELECT public.gate()' },
  ]
  it('reports the function the policy calls, through a wrapper', () => {
    const got = legacyPolicies([pol('two_hop', '( SELECT wrap() AS wrap)')], chain)
    expect(got).toHaveLength(1)
    expect(got[0].reasons).toEqual([expect.stringMatching(/^USING calls wrap\(\), whose body checks 'admin' without the tier/)])
  })
})

describe('tagLegacy (real classifier output)', () => {
  const lit = pol('lit', `(SELECT roles FROM profiles WHERE id = (SELECT auth.uid())) @> ARRAY['admin'::text]`)
  const via = pol('via', '( SELECT old_gate() AS old_gate)')
  const mixed = pol('mixed', lit.using, '( SELECT old_gate() AS old_gate)')
  const tagged = Object.fromEntries(legacyPolicies([lit, via, mixed], fns).map((p: { name: string }) => [p.name, tagLegacy(p as never)]))
  it('literal has no via', () => {
    expect(tagged.lit.kind).toBe('literal')
    expect(tagged.lit).not.toHaveProperty('via')
    expect(tagged.lit).not.toHaveProperty('reasons')
  })
  it('via-function lists the called functions', () => {
    expect(tagged.via.kind).toBe('via-function')
    expect(tagged.via.via).toEqual(['old_gate'])
  })
  it('mixed is literal and still lists via', () => {
    expect(tagged.mixed.kind).toBe('literal')
    expect(tagged.mixed.via).toEqual(['old_gate'])
  })
})

describe('blind-read guards', () => {
  const entry = (name: string, extra = {}) => ({ schema: 'public', table: 't', cmd: 'SELECT', name, ...extra })
  const baseline = { policies: [...Array.from({ length: 10 }, (_, i) => entry('p' + i)), entry('photos', { prod_only: true })] }
  it('a few stale entries are only a warning-level event', () => {
    expect(blindProdRead(baseline.policies.slice(0, 2), baseline)).toBeNull()
  })
  it('mass stale (classifier or read blind) fails, empty legacy included', () => {
    expect(blindProdRead(baseline.policies.slice(0, 5), baseline)).toMatch(/looks blind/)
    const r = ratchet([], baseline, 'prod')
    expect(r.stale).toHaveLength(11)
    expect(blindProdRead(r.stale, baseline)).toMatch(/looks blind/)
  })
  it('the stale count in the message leaves out prod-only entries, as the live denominator does (M11)', () => {
    const r = ratchet([], baseline, 'prod')
    expect(r.stale).toHaveLength(11) // 10 repo entries + the prod-only one
    expect(blindProdRead(r.stale, baseline)).toMatch(/^10 of 10 baseline entries look stale/)
  })
  it('a prod-only stale entry does not count toward the blind-read trip (no "0 of N" message)', () => {
    const prodOnly = baseline.policies[10]
    // 1 live + prod-only: 2 stale of 11 would trip on the raw count, but only 1 of 10 live entries is stale
    expect(blindProdRead([prodOnly, baseline.policies[0]], baseline)).toBeNull()
    // prod-only alone: raw count 1*2 >= 1 live entry would trip and print "0 of 1"
    const tiny = { policies: [entry('only'), entry('photos', { prod_only: true })] }
    expect(blindProdRead([tiny.policies[1]], tiny)).toBeNull()
    // the real trip is unaffected: 5 of 10 live stale still fails, with a non-zero count
    expect(blindProdRead([prodOnly, ...baseline.policies.slice(0, 5)], baseline)).toMatch(/^5 of 10 baseline entries look stale/)
  })
  it('the classifier canary holds', () => {
    expect(classifierCanary()).toBeNull()
  })
  it('census floors apply to policies, helpers and functions', () => {
    const policies = Array.from({ length: 400 }, (_, i) => ({ name: 'p' + i }))
    const helpers = Array.from({ length: 4 }, () => ({ found: true }))
    const functions = [{ name: 'is_admin_tier' }, ...Array.from({ length: FUNCTIONS_FLOOR - 1 }, (_, i) => ({ name: 'f' + i }))]
    expect(censusProblems({ policies, helpers, functions } as never)).toEqual([])
    expect(censusProblems({ policies, helpers, functions: functions.slice(0, 50) } as never)[0]).toMatch(/via-function trace is blind/)
    expect(censusProblems({ policies, helpers, functions: functions.slice(1) } as never)[0]).toMatch(/no is_admin_tier/)
    expect(censusProblems({ policies: policies.slice(1), helpers, functions } as never)[0]).toMatch(/policies/)
  })
})
