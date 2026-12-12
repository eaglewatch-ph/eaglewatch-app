import { describe, it, expect } from 'vitest'
import {
  DEFAULT_STORE_FILTERS,
  applyStoreFilters,
  parseStoreFilters,
  filterStores,
  sortStores,
  hasActiveFilters,
  storeHasIssue,
  describeStoreFilters,
  type StoreListFilters,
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

describe('parseStoreFilters / applyStoreFilters round-trip', () => {
  it('round-trips the defaults to an EMPTY query string', () => {
    const sp = new URLSearchParams()
    applyStoreFilters(sp, DEFAULT_STORE_FILTERS)
    expect(sp.toString()).toBe('')
    expect(parseStoreFilters(sp)).toEqual(DEFAULT_STORE_FILTERS)
  })

  it('round-trips a fully-populated filter set', () => {
    const f: StoreListFilters = {
      region: 'Region 3', shift: 'night', hours: 12, sa: 'Cruz, Juan D.', issuesOnly: true, noWindowOnly: true, q: 'balintawak',
    }
    const sp = new URLSearchParams()
    applyStoreFilters(sp, f)
    expect(parseStoreFilters(sp)).toEqual(f)
    // stable param vocabulary
    expect(sp.get('region')).toBe('Region 3')
    expect(sp.get('shift')).toBe('night')
    expect(sp.get('hrs')).toBe('12')
    expect(sp.get('sa')).toBe('Cruz, Juan D.')
    expect(sp.get('issues')).toBe('1')
    expect(sp.get('q')).toBe('balintawak')
  })

  it('only writes params that differ from default (clean view = clean URL)', () => {
    const sp = new URLSearchParams()
    applyStoreFilters(sp, { ...DEFAULT_STORE_FILTERS, shift: 'day' })
    expect(sp.toString()).toBe('shift=day')
  })

  it('deletes a param when it reverts to default', () => {
    const sp = new URLSearchParams('region=NCR&q=foo')
    applyStoreFilters(sp, DEFAULT_STORE_FILTERS)
    expect(sp.toString()).toBe('')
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
  it('parses ?nowindow=1, writes it, and deletes it when reverted', () => {
    expect(parseStoreFilters(new URLSearchParams('nowindow=1')).noWindowOnly).toBe(true)
    expect(parseStoreFilters(new URLSearchParams('nowindow=0')).noWindowOnly).toBe(false)
    const sp = new URLSearchParams()
    applyStoreFilters(sp, { ...DEFAULT_STORE_FILTERS, noWindowOnly: true })
    expect(sp.toString()).toBe('nowindow=1')
    applyStoreFilters(sp, DEFAULT_STORE_FILTERS)
    expect(sp.toString()).toBe('')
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
  it('describes as "No duty window"', () => {
    expect(describeStoreFilters({ ...DEFAULT_STORE_FILTERS, noWindowOnly: true })).toEqual(['No duty window'])
  })
})

describe('sortStores', () => {
  // Legacy sentinel behaviour (preserved verbatim from the inline `val()`):
  // the sentinel is the max value under the SAME comparator every other sort
  // key uses, so it flips with sortDir exactly like a real value would —
  // last in ascending, first in descending. "Always pinned to the bottom
  // regardless of direction" would be a *different*, un-shipped behaviour;
  // this PR is an extraction, not a behaviour change, so the sentinel isn't
  // special-cased against sortDir.
  it("sort 'sa' puts unassigned last ascending, first descending (mirrors sortDir like every other key)", () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Zeta, Ana')] }),
      store({ id: 'b', name: 'B', saRefs: [] }),
      store({ id: 'c', name: 'C', saRefs: [ref('Alpha, Ben')] }),
    ]
    const asc = sortStores(stores, 'sa', 1)
    expect(asc.at(-1)!.id).toBe('b')
    const desc = sortStores(stores, 'sa', -1)
    expect(desc[0].id).toBe('b')
  })

  it("sort 'coverage' puts no-slot stores last ascending, first descending", () => {
    const stores = [
      store({ id: 'a', name: 'A', slotsTotal: 2, slotsFilled: 1 }), // 0.5
      store({ id: 'b', name: 'B', slotsTotal: 0, slotsFilled: 0 }), // no-slot
      store({ id: 'c', name: 'C', slotsTotal: 4, slotsFilled: 4 }), // 1.0
    ]
    const asc = sortStores(stores, 'coverage', 1)
    expect(asc.map((s) => s.id)).toEqual(['a', 'c', 'b'])
    const desc = sortStores(stores, 'coverage', -1)
    expect(desc[0].id).toBe('b')
  })

  it('ties break on name.localeCompare', () => {
    const stores = [
      store({ id: 'a', name: 'Zebra', region: 'NCR' }),
      store({ id: 'b', name: 'Alpha', region: 'NCR' }),
    ]
    const result = sortStores(stores, 'region', 1)
    expect(result.map((s) => s.name)).toEqual(['Alpha', 'Zebra'])
  })
})

describe('describeStoreFilters — print masthead scope', () => {
  it('is empty for the defaults', () => {
    expect(describeStoreFilters(DEFAULT_STORE_FILTERS)).toEqual([])
  })
  it('names every active filter in reading order', () => {
    const f: StoreListFilters = { region: 'NCR', shift: 'night', hours: 12, sa: 'Puleya, Pugufo E.', issuesOnly: true, noWindowOnly: false, q: '  Caloocan ' }
    expect(describeStoreFilters(f)).toEqual(['NCR', 'Night shift', '12h shifts', 'SA: Puleya, Pugufo E.', 'Issues only', 'Search "Caloocan"'])
  })
  it('says "No SA assigned" for the unassigned bucket and ignores a blank search', () => {
    expect(describeStoreFilters({ ...DEFAULT_STORE_FILTERS, sa: 'none', q: '   ' })).toEqual(['No SA assigned'])
  })
})
