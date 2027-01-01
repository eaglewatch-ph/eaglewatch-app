import { describe, it, expect } from 'vitest'
import {
  DEFAULT_STORE_FILTERS,
  parseStoreFilters,
  filterStores,
  hasActiveFilters,
  storeHasIssue,
} from '../store-filters'
import type { StoreRollup, DqItem } from '../manpower-rollup'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'

const ref = (name: string, employeeId: string | null = null): SaRef => ({ name, employeeId })

function store(over: Partial<StoreRollup> & { id: string; name: string }): StoreRollup {
  return {
    id: over.id,
    name: over.name,
    city: over.city ?? null,
    region: over.region ?? 'NCR',
    area: over.area ?? null,
    saRefs: over.saRefs ?? [],
    franchiseOwner: over.franchiseOwner ?? null,
    relieverRatio: over.relieverRatio ?? null,
    brand: over.brand ?? null,
    basis: over.basis ?? 'window',
    dayHours: over.dayHours ?? null,
    nightHours: over.nightHours ?? null,
    dayWindow: over.dayWindow ?? null,
    nightWindow: over.nightWindow ?? null,
    windowState: over.windowState ?? { day: over.dayWindow ? 'complete' : 'blank', night: over.nightWindow ? 'complete' : 'blank' },
    hasDayPostIdof: over.hasDayPostIdof ?? false,
    hasNightPostIdof: over.hasNightPostIdof ?? false,
    authDayToday: over.authDayToday ?? 0,
    authNightToday: over.authNightToday ?? 0,
    dayDrift: over.dayDrift ?? false,
    nightDrift: over.nightDrift ?? false,
    netRelieverDs: over.netRelieverDs ?? 0,
    netRelieverNs: over.netRelieverNs ?? 0,
    netRelieverTotal: over.netRelieverTotal ?? 0,
    authManHoursDay: over.authManHoursDay ?? 0,
    authManHoursNight: over.authManHoursNight ?? 0,
    slotsTotal: over.slotsTotal ?? 0,
    slotsFilled: over.slotsFilled ?? 0,
    vacancies: over.vacancies ?? 0,
    guards: over.guards ?? [],
  }
}

const dq = (detId: string): DqItem => ({
  detId, store: `Store ${detId}`, region: 'NCR', shift: 'day', kind: 'hours_drift', detail: 'x', saRefs: [],
})

const NO_IDS: ReadonlySet<string> = new Set()

describe('parseStoreFilters', () => {
  it('reads an address with no filter as the defaults', () => {
    expect(parseStoreFilters(new URLSearchParams())).toEqual(DEFAULT_STORE_FILTERS)
  })

  it('reads every key of an old link', () => {
    const sp = new URLSearchParams({ region: 'Region 3', shift: 'night', hrs: '12', sa: 'Cruz, Juan D.', issues: '1', nowindow: '1', q: 'balintawak' })
    expect(parseStoreFilters(sp)).toEqual({
      region: 'Region 3', shift: 'night', hours: 12, sa: 'Cruz, Juan D.', issuesOnly: true, noWindowOnly: true, q: 'balintawak',
    })
  })
})

describe('parseStoreFilters — defensive parsing', () => {
  it('degrades an unknown region to default', () => {
    expect(parseStoreFilters(new URLSearchParams('region=Mars')).region).toBe('all')
  })

  it('degrades an unknown shift to default', () => {
    expect(parseStoreFilters(new URLSearchParams('shift=x')).shift).toBe('all')
  })

  it('degrades a non-numeric hrs to default', () => {
    expect(parseStoreFilters(new URLSearchParams('hrs=abc')).hours).toBe('all')
  })

  it('degrades a zero/negative hrs to default', () => {
    expect(parseStoreFilters(new URLSearchParams('hrs=0')).hours).toBe('all')
    expect(parseStoreFilters(new URLSearchParams('hrs=-5')).hours).toBe('all')
  })

  it('accepts a valid numeric hrs', () => {
    expect(parseStoreFilters(new URLSearchParams('hrs=10')).hours).toBe(10)
  })

  it('never empties the table from garbage — parsing garbage-everything still yields all defaults except q/sa which pass through raw', () => {
    const f = parseStoreFilters(new URLSearchParams('region=Mars&shift=x&hrs=abc'))
    expect(f).toEqual(DEFAULT_STORE_FILTERS)
  })
})

describe('hasActiveFilters', () => {
  it('is false for defaults, true for any single deviation', () => {
    expect(hasActiveFilters(DEFAULT_STORE_FILTERS)).toBe(false)
    expect(hasActiveFilters({ ...DEFAULT_STORE_FILTERS, q: 'x' })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULT_STORE_FILTERS, issuesOnly: true })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULT_STORE_FILTERS, noWindowOnly: true })).toBe(true)
  })
})

