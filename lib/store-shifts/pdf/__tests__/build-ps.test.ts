import { describe, it, expect } from 'vitest'
import { buildAuthView } from '../../auth-view'
import { buildPsStoresPdfData } from '../build-ps'
import type { ShiftRollup } from '../../load-shift-rollup'
import type { BrandMatrix } from '../../brand-matrix'
import { PS_CONFIG } from '../../clients'
import { DEFAULT_PS_FILTERS } from '../../ps-store-filters'
import { temporaryNote, closedStoresNote } from '../../auth-labels'

// Minimal but shape-accurate rollup + matrix fixtures.
const matrix: BrandMatrix = {
  areas: ['NCR', 'Luzon'],
  rows: [
    { brand: 'Planet Sports', cells: { NCR: 3, Luzon: 1 }, total: 4, siteCount: 4 },
    { brand: 'Foot Locker', cells: { NCR: 2, Luzon: 0 }, total: 2, siteCount: 2 },
  ],
  areaTotals: { NCR: 5, Luzon: 1 },
  grandTotal: 6,
  totalSites: 6,
}

function mkRollup(): ShiftRollup {
  const roll = {
    refDate: '2026-07-03',
    // 2 of the 3 listed stores have a post (Trinoma has no authorization) — distinctStores counts stores with a post.
    summary: { totalPosts: 6, distinctStores: 2, regions: [], hoursPresent: [] },
    agg: {
      idofPosts: [],
      authManHours: [{ region: 'Combined', cell: { ds: 72, ns: 0, total: 72 } }],
      manHours: [{ region: 'Combined', cell: { ds: 24, ns: 0, total: 24 } }],
      relievers: [
        { region: 'NCR', cell: { ds: 1, ns: 0, total: 1 } },
        { region: 'Combined', cell: { ds: 1.2, ns: 0, total: 1.2 } },
      ],
      relieverTotal: 1.2,
      slotsFilled: 5,
      slotsTotal: 6,
      vacancies: 1,
    },
    perStore: [
      {
        id: 'a', name: 'PS MOA', city: 'Pasay', region: 'NCR', basis: 'idof',
        authDayToday: 2, authNightToday: 0, netRelieverTotal: 0.4, relieverRatio: '5:1',
        slotsFilled: 1, slotsTotal: 2, guards: [{ name: 'Dela Cruz', phone: '0917' }],
        dayDrift: false, nightDrift: false, dayHours: null, nightHours: null,
        dayWindow: null, nightWindow: null, brand: 'Planet Sports',
        windowState: { day: 'blank', night: 'blank' },
        saRefs: [{ name: 'Dela Cruz, Juan M.', employeeId: 'e-a' }],
      },
      {
        id: 'b', name: 'Foot Locker Trinoma', city: 'QC', region: 'Luzon', basis: 'none',
        authDayToday: 1, authNightToday: 0, netRelieverTotal: 0, relieverRatio: null,
        slotsFilled: 0, slotsTotal: 1, guards: [],
        dayDrift: false, nightDrift: false, dayHours: null, nightHours: null,
        dayWindow: null, nightWindow: null, brand: 'Foot Locker',
        windowState: { day: 'blank', night: 'blank' },
        saRefs: [],
      },
      {
        id: 'c', name: 'PS Generic Store', city: 'Manila', region: 'NCR', basis: 'window',
        authDayToday: 1, authNightToday: 0, netRelieverTotal: 0.2, relieverRatio: '5:1',
        slotsFilled: 1, slotsTotal: 1, guards: [],
        dayDrift: false, nightDrift: false, dayHours: 8, nightHours: null,
        dayWindow: '08:00-16:00', nightWindow: null, brand: null,
        windowState: { day: 'complete', night: 'blank' },
        saRefs: [{ name: 'Santos, Ana B.', employeeId: null }],
      },
    ],
    dq: [
      { store: 'PS MOA', region: 'NCR', detail: 'Missing duty window', kind: 'idof_no_window', detId: 'a', shift: 'ds' },
      { store: 'Foot Locker Trinoma', region: 'Luzon', detail: 'No authorization data', kind: 'no_idof', detId: 'b', shift: 'ds' },
    ],
  } as unknown as ShiftRollup
  return { ...roll, auth: buildAuthView({ rollup: roll, idofsByDet: new Map(), asOf: roll.refDate, isToday: true }) }
}

