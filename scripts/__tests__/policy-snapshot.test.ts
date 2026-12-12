import { describe, it, expect } from 'vitest'
import { diffPolicies, formatDiff, applyKnownDrift, serializeSnapshot, parseSnapshot, policyKey } from '../lib/policy-snapshot.mjs'

const p = (over = {}) => ({ schema: 'public', table: 't', name: 'r', cmd: 'SELECT', permissive: 'PERMISSIVE', roles: ['authenticated'], using: '(SELECT is_admin_tier())', check: null, ...over })

describe('diffPolicies', () => {
  it('reports added, removed and the exact field that changed', () => {
    const d = diffPolicies([p(), p({ name: 'gone' })], [p({ using: '(false)' }), p({ name: 'new' })])
    expect(d.added.map(policyKey)).toEqual(['public.t|new'])
    expect(d.removed.map(policyKey)).toEqual(['public.t|gone'])
    expect(d.changed).toEqual([{ key: 'public.t|r', fields: [{ field: 'using', from: '(SELECT is_admin_tier())', to: '(false)' }] }])
    expect(formatDiff(d)).toMatch(/~ public\.t \| r\n\s+using: \(SELECT is_admin_tier\(\)\)\n\s+→ \(false\)/)
  })
  it('treats role order as irrelevant (roles are sorted at read time)', () => {
    expect(diffPolicies([p({ roles: ['authenticated', 'anon'] })], [p({ roles: ['anon', 'authenticated'] })]).changed).toEqual([])
  })
})

describe('formatDiff', () => {
  it('shows roles and permissiveness of an ADDED policy', () => {
    const text = formatDiff(diffPolicies([], [p({ name: 'wide', roles: ['anon', 'authenticated'], permissive: 'RESTRICTIVE' })]))
    expect(text).toMatch(/\+ public\.t \| wide/)
    expect(text).toMatch(/RESTRICTIVE/)
    expect(text).toMatch(/roles: anon,authenticated/)
  })
})

describe('applyKnownDrift', () => {
  const accepted = p({ name: 'prod_only', using: "(owner_id = ( SELECT auth.uid() AS uid))" })
  const entries = [{ schema: 'public', table: 't', name: 'prod_only', kind: 'prod-only', reason: 'created in SQL editor 2026-05', prod: accepted }]
  it('drops an explained difference while prod still matches the accepted definition', () => {
    const r = applyKnownDrift(diffPolicies([], [accepted]), entries, [accepted], [])
    expect(r.remaining.added).toEqual([])
    expect(r.mismatched).toEqual([])
  })
  it('FAILS when the accepted prod-only policy is later widened (USING (true))', () => {
    const widened = { ...accepted, using: 'true' }
    const r = applyKnownDrift(diffPolicies([], [widened]), entries, [widened], [])
    expect(r.remaining.added.map(policyKey)).toEqual(['public.t|prod_only'])
    expect(r.mismatched[0]).toMatch(/using/)
  })
  it.each([['roles', { roles: ['anon', 'authenticated'] }], ['cmd', { cmd: 'ALL' }], ['permissive', { permissive: 'RESTRICTIVE' }]])(
    'FAILS when %s changes', (_f, patch) => {
      const changed = { ...accepted, ...patch }
      expect(applyKnownDrift(diffPolicies([], [changed]), entries, [changed], []).remaining.added).toHaveLength(1)
    })
  it('a "differs" entry pins both sides', () => {
    const repl = p({ name: 'd', using: '(a)' })
    const prod = p({ name: 'd', using: '(b)' })
    const e = [{ schema: 'public', table: 't', name: 'd', kind: 'differs', reason: 'x', prod, replay: repl }]
    expect(applyKnownDrift(diffPolicies([repl], [prod]), e, [prod], [repl]).remaining.changed).toEqual([])
    const prod2 = { ...prod, using: '(c)' }
    expect(applyKnownDrift(diffPolicies([repl], [prod2]), e, [prod2], [repl]).remaining.changed).toHaveLength(1)
  })
  it('a "differs" entry also reds when the REPLAY side changes', () => {
    const repl = p({ name: 'd', using: '(a)' })
    const prod = p({ name: 'd', using: '(b)' })
    const e = [{ schema: 'public', table: 't', name: 'd', kind: 'differs', reason: 'x', prod, replay: repl }]
    const repl2 = { ...repl, using: '(z)' }
    const r = applyKnownDrift(diffPolicies([repl2], [prod]), e, [prod], [repl2])
    expect(r.remaining.changed).toHaveLength(1)
    expect(r.mismatched).toHaveLength(1)
  })
  it('a "replay-only" entry suppresses while prod lacks it and the replay matches, and reds otherwise', () => {
    const repl = p({ name: 'ro' })
    const e = [{ schema: 'public', table: 't', name: 'ro', kind: 'replay-only', reason: 'x', replay: repl }]
    expect(applyKnownDrift(diffPolicies([repl], []), e, [], [repl]).remaining.removed).toEqual([])
    const repl2 = { ...repl, using: '(false)' }
    expect(applyKnownDrift(diffPolicies([repl2], []), e, [], [repl2]).remaining.removed).toHaveLength(1)
    // prod gained the policy: the replay-only entry no longer applies and goes stale
    const r = applyKnownDrift(diffPolicies([repl], [repl]), e, [repl], [repl])
    expect(r.stale.map((x: { name: string }) => x.name)).toEqual(['ro'])
  })
  it('reports stale entries and refuses entries without a reason or without the pinned definition', () => {
    expect(applyKnownDrift(diffPolicies([], []), entries, [], []).stale.map((e: { name: string }) => e.name)).toEqual(['prod_only'])
    expect(() => applyKnownDrift(diffPolicies([], []), [{ ...entries[0], reason: '' }], [], [])).toThrow(/reason/)
    expect(() => applyKnownDrift(diffPolicies([], []), [{ ...entries[0], prod: undefined }], [], [])).toThrow(/prod definition/)
  })
})

describe('serializeSnapshot', () => {
  it('round-trips with a stable order and a trailing newline', () => {
    const text = serializeSnapshot([p({ name: 'b' }), p({ name: 'a' })])
    expect(text.endsWith('\n')).toBe(true)
    expect(parseSnapshot(text).map((x) => x.name)).toEqual(['a', 'b'])
  })
})
