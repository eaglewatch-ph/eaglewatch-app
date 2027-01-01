import { describe, it, expect } from 'vitest'
import { searchParamsToQuery } from '../list-url-state'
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
