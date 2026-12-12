import { describe, it, expect } from 'vitest'
import { groupRows, sortEntries } from '@/lib/doc201/sa-grouping'
import {
  aggregateChaseRows, compareChaseEntries, filterDetachmentRows, nextDetachmentSort, pageDetachmentRows, parseDetachmentPerPage, parseDetachmentSort, sortDetachmentRows,
  tickAllKeys, tickedKeysInOrder,
} from './chase-detachment-table'
import type { ChaseDetachmentRow } from './chase'

const row = (key: string, name: string, batchNumber: string | number | null, total = 1): ChaseDetachmentRow => ({
  key, detachmentId: key === 'none' ? null : key, detachmentName: name, batchNumber, noAccount: 0, never: 0, expired: total, total,
})
// Rank order as the server sends it: total desc.
const rows = [
  row('d1', 'Zeta Plant', 10, 9), row('d2', 'alpha Port', 2, 7), row('d3', 'Mid Site', null, 5),
  row('d4', 'Beta Yard', 12, 3), row('none', 'No detachment', null, 1),
]
const keys = (r: ChaseDetachmentRow[]) => r.map((x) => x.key)

describe('filterDetachmentRows', () => {
  // Catches: the search ignoring the batch column, or "2" also dragging in batches 12 and 20.
  it('finds a detachment by name (any case, trimmed) and by its exact batch number', () => {
    expect(keys(filterDetachmentRows(rows, '  ALPHA '))).toEqual(['d2'])
    expect(keys(filterDetachmentRows(rows, '2'))).toEqual(['d2'])
    expect(keys(filterDetachmentRows(rows, '12'))).toEqual(['d4'])
    expect(keys(filterDetachmentRows(rows, 'no detach'))).toEqual(['none'])
    expect(filterDetachmentRows(rows, 'zzz')).toEqual([])
    expect(filterDetachmentRows(rows, '   ')).toBe(rows)
  })
})

describe('sortDetachmentRows', () => {
  // Catches: batch 10 sorting before batch 2 (text order), and detachments without a batch floating to the top on a descending sort.
  it('sorts Batch numerically with no-batch rows last in both directions', () => {
    expect(keys(sortDetachmentRows(rows, { key: 'batch', dir: 'asc' }))).toEqual(['d2', 'd1', 'd4', 'd3', 'none'])
    expect(keys(sortDetachmentRows(rows, { key: 'batch', dir: 'desc' }))).toEqual(['d4', 'd1', 'd2', 'd3', 'none'])
  })
  it('sorts the name A-Z ignoring case, and ties keep the rank order', () => {
    expect(keys(sortDetachmentRows(rows, { key: 'name', dir: 'asc' }))).toEqual(['d2', 'd4', 'd3', 'none', 'd1'])
    const tied = [row('a', 'A', 1, 5), row('b', 'B', 1, 5), row('c', 'C', 1, 5)]
    expect(keys(sortDetachmentRows(tied, { key: 'total', dir: 'desc' }))).toEqual(['a', 'b', 'c'])
    expect(keys(sortDetachmentRows(tied, { key: 'total', dir: 'asc' }))).toEqual(['a', 'b', 'c'])
  })
  it('an unsorted table is the input untouched (the rank order)', () => {
    expect(sortDetachmentRows(rows, null)).toBe(rows)
  })
})

describe('sort state', () => {
  it('parses only known keys and directions, and a header click cycles open -> flipped -> rank order', () => {
    expect(parseDetachmentSort('batch:desc')).toEqual({ key: 'batch', dir: 'desc' })
    expect(parseDetachmentSort('bogus:asc')).toBeNull()
    expect(parseDetachmentSort('batch')).toBeNull()
    const first = nextDetachmentSort(null, 'name')
    expect(first).toEqual({ key: 'name', dir: 'asc' })
    const second = nextDetachmentSort(first, 'name')
    expect(second).toEqual({ key: 'name', dir: 'desc' })
    expect(nextDetachmentSort(second, 'name')).toBeNull()
    expect(nextDetachmentSort(null, 'total')).toEqual({ key: 'total', dir: 'desc' })
  })
})

