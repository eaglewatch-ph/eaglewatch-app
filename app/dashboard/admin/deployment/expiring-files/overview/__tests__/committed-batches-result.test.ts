import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ client: {} as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))

import { getCommittedBatchesResult, loadMovementSummary } from '../queries'

// .from().select().eq().order().limit() resolves to the { data, error } pair.
function fakeClient(result: { data: unknown; error: unknown }) {
  const q: any = {
    select: () => q,
    eq: () => q,
    order: () => q,
    limit: async () => result,
  }
  return { from: () => q }
}

afterEach(() => vi.restoreAllMocks())

// Catches: a database error returning failed:false, which would make the Movement summary say "fewer than two imports"
// about a read that actually failed.
describe('getCommittedBatchesResult', () => {
  it('returns no batches and failed:true when the read errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.client = fakeClient({ data: null, error: { message: 'boom' } })
    expect(await getCommittedBatchesResult(2)).toEqual({ batches: [], failed: true })
  })

  it('returns no batches and failed:false when the read succeeds with no committed import', async () => {
    h.client = fakeClient({ data: [], error: null })
    expect(await getCommittedBatchesResult(2)).toEqual({ batches: [], failed: false })
  })
})

// Catches: a stored "could not be counted" total turned back into 0 on the way to the Movement summary and its PDF (#829).
describe('loadMovementSummary', () => {
  it('compares nothing when a batch stored a null total', async () => {
    const q: any = { select: () => q, eq: () => q, not: () => q, order: () => q, range: async () => ({ data: [], error: null }) }
    h.client = { from: () => q }
    const batch = (id: string, total: number | null) => ({ id, importedAt: '2026-07-01T02:00:00.000Z', fileDate: '2026-07-01', stats: { totalExpiredActiveScope: total } })
    const res = await loadMovementSummary([batch('b2', null), batch('b1', 800)])
    expect(res!.summary).toMatchObject({ prevTotal: 800, currentTotal: null, netChange: null, leftScope: null, reconciliation: [] })
  })
})
