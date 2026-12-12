import { describe, it, expect, vi } from 'vitest'

// PostgREST answers at most 1,000 rows a request. A rolling window with more claimed dates or filed cases than that
// must still be read in full, or a guard's already-charged dates are listed again and Recently filed is short.

const m = vi.hoisted(() => ({ rows: [] as { id: string }[], status: 200 }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {}
      for (const k of ['select', 'gte', 'order']) chain[k] = () => chain
      chain.range = async (from: number, to: number) => ({
        data: m.status === 0 ? null : m.rows.slice(from, to + 1),
        error: null,
        status: m.status,
      })
      return chain
    },
  }),
}))

import { getClaimedMovementIds, getRecentArrivalEscalations } from '@/lib/deployment-soundoff/escalations'

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, movement_id: `m${i}` }))

describe('arrival escalations reads', () => {
  it('getClaimedMovementIds returns every claimed date past the first 1,000', async () => {
    m.status = 200
    m.rows = rows(1001)
    expect((await getClaimedMovementIds('2026-11-01')).size).toBe(1001)
  })

  it('getRecentArrivalEscalations returns every filed case past the first 1,000', async () => {
    m.status = 200
    m.rows = rows(1001)
    expect(await getRecentArrivalEscalations(null, '2026-11-01')).toHaveLength(1001)
  })

  it('both throw when the request never reached the server (status 0), never an empty result', async () => {
    m.status = 0
    await expect(getClaimedMovementIds('2026-11-01')).rejects.toThrow()
    await expect(getRecentArrivalEscalations(null, '2026-11-01')).rejects.toThrow()
  })
})
