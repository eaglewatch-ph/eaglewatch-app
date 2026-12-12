// lib/sa-scope/__tests__/head.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
import { createClient } from '@/lib/supabase/server'
import { getHeadClientIds, loadHeadClientIds, loadHeadDetachmentIds, loadHeadStores } from '../head'

function rpcClient(result: { data: unknown; error: unknown }) {
  return { rpc: vi.fn().mockResolvedValue(result) }
}
// Minimal PostgREST chain: from(t).select(..).in(col, vals) → resolves per table+column.
// The builder returned by .in() is thenable (awaited directly by the plain readers) AND
// supports .order()/.range() (what fetchAllRows calls per page; range() slices like PostgREST does).
function tableClient(rows: Record<string, { data: unknown; error: unknown }>) {
  const calls: Array<{ table: string; col: string; vals: string[] }> = []
  const ranges: Array<{ table: string; col: string; from: number; to: number }> = []
  return {
    calls,
    ranges,
    from: (table: string) => ({
      select: () => ({
        in: (col: string, vals: string[]) => {
          calls.push({ table, col, vals })
          const result = rows[`${table}.${col}`] ?? { data: [], error: null }
          const builder = {
            order: () => builder,
            range: (from: number, to: number) => {
              ranges.push({ table, col, from, to })
              const r = result as { data: unknown; error: unknown }
              return Promise.resolve(Array.isArray(r.data) ? { ...r, data: r.data.slice(from, to + 1) } : r)
            },
            // an un-ranged read gets at most 1,000 rows, as PostgREST caps it server-side
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
              Promise.resolve(Array.isArray(result.data) ? { ...result, data: result.data.slice(0, 1000) } : result).then(res, rej),
          }
          return builder
        },
      }),
    }),
  }
}

describe('loadHeadClientIds', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear() })
  it('returns the RPC rows', async () => {
    expect(await loadHeadClientIds(rpcClient({ data: ['c1'], error: null }))).toEqual(['c1'])
  })
  it('never widens on error: RPC error → []', async () => {
    expect(await loadHeadClientIds(rpcClient({ data: null, error: { message: 'boom' } }))).toEqual([])
    expect(console.warn).toHaveBeenCalled()
  })
  it('a thrown RPC → []', async () => {
    expect(await loadHeadClientIds({ rpc: vi.fn().mockRejectedValue(new Error('net')) })).toEqual([])
  })
})

describe('getHeadClientIds (zero-arg, request-cached)', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear() })
  it('createClient() throwing → [] with a [head-sa] warn, never a rejection', async () => {
    vi.mocked(createClient).mockRejectedValue(new Error('cookies() outside a request scope'))
    expect(await getHeadClientIds()).toEqual([])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[head-sa]'), expect.anything())
  })
})

describe('loadHeadDetachmentIds', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear() })
  it('a THROWN read (the page query rejects) → [] with a [head-sa] warn', async () => {
    const builder = { order: () => builder, range: () => Promise.reject(new Error('net')) }
    const sb = { from: () => ({ select: () => ({ in: () => builder }) }) }
    expect(await loadHeadDetachmentIds(sb, ['c1'])).toEqual([])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[head-sa]'), { error: expect.objectContaining({ message: 'net' }) })
  })
  it('no clients → no query, []', async () => {
    const sb = tableClient({})
    expect(await loadHeadDetachmentIds(sb, [])).toEqual([])
    expect(sb.calls).toHaveLength(0)
  })
  it('filters by client_id, never by an id list', async () => {
    const sb = tableClient({ 'detachments.client_id': { data: [{ id: 'd1' }, { id: 'd2' }], error: null } })
    expect(await loadHeadDetachmentIds(sb, ['c1'])).toEqual(['d1', 'd2'])
    expect(sb.calls).toEqual([{ table: 'detachments', col: 'client_id', vals: ['c1'] }])
  })
  it('error → []', async () => {
    const sb = tableClient({ 'detachments.client_id': { data: null, error: { message: 'x' } } })
    expect(await loadHeadDetachmentIds(sb, ['c1'])).toEqual([])
  })
  it('pages past the 1,000-row PostgREST cap (1,500 detachments → all 1,500, two pages)', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => ({ id: `d${i}` }))
    const sb = tableClient({ 'detachments.client_id': { data: rows, error: null } })
    const got = await loadHeadDetachmentIds(sb, ['c1'])
    expect(got).toHaveLength(1500)
    expect(new Set(got).size).toBe(1500)
    expect(sb.ranges).toEqual([
      { table: 'detachments', col: 'client_id', from: 0, to: 999 },
      { table: 'detachments', col: 'client_id', from: 1000, to: 1999 },
    ])
  })
})

