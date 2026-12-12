import { describe, it, expect, vi, beforeEach } from 'vitest'

// React's cache() memoizes per request only inside a Server Component render. Stand in for one render scope with a
// first-argument memoizer so the test proves the WIRING: both cards' calls for the same `today` reach the loader once.
const { loader, createClient } = vi.hoisted(() => ({
  loader: vi.fn(async (_db: unknown, today: string) => new Map([[today, { name: 'M' }]])),
  createClient: vi.fn(async () => ({ db: true })),
}))
vi.mock('server-only', () => ({}))
vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  cache: <A, R>(fn: (a: A) => R) => {
    const memo = new Map<A, R>()
    return (a: A) => { if (!memo.has(a)) memo.set(a, fn(a)); return memo.get(a) as R }
  },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/detachments/effective-required-today', () => ({ loadPooledCoverageAll: loader }))

import { getRequestPooledCoverageAll } from '../pooled-coverage-request'

describe('getRequestPooledCoverageAll', () => {
  beforeEach(() => { loader.mockClear(); createClient.mockClear() })

  it('two calls for the same day in one render scope load once (both dashboard cards share it)', async () => {
    const [a, b] = await Promise.all([getRequestPooledCoverageAll('2026-10-12'), getRequestPooledCoverageAll('2026-10-12')])
    expect(a).toBe(b)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(createClient).toHaveBeenCalledTimes(1)
    expect(loader).toHaveBeenCalledWith({ db: true }, '2026-10-12')
  })

  it('a different day is a different load', async () => {
    await getRequestPooledCoverageAll('2026-10-13')
    await getRequestPooledCoverageAll('2026-10-14')
    expect(loader).toHaveBeenCalledTimes(2)
  })
})