describe('storeHasIssue', () => {
  it('flags drift, vacancy, and dq-listed stores', () => {
    const dqList = [dq('c')]
    expect(storeHasIssue(store({ id: 'a', name: 'A', dayDrift: true }), dqList)).toBe(true)
    expect(storeHasIssue(store({ id: 'b', name: 'B', slotsTotal: 2, slotsFilled: 1 }), dqList)).toBe(true)
    expect(storeHasIssue(store({ id: 'c', name: 'C' }), dqList)).toBe(true)
    expect(storeHasIssue(store({ id: 'd', name: 'D' }), dqList)).toBe(false)
  })
})

describe('filterStores — SA filtering', () => {
  const stores = [
    store({ id: '1', name: 'Store One', saRefs: [] }),
    store({ id: '2', name: 'Store Two', saRefs: [ref('Cruz, Juan D.')] }),
    store({ id: '3', name: 'Store Three', saRefs: [ref('Cruz, Juan D. Jr.')] }),
    store({ id: '4', name: 'Store Four', saRefs: [ref('Cruz, Juan D.'), ref('Santos, Ana B.')] }),
  ]

  it("'none' selects only unassigned stores", () => {
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, sa: 'none' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['1'])
  })

  it('an exact SA name selects only stores whose saRefs CONTAINS it', () => {
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, sa: 'Cruz, Juan D.' }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['2', '4'])
  })

  it('a name that is a substring of another SA name does NOT match (no string-splitting)', () => {
    // 'Cruz, Juan D.' is a substring of 'Cruz, Juan D. Jr.' but store 3 must
    // not match the exact filter — proves saRefs.some(name match), never a
    // join-then-substring test.
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, sa: 'Cruz, Juan D.' }, NO_IDS)
    expect(result.map((s) => s.id)).not.toContain('3')
  })
})

describe('filterStores — shift-scoped hours (matrix-cell drill)', () => {
  const stores = [
    store({ id: 'a', name: 'A', region: 'Region 3', dayHours: 12, nightHours: null }),
    store({ id: 'b', name: 'B', region: 'Region 3', dayHours: 8, nightHours: 12 }),
    store({ id: 'c', name: 'C', region: 'Region 3', dayHours: null, nightHours: 12 }),
    store({ id: 'd', name: 'D', region: 'NCR', dayHours: 12, nightHours: null }),
    store({ id: 'e', name: 'E', region: 'Region 3', dayHours: 10, nightHours: 10 }),
  ]

  it('region + shift + hours drill returns exactly the matrix cell stores', () => {
    // Region 3 · 12 Hrs · Nightshift → only stores with region 3 AND nightHours === 12
    const result = filterStores(stores, [], {
      ...DEFAULT_STORE_FILTERS, region: 'Region 3', shift: 'night', hours: 12,
    }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['b', 'c'])
  })

  it('region + shift + hours drill for day matches only day-shift stores at that length', () => {
    const result = filterStores(stores, [], {
      ...DEFAULT_STORE_FILTERS, region: 'Region 3', shift: 'day', hours: 12,
    }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['a'])
  })

  it('shift=all + hours matches EITHER dayHours or nightHours at that length', () => {
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, hours: 12 }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('filterStores — search', () => {
  const stores = [
    store({ id: '1', name: 'McDo Balintawak', city: 'Quezon City', saRefs: [] }),
    store({ id: '2', name: 'McDo Cubao', city: 'Balintawak Ext.', saRefs: [] }),
    store({ id: '3', name: 'McDo Malolos', city: 'Bulacan', saRefs: [ref('Balintawak, Rey')] }),
    store({ id: '4', name: 'McDo Fairview', city: 'Quezon City', saRefs: [] }),
  ]

  it('matches store name', () => {
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, q: 'balintawak' }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['1', '2', '3'])
  })

  it('matches city', () => {
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, q: 'bulacan' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['3'])
  })

  it('matches an SA name', () => {
    // store 3 also matches by SA name; use a needle only the SA carries
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, q: 'rey' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['3'])
  })
})

describe('nowindow filter', () => {
  it('parses only ?nowindow=1', () => {
    expect(parseStoreFilters(new URLSearchParams('nowindow=1')).noWindowOnly).toBe(true)
    expect(parseStoreFilters(new URLSearchParams('nowindow=0')).noWindowOnly).toBe(false)
  })
  it('keeps exactly the ids in the set', () => {
    const stores = [store({ id: 'a', name: 'A' }), store({ id: 'b', name: 'B' }), store({ id: 'c', name: 'C' })]
    const result = filterStores(stores, [], { ...DEFAULT_STORE_FILTERS, noWindowOnly: true }, new Set(['a', 'c']))
    expect(result.map((s) => s.id)).toEqual(['a', 'c'])
  })
  it('is ignored when off, whatever the set holds', () => {
    const stores = [store({ id: 'a', name: 'A' }), store({ id: 'b', name: 'B' })]
    expect(filterStores(stores, [], DEFAULT_STORE_FILTERS, new Set(['a'])).map((s) => s.id)).toEqual(['a', 'b'])
  })
})