describe('paging', () => {
  const many = Array.from({ length: 40 }, (_, i) => row(`k${i}`, `Det ${i}`, i))
  // Catches: a page past the end (a stale ?dpage=) rendering an empty table.
  it('slices a page and clamps one past the end', () => {
    expect(pageDetachmentRows(many, 2, 15)).toMatchObject({ page: 2, pageCount: 3, total: 40 })
    expect(keys(pageDetachmentRows(many, 2, 15).rows)[0]).toBe('k15')
    const clamped = pageDetachmentRows(many, 99, 15)
    expect(clamped.page).toBe(3)
    expect(clamped.rows).toHaveLength(10)
    expect(pageDetachmentRows([], 4, 15)).toMatchObject({ page: 1, pageCount: 1, rows: [] })
  })
  it('a page size outside the choices falls back to 15', () => {
    expect(parseDetachmentPerPage('50')).toBe(50)
    expect(parseDetachmentPerPage('7')).toBe(15)
    expect(parseDetachmentPerPage(null)).toBe(15)
  })
})

describe('ticks', () => {
  // Catches: "tick all" ticking only the visible page, so a download for a searched list silently omits most of it.
  it('tick-all covers every row matching the search on every page, and the ticked keys follow the sorted order', () => {
    const many = Array.from({ length: 40 }, (_, i) => row(`k${i}`, i % 2 ? `Odd ${i}` : `Even ${i}`, i))
    const matching = filterDetachmentRows(many, 'even')
    const ticked = tickAllKeys(matching)
    expect(ticked.size).toBe(20)
    expect(pageDetachmentRows(matching, 1, 10).rows).toHaveLength(10)
    const sorted = sortDetachmentRows(matching, { key: 'batch', dir: 'desc' })
    const out = tickedKeysInOrder(sorted, ticked)
    expect(out).toHaveLength(20)
    expect(out[0]).toBe('k38')
    expect(tickedKeysInOrder(sorted, new Set(['k0', 'k1']))).toEqual(['k0'])
  })
})

// Failure caught: McDo / Planet Sports stores stayed one row per store (the 201 audit groups them per SA), or a group's counts drifted from its
// stores' sum so the table no longer added up to the tile.
describe('SA grouping of the By detachment table', () => {
  const GROUPS = { s1: { key: 'sa:c:a', label: 'McDonalds · SA A' }, s2: { key: 'sa:c:a', label: 'McDonalds · SA A' } }
  const stores = [row('s1', 'McDo Alpha', 1, 3), row('plain', 'Plain Site', 2, 4), row('s2', 'McDo Beta', 3, 2)]

  it('group row sums its stores counts', () => {
    const [g] = groupRows(stores, { idOf: (r) => r.detachmentId, groups: GROUPS, enabled: true, aggregate: aggregateChaseRows })
    expect(g).toMatchObject({ label: 'McDonalds · SA A', children: [{ key: 's1' }, { key: 's2' }] })
    expect(g.row).toMatchObject({ key: 'sa:c:a', expired: 5, total: 5, noAccount: 0, never: 0 })
  })

  it('dq=mcdo filters stores before grouping: the group shows only matching stores and the sum matches', () => {
    const matching = filterDetachmentRows([...stores, row('s3', 'Other Store', 4, 9)], 'beta')
    const entries = groupRows(matching, { idOf: (r) => r.detachmentId, groups: { ...GROUPS, s3: GROUPS.s1 }, enabled: true, aggregate: aggregateChaseRows })
    expect(entries).toHaveLength(1)
    expect(entries[0].children?.map((c) => c.key)).toEqual(['s2'])
    expect(entries[0].row.total).toBe(2)
  })

  it('sorting orders a group by its sum and its stores by their own counts; no sort is biggest total first', () => {
    const entries = groupRows(stores, { idOf: (r) => r.detachmentId, groups: GROUPS, enabled: true, aggregate: aggregateChaseRows })
    const ranked = sortEntries(entries, compareChaseEntries(null))
    expect(ranked.map((e) => e.row.total)).toEqual([5, 4])
    const byTotalAsc = sortEntries(entries, compareChaseEntries({ key: 'total', dir: 'asc' }))
    expect(byTotalAsc.map((e) => e.row.total)).toEqual([4, 5])
    expect(byTotalAsc[1].children?.map((c) => c.key)).toEqual(['s2', 's1'])
  })

  it('a failed SA load (empty map) or grouping off leaves every store its own flat row', () => {
    for (const opts of [{ groups: {}, enabled: true }, { groups: GROUPS, enabled: false }]) {
      const entries = groupRows(stores, { idOf: (r) => r.detachmentId, ...opts, aggregate: aggregateChaseRows })
      expect(entries.map((e) => e.children)).toEqual([null, null, null])
    }
  })
})
