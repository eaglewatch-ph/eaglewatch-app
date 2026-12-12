import { describe, it, expect, vi, beforeEach } from 'vitest'
const s: Record<string, unknown> = {}
const rateGate = vi.hoisted(() => vi.fn())
vi.mock('../active', () => ({ assertActiveAccount: vi.fn(async () => (s.active ?? { ok: true, userId: 'u1' })) }))
vi.mock('../settings', () => ({ getGrammarModes: vi.fn(async () => (s.modes ?? {})) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => (s.access ?? { isSuperAdmin: false })) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: rateGate }))
import { getFilingStepKinds } from '../filing-kinds'

const allOff = { ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
beforeEach(() => { for (const k of Object.keys(s)) delete s[k]; rateGate.mockReset() })

describe('getFilingStepKinds', () => {
  it('an inactive or signed-out account gets nothing (and the modes are never read for them)', async () => {
    s.active = { ok: false, error: 'Your account is not active.' }
    s.modes = { ...allOff, ci_filing: 'on' }
    expect(await getFilingStepKinds()).toEqual([])
  })
  it('Off ⇒ nothing; On ⇒ everyone; Pilot ⇒ super admins only (same rule as checkFilingGrammar)', async () => {
    s.modes = { ...allOff, ci_filing: 'on', inspection_filing: 'pilot', dar_filing: 'pilot' }
    expect(await getFilingStepKinds()).toEqual(['ci'])
    s.access = { isSuperAdmin: true }
    expect(await getFilingStepKinds()).toEqual(['ci', 'inspection', 'dar'])
  })
  it('a missing access snapshot is treated as not a super admin', async () => {
    s.modes = { ...allOff, ias_filing: 'pilot' }
    s.access = null
    expect(await getFilingStepKinds()).toEqual([])
  })
  it('NEVER spends the ai_grammar_filing rate limit', async () => {
    s.modes = { ...allOff, ci_filing: 'on' }
    await getFilingStepKinds()
    expect(rateGate).not.toHaveBeenCalled()
  })
})
