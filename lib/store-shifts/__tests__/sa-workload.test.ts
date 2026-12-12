import { describe, it, expect } from 'vitest'
import { buildSaWorkload, buildSaDrillDown, buildStoreShiftCounts, sortSaWorkload } from '../sa-workload'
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

function dqItem(over: Partial<DqItem> & { detId: string }): DqItem {
  return {
    detId: over.detId,
    store: over.store ?? `Store ${over.detId}`,
    region: over.region ?? 'NCR',
    shift: over.shift ?? 'day',
    kind: over.kind ?? 'hours_drift',
    detail: over.detail ?? 'x',
    saRefs: over.saRefs ?? [],
  }
}

describe('buildSaWorkload', () => {
  it('counts a store with two SAs (day + night) under BOTH buckets', () => {
    const stores = [
      store({ id: 'a', name: 'Store A', saRefs: [ref('Cruz, Juan D.'), ref('Reyes, Ana M.')] }),
    ]
    const out = buildSaWorkload(stores, [])
    expect(out.find((w) => w.sa === 'Cruz, Juan D.')?.stores).toBe(1)
    expect(out.find((w) => w.sa === 'Reyes, Ana M.')?.stores).toBe(1)
  })

  it('sums the per-store vacancies per SA across their stores: an over-filled store never offsets another', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 3, slotsFilled: 1, vacancies: 2 }), // 2 vacant
      store({ id: 'b', name: 'B', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 2, slotsFilled: 4 }), // over-filled: 0 vacant, must not cancel A's
      store({ id: 'c', name: 'C', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 0, slotsFilled: 0 }), // 0, never negative
    ]
    const out = buildSaWorkload(stores, [])
    const w = out.find((x) => x.sa === 'Cruz, Juan D.')!
    expect(w.stores).toBe(3)
    expect(w.vacancies).toBe(2)
  })

  it('attributes dq items to an SA bucket by detId membership', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')] }),
      store({ id: 'b', name: 'B', saRefs: [ref('Reyes, Ana M.')] }),
    ]
    const dq = [
      dqItem({ detId: 'a', kind: 'hours_drift' }),
      dqItem({ detId: 'a', kind: 'window_no_idof' }),
      dqItem({ detId: 'b', kind: 'hours_drift' }),
    ]
    const out = buildSaWorkload(stores, dq)
    expect(out.find((w) => w.sa === 'Cruz, Juan D.')?.dqCount).toBe(2)
    expect(out.find((w) => w.sa === 'Reyes, Ana M.')?.dqCount).toBe(1)
  })

  it('omits the unassigned bucket entirely when no store is unassigned', () => {
    const stores = [store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')] })]
    const out = buildSaWorkload(stores, [])
    expect(out.some((w) => w.sa === null)).toBe(false)
  })

  it('includes the unassigned bucket, sorted LAST, even when it has the most stores', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')] }),
      store({ id: 'b', name: 'B', saRefs: [] }),
      store({ id: 'c', name: 'C', saRefs: [] }),
      store({ id: 'd', name: 'D', saRefs: [] }),
    ]
    const out = buildSaWorkload(stores, [])
    expect(out.at(-1)?.sa).toBeNull()
    expect(out.at(-1)?.stores).toBe(3)
  })

  it('sorts by stores DESC, then name A→Z on ties', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Zelvano, Liz T.')] }),          // 1 store
      store({ id: 'b', name: 'B', saRefs: [ref('Alonzo, Rey P.')] }),          // 1 store
      store({ id: 'c', name: 'C', saRefs: [ref('Bautista, Mae C.')] }),
      store({ id: 'd', name: 'D', saRefs: [ref('Bautista, Mae C.')] }),        // 2 stores total
    ]
    const out = buildSaWorkload(stores, [])
    expect(out.map((w) => w.sa)).toEqual(['Bautista, Mae C.', 'Alonzo, Rey P.', 'Zelvano, Liz T.'])
  })

  it('takes the employeeId from the first ref that has one, per name bucket', () => {
    const stores = [
      // 'Cruz, Juan D.' resolved via the sa_name_raw fallback here (no id) …
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.', null)] }),
      // … but resolved via a real supervisor row (with an id) at another store.
      store({ id: 'b', name: 'B', saRefs: [ref('Cruz, Juan D.', 'e-cruz')] }),
    ]
    const out = buildSaWorkload(stores, [])
    expect(out.find((w) => w.sa === 'Cruz, Juan D.')?.employeeId).toBe('e-cruz')
  })

  it('sets employeeId null for the unassigned bucket', () => {
    const stores = [store({ id: 'a', name: 'A', saRefs: [] })]
    const out = buildSaWorkload(stores, [])
    expect(out.find((w) => w.sa === null)?.employeeId).toBeNull()
  })
})

