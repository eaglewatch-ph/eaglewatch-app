import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadMock = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader', () => ({
  loadManhourDeviationData: (...args: unknown[]) => loadMock(...args),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))

import { manhoursRule } from '../manhours'

const block = (over: Record<string, unknown>) => ({
  id: 'd1', name: 'Store 1',
  dsAuthHrs: 0, dsActualHrs: 0, nsAuthHrs: 0, nsActualHrs: 0,
  ...over,
})

async function run(blocks: unknown[]) {
  loadMock.mockResolvedValueOnce({ blocks })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return manhoursRule.compute({ supabase: {} } as any)
}

describe('manhoursRule — judged against permanent + temporary', () => {
  beforeEach(() => loadMock.mockReset())

  it('an approved augmentation worked in full is NOT off budget', async () => {
    const r = await run([block({ dsAuthHrs: 100, dsTempHrs: 36, dsActualHrs: 136 })])
    expect(r.count).toBe(0)
  })

  it('hours worked against a permanent line temporarily reduced to zero alarm outright', async () => {
    const r = await run([block({ dsAuthHrs: 100, dsTempHrs: -100, dsActualHrs: 20 })])
    expect(r.count).toBe(1)
    expect(r.items[0].severity).toBe('danger')
    expect(r.items[0].subText).toContain('0h authorized')
  })

  it('reduced to zero with nothing worked is healthy', async () => {
    const r = await run([block({ dsAuthHrs: 100, dsTempHrs: -100, dsActualHrs: 0 })])
    expect(r.count).toBe(0)
  })

  it('no IDOF at all stays out of this rule (unchanged behaviour)', async () => {
    const r = await run([block({ dsActualHrs: 40 })])
    expect(r.count).toBe(0)
  })
})
