// lib/dashboard/health/__tests__/load.test.ts
// getHealthCard(key): per-card, per-request memoized loader. Visible key computes once,
// a classification-hidden key is null (never computed), a rejected compute degrades to the
// card's unavailable fallback.

import { describe, it, expect, vi, beforeEach } from 'vitest'

// React's cache() only memoizes inside a server render; emulate its per-args memoization.
vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  cache: <A extends unknown[], R>(fn: (...args: A) => R) => {
    const memo = new Map<string, R>()
    return (...args: A): R => {
      const k = JSON.stringify(args)
      if (!memo.has(k)) memo.set(k, fn(...args))
      return memo.get(k) as R
    }
  },
}))

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  getAdminAccess: vi.fn(),
  canSeeClassification: vi.fn(),
  computeDonut: vi.fn(),
  computeUniforms: vi.fn(),
  computeTenure: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: mocks.getAdminAccess }))
vi.mock('@/lib/dashboard/rbac-visibility', () => ({ canSeeClassification: mocks.canSeeClassification }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-06-15' }))
vi.mock('../cards/donut', () => ({ computeDonut: mocks.computeDonut }))
vi.mock('../cards/tenure', () => ({ computeTenure: mocks.computeTenure }))
vi.mock('../cards/uniforms', () => ({ computeUniforms: mocks.computeUniforms }))
vi.mock('../cards/attrition', () => ({ computeAttrition: vi.fn() }))
vi.mock('../cards/hiring', () => ({ computeHiring: vi.fn() }))
vi.mock('../cards/manhour-trend', () => ({ computeManhourTrend: vi.fn() }))
vi.mock('../cards/idof-coverage-trend', () => ({ computeIdofCoverageTrend: vi.fn() }))
vi.mock('../cards/compliance-scorecard', () => ({ computeScorecard: vi.fn() }))
vi.mock('../cards/dar-flexible-pool-compute', () => ({ computeDarFlexiblePool: vi.fn() }))
vi.mock('../cards/recert-compliance', () => ({ computeRecertCompliance: vi.fn() }))

describe('getHealthCard', () => {
  beforeEach(() => {
    vi.resetModules()
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.createClient.mockResolvedValue({ tag: 'client' })
    mocks.getAdminAccess.mockResolvedValue({ roles: ['super_admin'], classifications: [] })
    mocks.canSeeClassification.mockReturnValue(true)
  })

  async function load() {
    return (await import('../load')).getHealthCard
  }

  it('computes a visible card once per request scope and passes client + today', async () => {
    const payload = { segments: [], activeTotal: 3, asOfMs: 1 }
    mocks.computeDonut.mockResolvedValue(payload)
    const getHealthCard = await load()

    const [a, b] = await Promise.all([getHealthCard('donut'), getHealthCard('donut')])

    expect(a).toBe(payload)
    expect(b).toBe(payload)
    expect(mocks.computeDonut).toHaveBeenCalledTimes(1)
    expect(mocks.computeDonut).toHaveBeenCalledWith({ supabase: { tag: 'client' }, today: '2026-06-15' })
  })

  it('computes only the requested card, not its siblings', async () => {
    mocks.computeDonut.mockResolvedValue({ segments: [], activeTotal: 0, asOfMs: 1 })
    const getHealthCard = await load()

    await getHealthCard('donut')

    expect(mocks.computeTenure).not.toHaveBeenCalled()
    expect(mocks.computeUniforms).not.toHaveBeenCalled()
  })

  it('returns null without computing when the viewer cannot see the classification', async () => {
    mocks.canSeeClassification.mockImplementation((_access: unknown, c: string) => c !== 'materials')
    const getHealthCard = await load()

    expect(await getHealthCard('uniforms')).toBeNull()
    expect(mocks.computeUniforms).not.toHaveBeenCalled()
    expect(mocks.canSeeClassification).toHaveBeenCalledWith(expect.anything(), 'materials')
  })

  it('degrades a rejected compute to the unavailable fallback', async () => {
    mocks.computeTenure.mockRejectedValue(new Error('boom'))
    const getHealthCard = await load()

    const res = await getHealthCard('tenure')

    expect(res).toMatchObject({ bands: [], total: 0, unavailable: true })
    expect(typeof res?.asOfMs).toBe('number')
  })
})
