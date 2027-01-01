import { describe, expect, it } from 'vitest'
import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { filterPsStores, DEFAULT_PS_FILTERS } from '@/lib/store-shifts/ps-store-filters'
import { filterStores, DEFAULT_STORE_FILTERS } from '@/lib/store-shifts/store-filters'
import { TERRITORY_CLIENTS } from '../clients'
import { groupOptions, regionOptions } from '../region'
import {
  DEFAULT_LIST_FILTERS, filterListStores, groupBySa, joinStores, nearestStores, parseListFilters, sortGroups,
  writeListFilters, type TerritoryListFilters,
} from '../store-list'
import type { ClassifiedStore, StoreAssignee, TerritoryRollup, TerritoryStore } from '../types'

const { mcdo, planet_sports: ps } = TERRITORY_CLIENTS
const SA_A: StoreAssignee = { kind: 'sa', employeeId: 'a' }
const saNames = new Map([['a', 'Ana Reyes'], ['b', 'Ben Cruz']])

const cs = (id: string, assignee: StoreAssignee, over: Partial<TerritoryStore> = {}): ClassifiedStore => ({
  assignee,
  store: {
    detachmentId: id, name: `Store ${id}`, storeCode: `C-${id}`, status: 'operational', lat: 14, lng: 121, area: 'NCR',
    city: null, storeRegion: null, saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [],
    needsReview: assignee.kind === 'needs_review', needsReviewReason: null, ...over,
  },
})

const roll = (id: string, over: Partial<StoreRollup> = {}): StoreRollup => ({
  id, name: `Store ${id}`, city: null, region: 'NCR', area: 'NCR', saRefs: [], franchiseOwner: null, relieverRatio: null,
  brand: null, basis: 'window', dayHours: 12, nightHours: null, dayWindow: '07:00-19:00', nightWindow: null,
  windowState: { day: 'complete', night: 'blank' }, hasDayPostIdof: true, hasNightPostIdof: false, authDayToday: 1,
  authNightToday: 0, dayDrift: false, nightDrift: false, netRelieverDs: 0, netRelieverNs: 0, netRelieverTotal: 0,
  authManHoursDay: 0, authManHoursNight: 0, slotsTotal: 1, slotsFilled: 1, vacancies: 0, guards: [], ...over,
})

const loaded = (stores: StoreRollup[], over: Partial<Extract<TerritoryRollup, { ok: true }>> = {}): TerritoryRollup => ({
  ok: true, stores, dq: [], noWindowIds: [], shiftCounts: {}, phonesUnavailable: false, storeGroups: null, ...over,
})

describe('joinStores', () => {
  it('joins by id: a two-SA store shows both, an unknown roll-up store is kept, a saved name is never linked', () => {
    const list = joinStores(
      [
        cs('two', { kind: 'needs_review' }, { saEmployeeIds: ['a', 'b'] }),
        cs('saved', { kind: 'unassigned' }, { name: 'Same Name' }),
        cs('bare', SA_A),
      ],
      loaded([
        roll('saved', { saRefs: [{ name: 'Carla Saved', employeeId: null }] }),
        // same NAME as a territory store, different id: must not be joined to it
        roll('stray', { name: 'Same Name', saRefs: [{ name: 'Dina Saved', employeeId: null }] }),
      ]),
    )
    expect(list.map((s) => [s.id, s.assignee.kind])).toEqual([
      ['two', 'needs_review'], ['saved', 'unassigned'], ['bare', 'sa'], ['stray', 'not_in_territories'],
    ])
    expect(list[0].saEmployeeIds).toEqual(['a', 'b'])
    expect(list[1].savedSaName).toBe('Carla Saved')
    expect(list[3].savedSaName).toBe('Dina Saved')
    expect(list[2].roll).toBeNull()
    expect(joinStores([cs('bare', SA_A)], null)[0].roll).toBeNull()
  })
})

