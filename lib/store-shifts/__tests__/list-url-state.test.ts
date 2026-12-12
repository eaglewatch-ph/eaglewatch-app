import { describe, it, expect } from 'vitest'
import { ownedSubset, parsePageParam, writePageParam, paginate, searchParamsToQuery } from '../list-url-state'
import { STORE_FILTER_KEYS, applyStoreFilters, DEFAULT_STORE_FILTERS } from '../store-filters'
import { PS_STORE_FILTER_KEYS, applyPsStoreFilters, DEFAULT_PS_FILTERS } from '../ps-store-filters'

describe('owned key lists cover every key the writers emit', () => {
  it('McDo: a filter set with every field non-default writes only listed keys (hrs, not hours)', () => {
    const sp = new URLSearchParams()
    applyStoreFilters(sp, { ...DEFAULT_STORE_FILTERS, q: 'x', region: 'NCR', sa: 'A', shift: 'day', hours: 12, issuesOnly: true, noWindowOnly: true })
    const keys = [...sp.keys()]
    expect(keys.length).toBeGreaterThanOrEqual(7)
    for (const k of keys) expect(STORE_FILTER_KEYS).toContain(k)
    expect(keys).toContain('hrs')
    expect(keys).toContain('nowindow')
  })
  it('PS: same', () => {
    const sp = new URLSearchParams()
    applyPsStoreFilters(sp, { ...DEFAULT_PS_FILTERS, q: 'x', area: 'NCR', brand: 'Nike', sa: 'A', issuesOnly: true, noWindowOnly: true })
    const keys = [...sp.keys()]
    expect(keys.length).toBe(6)
    expect(keys).toContain('nowindow')
    for (const k of keys) expect(PS_STORE_FILTER_KEYS).toContain(k)
  })
})

describe('ownedSubset', () => {
  const OWNED = [...STORE_FILTER_KEYS, 'page']
  it('ignores non-owned keys (a from/to/asof/as navigation is invisible to the list)', () => {
    expect(ownedSubset(new URLSearchParams('q=a&from=2026-09-01&asof=2026-09-01&as=x&page=2'), OWNED))
      .toBe(ownedSubset(new URLSearchParams('page=2&q=a'), OWNED))
  })
  it('a change to an owned key (hrs=10 → hrs=12) is visible', () => {
    expect(ownedSubset(new URLSearchParams('hrs=10'), OWNED)).not.toBe(ownedSubset(new URLSearchParams('hrs=12'), OWNED))
  })
})

describe('page params', () => {
  it('parses 1-based, degrading junk to 1', () => {
    for (const [q, n] of [['', 1], ['page=3', 3], ['page=0', 1], ['page=-2', 1], ['page=abc', 1], ['page=2.5', 1]] as const) {
      expect(parsePageParam(new URLSearchParams(q), 'page')).toBe(n)
    }
  })
  it('page 1 is never written', () => {
    const sp = new URLSearchParams('page=4')
    writePageParam(sp, 'page', 1)
    expect(sp.has('page')).toBe(false)
    writePageParam(sp, 'wpage', 2)
    expect(sp.get('wpage')).toBe('2')
  })
  it('paginate clamps a stale page to the last page', () => {
    const rows = Array.from({ length: 23 }, (_, i) => i)
    expect(paginate(rows, 99, 10)).toMatchObject({ safePage: 3, pageCount: 3, start: 20, slice: [20, 21, 22] })
    expect(paginate([], 2, 10)).toMatchObject({ safePage: 1, pageCount: 1, slice: [] })
  })
})

describe('searchParamsToQuery (old-route redirect)', () => {
  it('keeps every key incl. repeated ones, drops undefined', () => {
    expect(searchParamsToQuery({ sa: 'Cruz, Ana', hrs: '10', page: '2', x: undefined, tag: ['a', 'b'] }))
      .toBe('sa=Cruz%2C+Ana&hrs=10&page=2&tag=a&tag=b')
  })
  it('the old /store-shifts → /dashboard redirect carries ?asof (and from/to) through untouched', () => {
    expect(searchParamsToQuery({ from: '2026-09-01', to: '2026-09-30', asof: '2026-09-15', as: 'emp-1' }))
      .toBe('from=2026-09-01&to=2026-09-30&asof=2026-09-15&as=emp-1')
  })
})
