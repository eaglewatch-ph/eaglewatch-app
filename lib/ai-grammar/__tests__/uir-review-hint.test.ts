import { describe, it, expect, vi, beforeEach } from 'vitest'

const getGrammarModes = vi.fn()
const getAdminAccess = vi.fn()
vi.mock('@/lib/ai-grammar/settings', () => ({ getGrammarModes: (...a: unknown[]) => getGrammarModes(...a) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: (...a: unknown[]) => getAdminAccess(...a) }))

import { uirAiRatesHint } from '../uir-review-hint'

const MODES = { ci_review: 'off', uir_review: 'on', ci_filing: 'off', uir_filing: 'off', ias_filing: 'off', inspection_filing: 'off', dar_filing: 'off' }
beforeEach(() => {
  vi.clearAllMocks()
  getGrammarModes.mockResolvedValue(MODES)
  getAdminAccess.mockResolvedValue({ isSuperAdmin: false })
})

describe('uirAiRatesHint', () => {
  it('false while both UIR switches are Off', async () => {
    expect(await uirAiRatesHint()).toBe(true)                        // uir_review on in MODES
    getGrammarModes.mockResolvedValue({ ...MODES, uir_review: 'off' })
    expect(await uirAiRatesHint()).toBe(false)
  })
  it('true when either is Pilot or On (rates exist once checks ran)', async () => {
    getGrammarModes.mockResolvedValue({ ...MODES, uir_review: 'off', uir_filing: 'pilot' })
    expect(await uirAiRatesHint()).toBe(true)
  })
  it('false (no throw) when the settings read fails', async () => {
    getGrammarModes.mockRejectedValue(new Error('boom'))
    await expect(uirAiRatesHint()).resolves.toBe(false)
  })
})
