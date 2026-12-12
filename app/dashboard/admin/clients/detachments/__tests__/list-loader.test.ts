import { describe, it, expect, vi } from 'vitest'
import { loadFilteredDetachmentRows, loadIdofDetachmentIds, loadFacetRows, LIST_SELECT } from '../list-loader'
import { parseDetachmentFilter } from '@/lib/detachments/filter'

// The list page used ONE capped read per query (PostgREST: 1,000 rows), while bulk "select all matching" pages
// everything — so past 1,000 stores the list, its section totals and the facets disagreed with the bulk set.
// These prove each loader pages with a fresh builder per page and the unique id tiebreak.

type Row = Record<string, unknown>

/** A fake table that applies .eq() for real, honours .order() calls and serves .range() slices (like PostgREST). */
function fakeDb(tables: Record<string, Row[]>) {
  const log = { from: [] as string[], select: [] as string[], order: [] as unknown[][], ranges: [] as [number, number][], eq: [] as [string, unknown][] }
  const db = {
    from: vi.fn((table: string) => {
      log.from.push(table)
      let rows = [...(tables[table] ?? [])]
      const b: Record<string, unknown> = {}
      b.select = vi.fn((cols: string) => { log.select.push(cols); return b })
      b.eq = vi.fn((col: string, val: unknown) => { log.eq.push([col, val]); rows = rows.filter((r) => r[col] === val); return b })
      b.or = vi.fn(() => b)
      b.in = vi.fn(() => b)
      b.order = vi.fn((...a: unknown[]) => { log.order.push(a); return b })
      b.range = vi.fn(async (from: number, to: number) => { log.ranges.push([from, to]); return { data: rows.slice(from, to + 1), error: null } })
      return b
    }),
  }
  return { db, log }
}

const many = (n: number, extra: (i: number) => Row = () => ({})): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `id-${String(i).padStart(4, '0')}`, ...extra(i) }))

describe('list-loader pages every read past the 1,000-row PostgREST cap', () => {
  it('filtered list: all 1,200 rows come back over two pages, ordered by id, filter applied to BOTH fresh builders', async () => {
    const { db, log } = fakeDb({ detachments: many(1200, () => ({ status: 'operational' })) })
    const rows = await loadFilteredDetachmentRows<{ id: string }>(db, parseDetachmentFilter({ status: 'operational' }), { clientList: [], pinnedIds: [], qTokens: [] })
    expect(rows).toHaveLength(1200)
    expect(new Set(rows.map((r) => r.id)).size).toBe(1200)
    expect(log.ranges).toEqual([[0, 999], [1000, 1999]])
    expect(log.order).toEqual([['id', { ascending: true }], ['id', { ascending: true }]])
    expect(log.eq.filter(([c]) => c === 'status')).toHaveLength(2)
    expect(log.from).toEqual(['detachments', 'detachments'])
    expect(log.select[0]).toContain('clients(id, name, client_number, client_groups(id, name))') // the page's full select incl. the embed
  })

  it('idof ids: rows past 1,000 still land in the set (hasIdof / completeness)', async () => {
    const entries = many(2300, (i) => ({ detachment_id: `d-${i % 1500}` })) // 1,500 distinct stores, multi-line IDOF
    const { db, log } = fakeDb({ idof_entries: entries })
    const set = await loadIdofDetachmentIds(db)
    expect(set.size).toBe(1500)
    expect(set.has('d-1499')).toBe(true)
    expect(log.ranges).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
    expect(log.order.every((o) => o[0] === 'id')).toBe(true)
    expect(log.select[0]).toContain('id') // the tiebreak column is selectable on idof_entries
  })

  it('facet scan: all rows, id selected for the tiebreak and ordered by it', async () => {
    const { db, log } = fakeDb({ detachments: many(1005, (i) => ({ area: i < 1000 ? 'NCR' : 'Cebu', city: 'X', client_id: 'c1' })) })
    const facets = await loadFacetRows(db)
    expect(facets).toHaveLength(1005)
    expect(facets.filter((f) => f.area === 'Cebu')).toHaveLength(5) // the 5 past the cap are counted
    expect(log.ranges).toEqual([[0, 999], [1000, 1999]])
    expect(log.order).toEqual([['id', { ascending: true }], ['id', { ascending: true }]])
  })

  it('facet scan also carries name + parent for the Name pills (a link past the 1,000 cap is still seen), no filter applied', async () => {
    const { db, log } = fakeDb({ detachments: many(1100, (i) => ({ name: `D${i}`, parent_detachment_id: i === 1050 ? 'id-0001' : null })) })
    const rel = await loadFacetRows(db)
    expect(rel).toHaveLength(1100)
    expect(rel.find((r) => r.id === 'id-1050')?.parent_detachment_id).toBe('id-0001')
    expect(log.select[0]).toBe('id, name, parent_detachment_id, area, city, client_id')
    expect(log.eq).toEqual([])
  })

  it('the list select carries parent_detachment_id for the badges', () => {
    expect(LIST_SELECT).toContain('parent_detachment_id')
  })

  it('a read error rejects (never a silently short list)', async () => {
    const db = { from: () => ({ select: () => ({ order: () => ({ range: async () => ({ data: null, error: new Error('boom') }) }) }) }) }
    await expect(loadFacetRows(db)).rejects.toThrow('boom')
  })
})