describe('buildSaDrillDown', () => {
  it('selects only stores whose saRefs include the given name', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')] }),
      store({ id: 'b', name: 'B', saRefs: [ref('Reyes, Ana M.')] }),
      store({ id: 'c', name: 'C', saRefs: [ref('Cruz, Juan D.'), ref('Reyes, Ana M.')] }),
    ]
    const out = buildSaDrillDown('Cruz, Juan D.', stores, [])
    expect(out.stores.map((s) => s.id).sort()).toEqual(['a', 'c'])
  })

  it('sa === null selects stores with an empty saRefs (unassigned)', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')] }),
      store({ id: 'b', name: 'B', saRefs: [] }),
      store({ id: 'c', name: 'C', saRefs: [] }),
    ]
    const out = buildSaDrillDown(null, stores, [])
    expect(out.sa).toBeNull()
    expect(out.stores.map((s) => s.id).sort()).toEqual(['b', 'c'])
  })

  it('never assigns an employeeId for the unassigned bucket', () => {
    const stores = [store({ id: 'a', name: 'A', saRefs: [] })]
    const out = buildSaDrillDown(null, stores, [])
    expect(out.employeeId).toBeNull()
  })

  it('takes employeeId from the first matched store carrying one', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.', null)] }),
      store({ id: 'b', name: 'B', saRefs: [ref('Cruz, Juan D.', 'e-cruz')] }),
    ]
    const out = buildSaDrillDown('Cruz, Juan D.', stores, [])
    expect(out.employeeId).toBe('e-cruz')
  })

  it('filters dq items to the matched stores by detId membership', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')] }),
      store({ id: 'b', name: 'B', saRefs: [ref('Reyes, Ana M.')] }),
    ]
    const dq = [
      dqItem({ detId: 'a', kind: 'hours_drift' }),
      dqItem({ detId: 'a', kind: 'window_no_idof' }),
      dqItem({ detId: 'b', kind: 'hours_drift' }),
    ]
    const out = buildSaDrillDown('Cruz, Juan D.', stores, dq)
    expect(out.dq).toHaveLength(2)
    expect(out.dq.every((d) => d.detId === 'a')).toBe(true)
  })

  it('sums vacancies across matched stores, never negative', () => {
    const stores = [
      store({ id: 'a', name: 'A', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 3, slotsFilled: 1, vacancies: 2 }),
      store({ id: 'b', name: 'B', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 0, slotsFilled: 0 }),
    ]
    const out = buildSaDrillDown('Cruz, Juan D.', stores, [])
    expect(out.vacancies).toBe(2)
  })

  it('sorts matched stores vacancies-first, then name A→Z', () => {
    const stores = [
      store({ id: 'z', name: 'Zamora Branch', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 2, slotsFilled: 2 }), // full
      store({ id: 'a', name: 'Alonzo Branch', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 2, slotsFilled: 2 }), // full
      store({ id: 'm', name: 'Mid Branch', saRefs: [ref('Cruz, Juan D.')], slotsTotal: 3, slotsFilled: 1 }), // vacant
    ]
    const out = buildSaDrillDown('Cruz, Juan D.', stores, [])
    expect(out.stores.map((s) => s.id)).toEqual(['m', 'a', 'z'])
  })
})

describe('extended workload metrics', () => {
  const a = store({ id: 'a', name: 'A', saRefs: [ref('Cruz')], dayHours: 12, nightHours: 12, authManHoursDay: 12, authManHoursNight: 11.5, netRelieverTotal: 0.5, slotsTotal: 2, slotsFilled: 1, vacancies: 1 })
  const b = store({ id: 'b', name: 'B', saRefs: [ref('Cruz'), ref('Diaz')], dayHours: 10, authManHoursDay: 10, netRelieverTotal: 0.25 })
  const c = store({ id: 'c', name: 'C', saRefs: [], dayHours: 9 })
  const counts = buildStoreShiftCounts([
    { detachmentId: 'a', shift: 'day' }, { detachmentId: 'a', shift: 'night' },
    { detachmentId: 'b', shift: 'day' }, { detachmentId: 'c', shift: 'day' },
  ])

  it('buildStoreShiftCounts tallies rows per store and shift', () => {
    expect(counts).toEqual({ a: { day: 1, night: 1 }, b: { day: 1, night: 0 }, c: { day: 1, night: 0 } })
  })
  it('sums store-shifts, scheduled + authorized man-hours and relievers per SA (double-count rule kept)', () => {
    const w = buildSaWorkload([a, b, c], [], counts)
    expect(w.find((x) => x.sa === 'Cruz')).toMatchObject({ stores: 2, dayShifts: 2, nightShifts: 1, schedManHours: 34, authManHours: 33.5, relievers: 0.75, vacancies: 1 })
    expect(w.find((x) => x.sa === 'Diaz')).toMatchObject({ stores: 1, dayShifts: 1, nightShifts: 0, schedManHours: 10 })
    expect(w.at(-1)).toMatchObject({ sa: null, stores: 1, dayShifts: 1 })
  })
  it('without shiftCounts the store-shift columns are 0 (old callers)', () => {
    expect(buildSaWorkload([a], [])[0]).toMatchObject({ dayShifts: 0, nightShifts: 0 })
  })
  it('sortSaWorkload: by any column, unassigned always last, name tiebreak', () => {
    const w = buildSaWorkload([a, b, c], [], counts)
    expect(sortSaWorkload(w, 'schedManHours', -1).map((x) => x.sa)).toEqual(['Cruz', 'Diaz', null])
    expect(sortSaWorkload(w, 'schedManHours', 1).map((x) => x.sa)).toEqual(['Diaz', 'Cruz', null])
    expect(sortSaWorkload(w, 'sa', -1).map((x) => x.sa)).toEqual(['Diaz', 'Cruz', null])
  })
})
