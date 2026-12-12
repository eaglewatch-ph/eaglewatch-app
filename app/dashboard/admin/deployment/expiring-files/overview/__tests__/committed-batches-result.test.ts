import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ client: {} as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))

import { getCommittedBatchesResult } from '../queries'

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