describe('loadHeadStores', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}).mockClear() })
  it('includes stores with no detachment_id (all Planet Sports stores) via stores.client_id', async () => {
    const sb = tableClient({
      'stores.client_id': { data: [{ id: 's1', name: 'PS A', client_id: 'c1', detachment_id: null, clients: { id: 'c1', name: 'Planet Sports' } }], error: null },
      'detachments.client_id': { data: [{ id: 'd1' }], error: null },
    })
    // stores by detachment are chunk-read through selectAllInChunks; with one detachment that is one .in('detachment_id', ['d1'])
    const got = await loadHeadStores(sb, ['c1'])
    expect(got.map((s) => s.id)).toContain('s1')
    expect(got.find((s) => s.id === 's1')).toMatchObject({ clientName: 'Planet Sports', detachmentId: null })
    expect(sb.calls).toContainEqual({ table: 'stores', col: 'detachment_id', vals: ['d1'] })
  })
  it('still returns a store whose detachment is terminated (the shared head scope backs history access; the home filters later)', async () => {
    const sb = tableClient({
      'stores.client_id': { data: [{ id: 's-closed', name: 'Closed Store', client_id: 'c1', detachment_id: 'd-closed', clients: { id: 'c1', name: 'McDonalds' } }], error: null },
      'detachments.client_id': { data: [{ id: 'd-closed' }], error: null },
    })
    const got = await loadHeadStores(sb, ['c1'])
    expect(got.map((x) => x.id)).toEqual(['s-closed'])
  })
  it('no clients → no query, []', async () => {
    const sb = tableClient({})
    expect(await loadHeadStores(sb, [])).toEqual([])
    expect(sb.calls).toHaveLength(0)
  })
  it('merges stores reached via a head detachment, dedupes, and sorts by name', async () => {
    const sb = tableClient({
      'stores.client_id': { data: [{ id: 's2', name: 'Zed', client_id: 'c1', detachment_id: null, clients: { id: 'c1', name: 'C1' } }], error: null },
      'detachments.client_id': { data: [{ id: 'd1' }], error: null },
      'stores.detachment_id': {
        data: [
          { id: 's2', name: 'Zed', client_id: 'c1', detachment_id: 'd1', clients: { id: 'c1', name: 'C1' } },
          { id: 's3', name: 'Alpha', client_id: null, detachment_id: 'd1', clients: null, detachments: { client_id: 'c1', clients: { id: 'c1', name: 'C1' } } },
        ],
        error: null,
      },
    })
    const got = await loadHeadStores(sb, ['c1'])
    expect(got.map((s) => s.id)).toEqual(['s3', 's2'])
    expect(got[0]).toMatchObject({ clientId: 'c1', clientName: 'C1', detachmentId: 'd1' })
  })
  it('a store of ANOTHER client parked under a headed detachment stays out (the store\'s own client wins)', async () => {
    const sb = tableClient({
      'stores.client_id': { data: [], error: null },
      'detachments.client_id': { data: [{ id: 'd1' }], error: null },
      'stores.detachment_id': {
        data: [
          { id: 's-b', name: 'Other client store', client_id: 'c2', detachment_id: 'd1', clients: { id: 'c2', name: 'C2' } },
          { id: 's-none', name: 'Clientless', client_id: null, detachment_id: 'd1', clients: null, detachments: { client_id: 'c1', clients: { id: 'c1', name: 'C1' } } },
        ],
        error: null,
      },
    })
    const got = await loadHeadStores(sb, ['c1'])
    expect(got.map((s) => s.id)).toEqual(['s-none'])
  })
  it('fails safe: a failing direct stores read → []', async () => {
    const sb = tableClient({ 'stores.client_id': { data: null, error: { message: 'x' } } })
    expect(await loadHeadStores(sb, ['c1'])).toEqual([])
  })
  it('pages the direct stores read past 1,000 rows (1,200 stores → all 1,200)', async () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({ id: `s${i}`, name: `S${String(i).padStart(4, '0')}`, client_id: 'c1', detachment_id: null, clients: { id: 'c1', name: 'C1' } }))
    const sb = tableClient({ 'stores.client_id': { data: rows, error: null } })
    const got = await loadHeadStores(sb, ['c1'])
    expect(got).toHaveLength(1200)
    expect(sb.ranges.filter((r) => r.table === 'stores' && r.col === 'client_id')).toHaveLength(2)
  })
  it('fails safe: a failing detachment-id read → [] (never the direct-only stores)', async () => {
    const sb = tableClient({
      'stores.client_id': { data: [{ id: 's1', name: 'PS A', client_id: 'c1', detachment_id: null, clients: { id: 'c1', name: 'Planet Sports' } }], error: null },
      'detachments.client_id': { data: null, error: { message: 'det boom' } },
    })
    expect(await loadHeadStores(sb, ['c1'])).toEqual([])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[head-sa]'), { error: expect.objectContaining({ message: 'det boom' }) })
  })
  it('fails safe: a failing by-detachment chunk read → [] (never a partial set)', async () => {
    const sb = tableClient({
      'stores.client_id': { data: [{ id: 's1', name: 'PS A', client_id: 'c1', detachment_id: null, clients: { id: 'c1', name: 'Planet Sports' } }], error: null },
      'detachments.client_id': { data: [{ id: 'd1' }], error: null },
      'stores.detachment_id': { data: null, error: { message: 'chunk boom' } },
    })
    expect(await loadHeadStores(sb, ['c1'])).toEqual([])
    expect(console.warn).toHaveBeenCalled()
  })
})
