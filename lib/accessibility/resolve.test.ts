import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchMultiAccountLinks } from './resolve'

type Row = { id: string; user_id: string | null; linked_user_ids: string[] }

/** A PostgREST-like employees table: filters nothing (every row is multi-account), serves .order().range() pages, optionally failing. */
function client(rows: Row[], fail: { message: string } | null = null) {
  const range = vi.fn(async (from: number, to: number) => ({ data: fail ? null : rows.slice(from, to + 1), error: fail, status: 200 }))
  const chain = { select: () => chain, neq: () => chain, order: () => chain, range }
  return { from: () => chain, range }
}
const emp = (i: number): Row => ({ id: `e${String(i).padStart(4, '0')}`, user_id: `u${i}a`, linked_user_ids: [`u${i}b`] })

afterEach(() => vi.restoreAllMocks())

// Failure caught (#2547): a failed links read returned an empty map, so every login looked like a singleton and the By guard list silently
// disagreed with the By detachment table; and a single unpaged read stopped at PostgREST's 1,000 rows.
describe('fetchMultiAccountLinks', () => {
  it('#2547 a failed links read errors the page when strict, and falls back to an empty map otherwise', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(fetchMultiAccountLinks(client([], { message: 'boom' }), { strict: true })).rejects.toThrow()
    expect((await fetchMultiAccountLinks(client([], { message: 'boom' }))).size).toBe(0)
    expect(err).toHaveBeenCalledTimes(1)
  })

  it('#2547 links beyond the first 1000 rows are read', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => emp(i))
    const c = client(rows)
    const map = await fetchMultiAccountLinks(c, { strict: true })
    expect(c.range).toHaveBeenCalledTimes(2)
    expect(map.get('u1000b')).toEqual({ employeeId: 'e1000', primaryUserId: 'u1000a' })
  })
})
