import { describe, it, expect } from 'vitest'
import {
  DEFAULT_PS_FILTERS,
  applyPsStoreFilters,
  parsePsStoreFilters,
  filterPsStores,
  psHasActiveFilters,
  psStoreHasFlag,
  describePsStoreFilters,
  type PsStoreListFilters,
} from '../ps-store-filters'
import type { StoreRollup } from '../manpower-rollup'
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

const NO_IDS: ReadonlySet<string> = new Set()

describe('parsePsStoreFilters / applyPsStoreFilters round-trip', () => {
  it('round-trips the defaults to an EMPTY query string', () => {
    const sp = new URLSearchParams()
    applyPsStoreFilters(sp, DEFAULT_PS_FILTERS)
    expect(sp.toString()).toBe('')
    expect(parsePsStoreFilters(sp)).toEqual(DEFAULT_PS_FILTERS)
  })

  it('round-trips a fully-populated filter set', () => {
    const f: PsStoreListFilters = {
      area: 'Luzon', brand: 'Foot Locker', sa: 'Cruz, Juan D.', issuesOnly: true, noWindowOnly: true, q: 'trinoma',
    }
    const sp = new URLSearchParams()
    applyPsStoreFilters(sp, f)
    expect(parsePsStoreFilters(sp)).toEqual(f)
    // stable param vocabulary
    expect(sp.get('area')).toBe('Luzon')
    expect(sp.get('brand')).toBe('Foot Locker')
    expect(sp.get('sa')).toBe('Cruz, Juan D.')
    expect(sp.get('issues')).toBe('1')
    expect(sp.get('nowindow')).toBe('1')
    expect(sp.get('q')).toBe('trinoma')
  })

  it('only writes params that differ from default (clean view = clean URL)', () => {
    const sp = new URLSearchParams()
    applyPsStoreFilters(sp, { ...DEFAULT_PS_FILTERS, brand: 'Foot Locker' })
    expect(sp.toString()).toBe('brand=Foot+Locker')
  })

  it('deletes a param when it reverts to default', () => {
    const sp = new URLSearchParams('area=NCR&q=foo')
    applyPsStoreFilters(sp, DEFAULT_PS_FILTERS)
    expect(sp.toString()).toBe('')
  })

  it('accepts any area/brand string at the parse layer — no allow-list (data-driven, validated only by the client select)', () => {
    expect(parsePsStoreFilters(new URLSearchParams('area=Mars')).area).toBe('Mars')
    expect(parsePsStoreFilters(new URLSearchParams('brand=Nonexistent')).brand).toBe('Nonexistent')
  })
})

describe('nowindow filter', () => {
  it('parses ?nowindow=1, writes it, and deletes it when reverted', () => {
    expect(parsePsStoreFilters(new URLSearchParams('nowindow=1')).noWindowOnly).toBe(true)
    expect(parsePsStoreFilters(new URLSearchParams('nowindow=0')).noWindowOnly).toBe(false)
    const sp = new URLSearchParams()
    applyPsStoreFilters(sp, { ...DEFAULT_PS_FILTERS, noWindowOnly: true })
    expect(sp.toString()).toBe('nowindow=1')
    applyPsStoreFilters(sp, DEFAULT_PS_FILTERS)
    expect(sp.toString()).toBe('')
  })
  it('keeps exactly the ids in the set', () => {
    const stores = [store({ id: 'a', name: 'A' }), store({ id: 'b', name: 'B' }), store({ id: 'c', name: 'C' })]
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, noWindowOnly: true }, new Set(['a', 'c']))
    expect(result.map((s) => s.id)).toEqual(['a', 'c'])
  })
  it('is ignored when off, whatever the set holds', () => {
    const stores = [store({ id: 'a', name: 'A' }), store({ id: 'b', name: 'B' })]
    expect(filterPsStores(stores, DEFAULT_PS_FILTERS, new Set(['a'])).map((s) => s.id)).toEqual(['a', 'b'])
  })
  it('describes as "No duty window"', () => {
    expect(describePsStoreFilters({ ...DEFAULT_PS_FILTERS, noWindowOnly: true })).toEqual(['No duty window'])
  })
})

describe('psHasActiveFilters', () => {
  it('is false for defaults, true for any single deviation', () => {
    expect(psHasActiveFilters(DEFAULT_PS_FILTERS)).toBe(false)
    expect(psHasActiveFilters({ ...DEFAULT_PS_FILTERS, q: 'x' })).toBe(true)
    expect(psHasActiveFilters({ ...DEFAULT_PS_FILTERS, issuesOnly: true })).toBe(true)
    expect(psHasActiveFilters({ ...DEFAULT_PS_FILTERS, noWindowOnly: true })).toBe(true)
    expect(psHasActiveFilters({ ...DEFAULT_PS_FILTERS, area: 'NCR' })).toBe(true)
    expect(psHasActiveFilters({ ...DEFAULT_PS_FILTERS, brand: 'Foot Locker' })).toBe(true)
  })
})

