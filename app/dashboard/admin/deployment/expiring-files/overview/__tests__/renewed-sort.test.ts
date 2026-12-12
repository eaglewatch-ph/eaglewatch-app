import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RENEWED_PER_PAGE,
  DEFAULT_RENEWED_SORT,
  RENEWED_PER_PAGE_OPTIONS,
  RENEWED_SORT_KEYS,
  clampRenewedPage,
  compareRenewed,
  defaultDirFor,
  formatRenewedSort,
  isDefaultRenewedSort,
  nextRenewedSort,
  parseRenewedPerPage,
  parseRenewedSort,
  sortAndSlice,
  type RenewedSortable,
} from '../renewed-sort'

const item = (id: string, over: Partial<RenewedSortable> = {}): RenewedSortable => ({
  id,
  guardName: 'Guard',
  detachmentName: 'Det',
  docKey: 'nbi_clearance',
  oldExpiry: '2026-01-01',
  newExpiry: '2028-01-01',
  createdAt: '2026-11-01T00:00:00Z',
  ...over,
})
const ids = (xs: RenewedSortable[]) => xs.map((x) => x.id)
const sorted = (xs: RenewedSortable[], key: (typeof RENEWED_SORT_KEYS)[number], dir: 'asc' | 'desc') =>
  ids([...xs].sort(compareRenewed({ key, dir })))

describe('parseRenewedSort', () => {
  it('accepts every allowlisted key in both directions', () => {
    for (const key of RENEWED_SORT_KEYS) {
      expect(parseRenewedSort(`${key}:asc`)).toEqual({ key, dir: 'asc' })
      expect(parseRenewedSort(`${key}:desc`)).toEqual({ key, dir: 'desc' })
    }
  })
  it('falls back to the default for missing, malformed or non-allowlisted input', () => {
    for (const bad of [undefined, null, '', 'guard', 'guard:up', 'created_at:asc', 'full_name:asc', ':asc', 'id:desc']) {
      expect(parseRenewedSort(bad)).toEqual(DEFAULT_RENEWED_SORT)
    }
  })
  it('round-trips and recognises the default', () => {
    expect(formatRenewedSort({ key: 'guard', dir: 'asc' })).toBe('guard:asc')
    expect(isDefaultRenewedSort(parseRenewedSort('renewed:desc'))).toBe(true)
    expect(isDefaultRenewedSort(parseRenewedSort('renewed:asc'))).toBe(false)
  })
})

describe('first-click direction and toggling', () => {
  it('text columns start ascending, date columns descending', () => {
    for (const k of ['guard', 'detachment', 'document'] as const) expect(defaultDirFor(k)).toBe('asc')
    for (const k of ['old_expiry', 'new_expiry', 'renewed'] as const) expect(defaultDirFor(k)).toBe('desc')
  })
  it('a new column starts at its natural direction; the active one flips', () => {
    expect(nextRenewedSort(DEFAULT_RENEWED_SORT, 'guard')).toEqual({ key: 'guard', dir: 'asc' })
    expect(nextRenewedSort({ key: 'guard', dir: 'asc' }, 'guard')).toEqual({ key: 'guard', dir: 'desc' })
    expect(nextRenewedSort({ key: 'guard', dir: 'asc' }, 'new_expiry')).toEqual({ key: 'new_expiry', dir: 'desc' })
    expect(nextRenewedSort(DEFAULT_RENEWED_SORT, 'renewed')).toEqual({ key: 'renewed', dir: 'asc' })
  })
})

describe('parseRenewedPerPage / clampRenewedPage', () => {
  it('defaults to 10 rows a page and still offers 10 / 25 / 50 / 100', () => {
    expect(DEFAULT_RENEWED_PER_PAGE).toBe(10)
    expect(RENEWED_PER_PAGE_OPTIONS).toEqual([10, 25, 50, 100])
    expect(parseRenewedPerPage(undefined)).toBe(10)
  })
  it('only offered sizes pass; anything else is the default 10', () => {
    for (const n of [10, 25, 50, 100]) expect(parseRenewedPerPage(n)).toBe(n)
    expect(parseRenewedPerPage('50')).toBe(50)
    for (const bad of [0, 5, 7, 1000, -25, NaN, '9999', 'abc', null, undefined, {}]) expect(parseRenewedPerPage(bad)).toBe(10)
  })
  it('clamps past-the-end pages to the last page and junk to 1', () => {
    expect(clampRenewedPage(9, 80, 25)).toBe(4)
    expect(clampRenewedPage(4, 80, 25)).toBe(4)
    expect(clampRenewedPage(3, 0, 25)).toBe(1)
    expect(clampRenewedPage(0, 80, 25)).toBe(1)
    expect(clampRenewedPage(1.5, 80, 25)).toBe(1)
  })
})