describe('buildPsStoresPdfData', () => {
  it('carries refDate and day-only KPI totals (authorized man-hours)', () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
    expect(out.refDate).toBe('2026-07-03')
    expect(out.totals.posts).toBe(6)
    expect(out.totals.stores).toBe(2)
    expect(out.totals.storesListed).toBe(3)
    expect(out.totals.authManHours).toBe(72)
    expect(out.totals.vacancies).toBe(1)
    expect(out.totals.relievers).toBe('1.2')
  })

  it('totals.stores is the with-a-post count; totals.storesListed is the whole non-terminated list, even for a filtered export', () => {
    const full = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
    expect(full.totals).toMatchObject({ stores: 2, storesListed: 3 })
    const filtered = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG, { ...DEFAULT_PS_FILTERS, sa: 'none' })
    expect(filtered.stores).toHaveLength(1)
    expect(filtered.totals).toMatchObject({ stores: 2, storesListed: 3 })
    expect(filtered.filterNote).toContain('1 of 3 stores')
  })

  it('emits a brand×area matrix with an area header, per-row totals and an all-brands footer', () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
    expect(out.matrixAreas).toEqual(['NCR', 'Luzon'])
    expect(out.matrixRows[0]).toMatchObject({ brand: 'Planet Sports', cells: [3, 1], total: 4, siteCount: 4 })
    expect(out.matrixFooter).toMatchObject({ cells: [5, 1], grandTotal: 6, totalSites: 6 })
  })

  it('emits IDOF-authorized store rows (authorized-today + basis, not window hours) for the FULL unfiltered list', () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
    expect(out.stores).toHaveLength(3)
    expect(out.stores[0]).toMatchObject({ name: 'PS MOA', region: 'NCR', authorized: 2, basis: 'IDOF', coverage: '1/2' })
  })

  it('passes through DQ items for the FULL unfiltered list', () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
    expect(out.dq).toEqual([
      { store: 'PS MOA', region: 'NCR', detail: 'Missing duty window' },
      { store: 'Foot Locker Trinoma', region: 'Luzon', detail: 'No authorization data' },
    ])
  })

  it('filterNote is null when no filter is active', () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
    expect(out.filterNote).toBeNull()
    expect(out.filterNote).toBe(buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG, DEFAULT_PS_FILTERS).filterNote)
  })

  it('filters the store list + dq to the area filter and sets filterNote, WITHOUT touching the summary tables', () => {
    const roll = mkRollup()
    const out = buildPsStoresPdfData(roll, matrix, PS_CONFIG, { ...DEFAULT_PS_FILTERS, area: 'NCR' })
    expect(out.stores.map((s) => s.name)).toEqual(['PS MOA', 'PS Generic Store'])
    expect(out.dq.map((d) => d.store)).toEqual(['PS MOA'])
    expect(out.filterNote).toBe('Store list filtered — NCR · 2 of 3 stores. Summary tables above cover all 3 stores.')
    // the summary tables are whole-client aggregates, untouched by the filter
    const base = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    expect(out.matrixAreas).toEqual(base.matrixAreas)
    expect(out.matrixRows).toEqual(base.matrixRows)
    expect(out.matrixFooter).toEqual(base.matrixFooter)
    expect(out.manHours).toEqual(base.manHours)
    expect(out.relievers).toEqual(base.relievers)
    expect(out.totals).toEqual(base.totals)
  })

  it('filters by brand, treating a null brand as "Other"', () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG, { ...DEFAULT_PS_FILTERS, brand: 'Other' })
    expect(out.stores.map((s) => s.name)).toEqual(['PS Generic Store'])
    expect(out.filterNote).toBe('Store list filtered — Other · 1 of 3 stores. Summary tables above cover all 3 stores.')
  })

  it('noWindowOnly keeps the window-coverage problem stores and says so in filterNote', () => {
    const base = mkRollup()
    // MOA: authorized day shift, blank window (fillable). Trinoma: no authorization at all. Generic: windowed.
    const roll = { ...base, dq: [{ ...base.dq[0], shift: 'day' }, base.dq[1]] } as ShiftRollup
    const out = buildPsStoresPdfData(roll, matrix, PS_CONFIG, { ...DEFAULT_PS_FILTERS, noWindowOnly: true })
    expect(out.stores.map((s) => s.name)).toEqual(['PS MOA', 'Foot Locker Trinoma'])
    expect(out.filterNote).toBe('Store list filtered — No duty window · 2 of 3 stores. Summary tables above cover all 3 stores.')
  })

  it("sa: 'none' describes as 'No SA assigned' in filterNote", () => {
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG, { ...DEFAULT_PS_FILTERS, sa: 'none' })
    expect(out.stores.map((s) => s.name)).toEqual(['Foot Locker Trinoma'])
    expect(out.filterNote).toBe('Store list filtered — No SA assigned · 1 of 3 stores. Summary tables above cover all 3 stores.')
  })

  it('combines multiple active filter dimensions in filterNote, in a stable order', () => {
    // PS MOA is the only NCR store with a vacancy (1/2 slots filled), so
    // area + issuesOnly + q together narrow to exactly it.
    const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG, {
      ...DEFAULT_PS_FILTERS, area: 'NCR', issuesOnly: true, q: 'moa',
    })
    expect(out.stores.map((s) => s.name)).toEqual(['PS MOA'])
    expect(out.filterNote).toBe('Store list filtered — NCR · Issues only · Search: "moa" · 1 of 3 stores. Summary tables above cover all 3 stores.')
  })

  describe('authorized as of a past date', () => {
    // today's agg says 72 man-hours / 1.2 relievers; the 2026-06-01 ledger said 36 / 0.6
    function asOfRoll(): ShiftRollup {
      const roll = mkRollup()
      return {
        ...roll,
        auth: {
          ...roll.auth,
          asOf: '2026-06-01', isToday: false,
          authManHours: [{ region: 'Combined', cell: { day: 36, night: 0, total: 36 } }],
          relievers: [{ region: 'NCR', cell: { ds: 0.5, ns: 0, total: 0.5 } }, { region: 'Combined', cell: { ds: 0.6, ns: 0, total: 0.6 } }],
          relieverTotal: 0.6,
        },
      }
    }
    it('prints the Authorized man-hours column + relievers from the as-of view; the KPI strip and store list stay today', () => {
      const out = buildPsStoresPdfData(asOfRoll(), matrix, PS_CONFIG)
      expect(out.authAsOf).toBe('2026-06-01')
      expect(out.authIsToday).toBe(false)
      expect(out.manHours).toEqual([{ region: 'Combined', scheduled: 24, authorized: 36, delta: -12 }])
      expect(out.relievers).toEqual([{ region: 'NCR', total: '0.5' }, { region: 'Combined', total: '0.6' }])
      expect(out.totals.authManHours).toBe(72)
      expect(out.totals.relievers).toBe('1.2')
      expect(out.refDate).toBe('2026-07-03')
      expect(out.stores[0]).toMatchObject({ name: 'PS MOA', authorized: 2 })
    })
    it('a today view reports authIsToday with the roster date', () => {
      const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
      expect(out.authAsOf).toBe('2026-07-03')
      expect(out.authIsToday).toBe(true)
    })
  })

  describe('man-hours rows cover cohort-only regions (F1)', () => {
    it('a closed-since store in "Other" with no current store there still gets a row, scheduled 0, and the rows add up to Combined', () => {
      const roll = mkRollup()
      const past: ShiftRollup = {
        ...roll,
        auth: {
          ...roll.auth, asOf: '2026-06-01', isToday: false,
          authManHours: [
            { region: 'NCR', cell: { day: 12, night: 0, total: 12 } },
            { region: 'Other', cell: { day: 12, night: 0, total: 12 } },
            { region: 'Combined', cell: { day: 24, night: 0, total: 24 } },
          ],
        },
      }
      const out = buildPsStoresPdfData(past, matrix, PS_CONFIG)
      // today's agg only has Combined; NCR + Other come from the cohort, config regions first
      expect(out.manHours.map((m) => m.region)).toEqual(['NCR', 'Other', 'Combined'])
      expect(out.manHours.find((m) => m.region === 'Other')).toEqual({ region: 'Other', scheduled: 0, authorized: 12, delta: -12 })
      const parts = out.manHours.filter((m) => m.region !== 'Combined')
      expect(parts.reduce((n, m) => n + m.authorized, 0)).toBe(out.manHours.find((m) => m.region === 'Combined')!.authorized)
    })
  })

  describe('filterNote names both cohorts off-today (F2)', () => {
    const filters = { ...DEFAULT_PS_FILTERS, area: 'NCR' }
    it('today: the existing sentence, unchanged', () => {
      expect(buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG, filters).filterNote)
        .toBe('Store list filtered — NCR · 2 of 3 stores. Summary tables above cover all 3 stores.')
    })
    it('a past date: scheduled figures cover today’s stores, authorized figures the stores open on the as-of date', () => {
      const roll = mkRollup()
      const stores = [{}, {}, {}, {}, {}, {}, {}] as ShiftRollup['auth']['stores']
      const past: ShiftRollup = { ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false, stores } }
      expect(buildPsStoresPdfData(past, matrix, PS_CONFIG, filters).filterNote).toBe(
        'Store list filtered — NCR · 2 of 3 stores. Summary tables above: scheduled figures cover today’s 3 stores; authorized figures cover the 7 stores open on Jun 1, 2026.',
      )
    })
  })

  describe('coverageNote', () => {
    it('summarises the duty-window problems (headline + clauses, no strong-evidence count)', () => {
      const base = mkRollup()
      // MOA: authorized day shift, blank window (fillable). Trinoma: no authorization. Generic: windowed.
      const roll = { ...base, dq: [{ ...base.dq[0], shift: 'day' }, base.dq[1]] } as ShiftRollup
      expect(buildPsStoresPdfData(roll, matrix, PS_CONFIG).coverageNote).toBe(
        'Scheduled fully covers 1 of 3 stores. 1 can be filled in bulk · 1 has no authorization',
      )
    })
    it('is null when every store is covered', () => {
      const base = mkRollup()
      const roll = { ...base, perStore: base.perStore.map((s) => ({ ...s, basis: 'window' })), dq: [] } as unknown as ShiftRollup
      expect(buildPsStoresPdfData(roll, matrix, PS_CONFIG).coverageNote).toBeNull()
    })
    it('starts "Duty windows today:" on an off-today roll', () => {
      const base = mkRollup()
      const roll = { ...base, dq: [{ ...base.dq[0], shift: 'day' }, base.dq[1]], auth: { ...base.auth, asOf: '2026-06-01', isToday: false } } as ShiftRollup
      expect(buildPsStoresPdfData(roll, matrix, PS_CONFIG).coverageNote).toBe(
        'Duty windows today: Scheduled fully covers 1 of 3 stores. 1 can be filled in bulk · 1 has no authorization',
      )
    })
  })

  describe('temporary / closed-store notes', () => {
    it('are null when there is nothing to say', () => {
      const out = buildPsStoresPdfData(mkRollup(), matrix, PS_CONFIG)
      expect(out.tempNote).toBeNull()
      expect(out.closedNote).toBeNull()
    })
    it('tempNote carries temporaryNote(auth.temporary); closedNote carries closedStoresNote off-today', () => {
      const roll = mkRollup()
      const past: ShiftRollup = {
        ...roll,
        auth: {
          ...roll.auth, asOf: '2026-06-01', isToday: false,
          temporary: { augment: 4, reduce: 0, stores: 1 }, closedSince: 1, undatedClosed: 2,
        },
      }
      const out = buildPsStoresPdfData(past, matrix, PS_CONFIG)
      expect(out.tempNote).toBe(temporaryNote({ augment: 4, reduce: 0, stores: 1 }))
      expect(out.tempNote).toContain('+4 temporary augmentation')
      expect(out.closedNote).toBe(closedStoresNote(1, 2))
      expect(out.closedNote).toContain('2 closed stores have no termination date')
    })
    it('closedNote also says how many stores were left out for a recorded closed period', () => {
      const roll = mkRollup()
      const out = buildPsStoresPdfData({ ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false, closedPeriod: 1 } }, matrix, PS_CONFIG)
      expect(out.closedNote).toBe(closedStoresNote(0, 0, 1))
      expect(out.closedNote).toContain('1 store was closed on that date (it reopened later) and is left out.')
    })
    it('closedNote stays null on a today view even if the counts are set', () => {
      const roll = mkRollup()
      const out = buildPsStoresPdfData({ ...roll, auth: { ...roll.auth, closedSince: 3, undatedClosed: 1 } }, matrix, PS_CONFIG)
      expect(out.closedNote).toBeNull()
    })
  })
})