describe('psStoreHasFlag', () => {
  it('flags basis:none, drift, and vacancy stores; a clean store is unflagged', () => {
    expect(psStoreHasFlag(store({ id: 'a', name: 'A', basis: 'none' }))).toBe(true)
    expect(psStoreHasFlag(store({ id: 'b', name: 'B', dayDrift: true }))).toBe(true)
    expect(psStoreHasFlag(store({ id: 'c', name: 'C', nightDrift: true }))).toBe(true)
    expect(psStoreHasFlag(store({ id: 'd', name: 'D', slotsTotal: 2, slotsFilled: 1 }))).toBe(true)
    expect(psStoreHasFlag(store({ id: 'e', name: 'E', basis: 'idof', slotsTotal: 2, slotsFilled: 2 }))).toBe(false)
  })
})

describe('filterPsStores — SA filtering', () => {
  const stores = [
    store({ id: '1', name: 'Store One', saRefs: [] }),
    store({ id: '2', name: 'Store Two', saRefs: [ref('Cruz, Juan D.')] }),
    store({ id: '3', name: 'Store Three', saRefs: [ref('Cruz, Juan D. Jr.')] }),
    store({ id: '4', name: 'Store Four', saRefs: [ref('Cruz, Juan D.'), ref('Santos, Ana B.')] }),
  ]

  it("'none' selects only unassigned stores", () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, sa: 'none' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['1'])
  })

  it('an exact SA name selects only stores whose saRefs CONTAINS it', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, sa: 'Cruz, Juan D.' }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['2', '4'])
  })

  it('a name that is a substring of another SA name does NOT match (no string-splitting)', () => {
    // 'Cruz, Juan D.' is a substring of 'Cruz, Juan D. Jr.' but store 3 must
    // not match the exact filter — proves saRefs.some(name match), never a
    // join-then-substring test.
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, sa: 'Cruz, Juan D.' }, NO_IDS)
    expect(result.map((s) => s.id)).not.toContain('3')
  })
})

describe('filterPsStores — area / brand', () => {
  const stores = [
    store({ id: 'a', name: 'A', region: 'NCR', brand: 'Planet Sports' }),
    store({ id: 'b', name: 'B', region: 'Luzon', brand: 'Foot Locker' }),
    store({ id: 'c', name: 'C', region: 'NCR', brand: null }),
  ]

  it('area narrows to an exact region match', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, area: 'NCR' }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['a', 'c'])
  })

  it("brand 'Other' matches a store with brand: null", () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, brand: 'Other' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['c'])
  })

  it('a real brand name matches only stores carrying that exact brand', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, brand: 'Foot Locker' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['b'])
  })
})

describe('filterPsStores — issuesOnly', () => {
  it('keeps only flagged stores (delegates to psStoreHasFlag)', () => {
    const stores = [
      store({ id: 'a', name: 'A', basis: 'none' }),
      store({ id: 'b', name: 'B', basis: 'idof', slotsTotal: 2, slotsFilled: 2 }),
    ]
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, issuesOnly: true }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['a'])
  })
})

describe('filterPsStores — search', () => {
  const stores = [
    store({ id: '1', name: 'PS Balintawak', city: 'Quezon City', brand: 'Planet Sports', saRefs: [] }),
    store({ id: '2', name: 'PS Cubao', city: 'Balintawak Ext.', brand: 'Planet Sports', saRefs: [] }),
    store({ id: '3', name: 'PS Malolos', city: 'Bulacan', brand: 'Foot Locker', saRefs: [ref('Balintawak, Rey')] }),
    store({ id: '4', name: 'PS Fairview', city: 'Quezon City', brand: null, saRefs: [] }),
  ]

  it('matches store name', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, q: 'balintawak' }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['1', '2', '3'])
  })

  it('matches city', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, q: 'bulacan' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['3'])
  })

  it('matches brand', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, q: 'foot locker' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['3'])
  })

  it('matches region', () => {
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, q: 'ncr' }, NO_IDS)
    expect(result.map((s) => s.id).sort()).toEqual(['1', '2', '3', '4'])
  })

  it('matches an SA name', () => {
    // store 3 also matches by name/city; use a needle only the SA carries
    const result = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, q: 'rey' }, NO_IDS)
    expect(result.map((s) => s.id)).toEqual(['3'])
  })
})

describe('describePsStoreFilters — print masthead scope', () => {
  it('is empty for the defaults', () => {
    expect(describePsStoreFilters(DEFAULT_PS_FILTERS)).toEqual([])
  })
  it('names every active filter in reading order', () => {
    const f: PsStoreListFilters = { area: 'Visayas', brand: 'Planet Sports', sa: 'none', issuesOnly: true, noWindowOnly: false, q: 'Cebu' }
    expect(describePsStoreFilters(f)).toEqual(['Visayas', 'Brand: Planet Sports', 'No SA assigned', 'Issues only', 'Search "Cebu"'])
  })
})