describe('filterListStores', () => {
  const rolls = [
    roll('1', { brand: 'Skechers' }),
    roll('2', { nightHours: 10, dayHours: null, brand: 'Converse' }),
    roll('3', { dayDrift: true }),
    roll('4', { basis: 'none', dayHours: null, dayWindow: null }),
    roll('5', { slotsFilled: 0, vacancies: 1, dayHours: 10, nightHours: 12 }),
    roll('6'),
  ]
  const dq = [{ detId: '6', store: 'Store 6', region: 'NCR', shift: 'day' as const, kind: 'no_idof' as const, detail: 'x', saRefs: [] }]
  const noWindowIds = ['4']
  const list = joinStores(rolls.map((r) => cs(r.id, SA_A)), loaded(rolls, { dq, noWindowIds }))
  const ids = (f: Partial<TerritoryListFilters>, client = mcdo, rollup: TerritoryRollup | null = loaded(rolls, { dq, noWindowIds })) =>
    filterListStores(list, { ...DEFAULT_LIST_FILTERS, ...f }, { client, saNames, rollup }).map((s) => s.id)

  // A Dashboard drill opens Territories filtered: the two must pick the same stores.
  it.each([
    { shift: 'day' }, { shift: 'night' }, { hours: 10 }, { shift: 'night', hours: 10 }, { shift: 'day', hours: 10 },
    { issuesOnly: true }, { noWindowOnly: true },
  ] as const)('McDonald\'s %o picks what the Dashboard filter picks', (f) => {
    const dashboard = filterStores(rolls, dq, { ...DEFAULT_STORE_FILTERS, ...f }, new Set(noWindowIds)).map((s) => s.id)
    expect(ids(f)).toEqual(dashboard)
  })

  it.each([{ brand: 'Skechers' }, { brand: 'Other' }, { issuesOnly: true }, { noWindowOnly: true }])(
    'Planet Sports %o picks what the Dashboard filter picks',
    (f) => {
      const dashboard = filterPsStores(rolls, { ...DEFAULT_PS_FILTERS, ...f }, new Set(noWindowIds)).map((s) => s.id)
      expect(ids(f, ps)).toEqual(dashboard)
    },
  )

  // The Planet Sports Dashboard's search finds a store by its area name; a drill across must not lose those rows.
  it('search matches the area name for Planet Sports only, as its Dashboard list does', () => {
    const dashboard = filterPsStores(rolls, { ...DEFAULT_PS_FILTERS, q: 'ncr' }, new Set(noWindowIds)).map((s) => s.id)
    expect(dashboard).toHaveLength(6)
    expect(ids({ q: 'ncr' }, ps)).toEqual(dashboard)
    expect(ids({ q: 'ncr' }, ps, null)).toEqual(dashboard)
    expect(ids({ q: 'ncr' })).toEqual([])
  })

  it('does not empty the list while the roll-up is missing, and searches code and SA name', () => {
    expect(ids({ issuesOnly: true, shift: 'night' }, mcdo, null)).toHaveLength(6)
    expect(ids({ issuesOnly: true }, mcdo, { ok: false })).toHaveLength(6)
    expect(ids({ q: 'c-3' })).toEqual(['3'])
    expect(ids({ q: 'ana reyes' })).toHaveLength(6)
    // A store only the roll-up knows is found by the listed SA it shows.
    const outside = joinStores([], loaded([roll('x', { saRefs: [{ name: 'Ben Rollup', employeeId: 'b' }] })]))
    const found = filterListStores(outside, { ...DEFAULT_LIST_FILTERS, q: 'ben cruz' }, { client: mcdo, saNames, rollup: null })
    expect(found.map((s) => s.id)).toEqual(['x'])
  })

  it('URL keys round-trip; defaults, garbage and the other client\'s keys are dropped', () => {
    const stores = [cs('1', SA_A).store]
    const options = { regions: regionOptions(stores, mcdo.regionGroup), groups: groupOptions(stores), brands: ['Skechers'] }
    const query = 'region=Region+3&shift=night&hrs=12&issues=1&nowindow=1&q=x'
    const sp = new URLSearchParams(`proposal=p&brand=all`)
    writeListFilters(sp, parseListFilters(new URLSearchParams(`${query}&brand=Skechers`), mcdo, options), mcdo)
    expect(sp.toString()).toBe(`proposal=p&${query}`)
    const bad = new URLSearchParams('region=zzz&shift=dusk&hrs=-1&brand=Nope&issues=yes')
    expect(parseListFilters(bad, mcdo, options)).toEqual(DEFAULT_LIST_FILTERS)
    expect(parseListFilters(bad, ps, options)).toEqual(DEFAULT_LIST_FILTERS)
    expect(parseListFilters(new URLSearchParams(query), ps, options)).toMatchObject({ shift: 'all', hours: 'all' })
  })
})

describe('groupBySa / sortGroups / nearestStores', () => {
  const classified = [
    cs('1', SA_A), cs('2', SA_A, { lat: null, lng: null }), cs('3', { kind: 'sa', employeeId: 'b' }, { lat: 14.1 }),
    cs('4', { kind: 'unassigned' }, { lat: 15 }), cs('5', { kind: 'needs_review' }, { lat: 16 }),
    cs('6', { kind: 'label', label: 'New hire' }, { lat: 17 }),
  ]
  const rolls = ['1', '2', '3', '4', '5', '6', 'stray'].map((id) => roll(id, { vacancies: id === '3' ? 2 : 0 }))
  const shiftCounts = { '1': { day: 1, night: 1 }, '2': { day: 1, night: 0 } }

  it('totals each store once per group, in bucket order, without dropping a store that has no location', () => {
    const rollup = loaded(rolls, { shiftCounts })
    const list = joinStores(classified, rollup)
    const groups = groupBySa([...list, list[0]], { client: mcdo, saNames, rollup })
    expect(groups.map((g) => g.key)).toEqual(['a', 'b', 'label:New hire', 'unassigned', 'needs_review', 'not_in_territories'])
    expect(groups[0].totals).toMatchObject({ stores: 2, dayPosts: 2, nightPosts: 1, manHours: 24, unfilled: 0 })
    expect(groups[0].unmappedCount).toBe(1)
    expect(sortGroups(groups, 'unfilled').map((g) => g.key).slice(0, 2)).toEqual(['b', 'a'])
  })

  it('gives null, never 0, for every figure while the roll-up is missing', () => {
    const groups = groupBySa(joinStores(classified, null), { client: mcdo, saNames, rollup: null })
    expect(groups[0].totals).toEqual({
      stores: 2, dayPosts: null, nightPosts: null, manHours: null, relievers: null, unfilled: null, dqCount: null,
    })
  })

  // A sum that leaves out a store the roll-up lacks reads as that SA's whole load.
  it('gives null, never a partial sum, for a group holding a store the loaded roll-up lacks', () => {
    const rollup = loaded(rolls.filter((r) => r.id !== '2'), { shiftCounts })
    const [ana, ben] = groupBySa(joinStores(classified, rollup), { client: mcdo, saNames, rollup })
    expect(ana.totals).toMatchObject({ stores: 2, dayPosts: null, nightPosts: null, manHours: null, relievers: null, unfilled: null })
    expect(ben.totals).toMatchObject({ stores: 1, manHours: 12, unfilled: 2 })
  })

  it('names the closest stores, never itself or one without a location', () => {
    const list = joinStores(classified, null)
    expect(nearestStores('1', list).map((s) => s.id)).toEqual(['3', '4', '5'])
    expect(nearestStores('2', list)).toEqual([])
  })
})
