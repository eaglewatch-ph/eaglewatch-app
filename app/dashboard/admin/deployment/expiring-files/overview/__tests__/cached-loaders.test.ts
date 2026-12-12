import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  getCommittedBatches: vi.fn(async () => []),
  loadExpiredHistory: vi.fn(async () => null),
  loadDueByMonth: vi.fn(async () => null),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201TypeMap: async () => new Map(), getDoc201EventTypeMap: async () => new Map() }))
vi.mock('../queries', () => ({
  getCommittedBatchesResult: async (...a: unknown[]) => ({ batches: await (h.getCommittedBatches as (...x: unknown[]) => Promise<unknown[]>)(...a), failed: false }),
  getTypeIdByKey: async () => ({}),
  loadExpiringStrip: async () => ({}),
  loadDueByMonth: h.loadDueByMonth,
  loadExpiredHistory: h.loadExpiredHistory,
}))

import { getCommittedBatchesCached, loadDueByMonthCached, loadExpiredHistoryCached } from '../cached-loaders'

// NOTE: React's request cache only memoizes inside an RSC render; under Vitest `cache()` is a pass-through, so
// "called twice -> one underlying call" cannot be asserted here. This checks the wiring (primitive args, fixed horizon).
describe('cached-loaders', () => {
  it('delegates to the underlying loaders with primitive arguments', async () => {
    await loadExpiredHistoryCached('2026-11-05', 'det-1')
    expect(h.loadExpiredHistory).toHaveBeenCalledWith('2026-11-05', 'det-1')
    await loadDueByMonthCached('2026-11-05')
    expect(h.loadDueByMonth).toHaveBeenCalledWith('2026-11-05', 12)
    await getCommittedBatchesCached()
    expect(h.getCommittedBatches).toHaveBeenCalledWith(12)
  })

})