describe('compareRenewed', () => {
  it('guard: case-insensitive A→Z / Z→A', () => {
    const xs = [item('a', { guardName: 'dela Cruz' }), item('b', { guardName: 'Abad' }), item('c', { guardName: 'cruz' })]
    expect(sorted(xs, 'guard', 'asc')).toEqual(['b', 'c', 'a'])
    expect(sorted(xs, 'guard', 'desc')).toEqual(['a', 'c', 'b'])
  })
  it('detachment: nulls last in BOTH directions', () => {
    const xs = [item('n', { detachmentName: null }), item('b', { detachmentName: 'Bravo' }), item('a', { detachmentName: 'alpha' })]
    expect(sorted(xs, 'detachment', 'asc')).toEqual(['a', 'b', 'n'])
    expect(sorted(xs, 'detachment', 'desc')).toEqual(['b', 'a', 'n'])
  })
  it('document: orders by the short label shown, not the key', () => {
    const xs = [item('1', { docKey: 'nbi_clearance' }), item('2', { docKey: 'lesc' }), item('3', { docKey: 'drug_test' })]
    const labelOrder = ids([...xs].sort(compareRenewed({ key: 'document', dir: 'asc' })))
    expect(labelOrder).toHaveLength(3)
    expect(ids([...xs].sort(compareRenewed({ key: 'document', dir: 'desc' })))).toEqual([...labelOrder].reverse())
  })
  it('old_expiry / new_expiry: dates, nulls last in both directions', () => {
    const xs = [
      item('x', { oldExpiry: null, newExpiry: null }),
      item('a', { oldExpiry: '2026-03-01', newExpiry: '2027-03-01' }),
      item('b', { oldExpiry: '2025-12-31', newExpiry: '2029-01-01' }),
    ]
    expect(sorted(xs, 'old_expiry', 'asc')).toEqual(['b', 'a', 'x'])
    expect(sorted(xs, 'old_expiry', 'desc')).toEqual(['a', 'b', 'x'])
    expect(sorted(xs, 'new_expiry', 'asc')).toEqual(['a', 'b', 'x'])
    expect(sorted(xs, 'new_expiry', 'desc')).toEqual(['b', 'a', 'x'])
  })
  it('renewed: by created_at, direction respected', () => {
    const xs = [item('old', { createdAt: '2026-10-01T00:00:00Z' }), item('new', { createdAt: '2026-11-02T00:00:00Z' })]
    expect(sorted(xs, 'renewed', 'desc')).toEqual(['new', 'old'])
    expect(sorted(xs, 'renewed', 'asc')).toEqual(['old', 'new'])
  })
  it('ties break on created_at desc then id asc, whatever the direction (stable across pages)', () => {
    const xs = [
      item('c', { guardName: 'Same', createdAt: '2026-11-01T00:00:00Z' }),
      item('b', { guardName: 'Same', createdAt: '2026-11-02T00:00:00Z' }),
      item('a', { guardName: 'Same', createdAt: '2026-11-02T00:00:00Z' }),
    ]
    expect(sorted(xs, 'guard', 'asc')).toEqual(['a', 'b', 'c'])
    expect(sorted(xs, 'guard', 'desc')).toEqual(['a', 'b', 'c'])
    // Same instant (bulk import) + same date: id decides, deterministically.
    const same = [item('z'), item('m'), item('a')]
    expect(sorted(same, 'renewed', 'desc')).toEqual(['a', 'm', 'z'])
    expect(sorted([...same].reverse(), 'renewed', 'desc')).toEqual(['a', 'm', 'z'])
  })
})

describe('sortAndSlice', () => {
  const people = ['Eve', 'bob', 'Dan', 'amy', 'Cat', 'Fay', 'gus'].map((n, i) => item(`id${i}`, { guardName: n }))
  it('page 2 of a text sort is the right slice with the exact total', () => {
    const r = sortAndSlice(people, { key: 'guard', dir: 'asc' }, 2, 3)
    expect(r.total).toBe(7)
    expect(r.page).toBe(2)
    expect(r.rows.map((x) => x.guardName)).toEqual(['Dan', 'Eve', 'Fay'])
  })
  it('descending page 1 and a short last page', () => {
    expect(sortAndSlice(people, { key: 'guard', dir: 'desc' }, 1, 3).rows.map((x) => x.guardName)).toEqual(['gus', 'Fay', 'Eve'])
    expect(sortAndSlice(people, { key: 'guard', dir: 'asc' }, 3, 3).rows.map((x) => x.guardName)).toEqual(['gus'])
  })
  it('clamps a page past the end to the last page and reports it', () => {
    const r = sortAndSlice(people, { key: 'guard', dir: 'asc' }, 99, 3)
    expect(r.page).toBe(3)
    expect(r.rows.map((x) => x.guardName)).toEqual(['gus'])
  })
  it('empty input is page 1, no rows; does not mutate the input', () => {
    expect(sortAndSlice([], { key: 'guard', dir: 'asc' }, 4, 25)).toEqual({ rows: [], total: 0, page: 1 })
    const before = people.map((p) => p.id)
    sortAndSlice(people, { key: 'guard', dir: 'asc' }, 1, 3)
    expect(people.map((p) => p.id)).toEqual(before)
  })
})
