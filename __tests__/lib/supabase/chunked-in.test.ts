import { describe, it, expect, vi } from 'vitest'
import { selectInChunks, selectAllInChunks, chunkIds, IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'

/**
 * Minimal stand-in for a Supabase query builder: records the `.order()` keys
 * applied, then resolves `.range(from, to)` against a fixed row array. Enough
 * to exercise the chunk × page interaction without a live PostgREST.
 */
function fakeQuery(rows: Array<{ id: string }>, opts: { error?: unknown } = {}) {
  const orders: string[] = []
  const q = {
    orders,
    order(col: string) { orders.push(col); return q },
    async range(from: number, to: number) {
      if (opts.error) return { data: null, error: opts.error }
      return { data: rows.slice(from, to + 1), error: null }
    },
  }
  return q
}

describe('selectInChunks', () => {
  it('returns [] for an empty id list without calling the runner', async () => {
    const run = vi.fn()
    const out = await selectInChunks<{ id: string }>([], run)
    expect(out).toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

  it('makes a single call when ids fit within one chunk', async () => {
    const ids = ['a', 'b', 'c']
    const run = vi.fn(async (chunk: string[]) => ({ data: chunk.map((id) => ({ id })) }))
    const out = await selectInChunks<{ id: string }>(ids, run, 50)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(ids)
    expect(out.map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })

  it('splits into multiple chunks and merges all rows in order', async () => {
    const ids = Array.from({ length: 125 }, (_, i) => `id${i}`)
    const calls: number[] = []
    const run = vi.fn(async (chunk: string[]) => {
      calls.push(chunk.length)
      return { data: chunk.map((id) => ({ id })) }
    })
    const out = await selectInChunks<{ id: string }>(ids, run, 50)
    // 50 + 50 + 25
    expect(run).toHaveBeenCalledTimes(3)
    expect(calls).toEqual([50, 50, 25])
    expect(out).toHaveLength(125)
    expect(out.map((r) => r.id)).toEqual(ids)
  })

  it('tolerates null data from any chunk', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `x${i}`)
    const run = vi.fn(async (chunk: string[]) =>
      chunk[0] === 'x0' ? { data: null } : { data: chunk.map((id) => ({ id })) },
    )
    const out = await selectInChunks<{ id: string }>(ids, run, 50)
    // first chunk (x0..x49) → null → dropped; second chunk (x50..x59) → 10 rows
    expect(out).toHaveLength(10)
  })

  it('defaults the chunk size to IN_CHUNK_SIZE (50)', async () => {
    expect(IN_CHUNK_SIZE).toBe(50)
    const ids = Array.from({ length: 51 }, (_, i) => `n${i}`)
    const run = vi.fn(async (chunk: string[]) => ({ data: chunk.map((id) => ({ id })) }))
    await selectInChunks<{ id: string }>(ids, run)
    expect(run).toHaveBeenCalledTimes(2)
  })
})

describe('chunkIds', () => {
  it('splits at the requested size, keeping order and a short final batch', () => {
    expect(chunkIds(['a', 'b', 'c', 'd', 'e'], 2)).toEqual([['a', 'b'], ['c', 'd'], ['e']])
  })

  it('returns [] for an empty list and defaults to IN_CHUNK_SIZE', () => {
    expect(chunkIds([])).toEqual([])
    expect(chunkIds(Array.from({ length: 120 }, (_, i) => `i${i}`)).map((c) => c.length))
      .toEqual([50, 50, 20])
  })
})

describe('selectAllInChunks', () => {
  it('returns [] for an empty id list without building a query', async () => {
    const build = vi.fn()
    expect(await selectAllInChunks<{ id: string }>([], build)).toEqual([])
    expect(build).not.toHaveBeenCalled()
  })

  it('chunks the filter and merges every chunk in order', async () => {
    const ids = Array.from({ length: 125 }, (_, i) => `d${i}`)
    const seen: number[] = []
    const out = await selectAllInChunks<{ id: string }>(ids, (chunk) => {
      seen.push(chunk.length)
      return fakeQuery(chunk.map((id) => ({ id })))
    })
    expect(seen).toEqual([50, 50, 25])
    expect(out.map((r) => r.id)).toEqual(ids)
  })

  it('pages inside each chunk past the per-response cap', async () => {
    // One chunk of 2 ids whose result set is 2.5 pages deep. A single request
    // would stop at `pageSize`; the helper must keep ranging until short.
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: `r${i}` }))
    let calls = 0
    const out = await selectAllInChunks<{ id: string }>(
      ['a', 'b'],
      () => { calls++; return fakeQuery(rows) },
      { pageSize: 100 },
    )
    expect(out).toHaveLength(250)
    expect(calls).toBe(3) // 100 + 100 + 50 (short page ends the loop)
  })

  it('applies the default `id` tiebreak so offset paging is stable', async () => {
    const q = fakeQuery([{ id: 'x' }])
    await selectAllInChunks<{ id: string }>(['a'], () => q)
    expect(q.orders).toEqual(['id'])
  })

  it('forwards an explicit composite tiebreak for relations with no `id`', async () => {
    const q = fakeQuery([])
    await selectAllInChunks(['a'], () => q, { tiebreak: ['kpi_key', 'day'] })
    expect(q.orders).toEqual(['kpi_key', 'day'])
  })

  it('THROWS on a chunk error instead of silently returning fewer rows', async () => {
    // The whole point of this helper over selectInChunks: a dropped chunk is
    // indistinguishable from the URL-truncation bug it exists to prevent.
    await expect(
      selectAllInChunks<{ id: string }>(
        Array.from({ length: 60 }, (_, i) => `d${i}`),
        (chunk) => fakeQuery([], chunk[0] === 'd50' ? { error: new Error('boom') } : {}),
      ),
    ).rejects.toThrow('boom')
  })

  it('honours a custom chunk size', async () => {
    const seen: number[] = []
    await selectAllInChunks<{ id: string }>(
      Array.from({ length: 10 }, (_, i) => `d${i}`),
      (chunk) => { seen.push(chunk.length); return fakeQuery([]) },
      { chunkSize: 4 },
    )
    expect(seen).toEqual([4, 4, 2])
  })
})
