import { describe, it, expect } from 'vitest'
import { buildStoresPdfData } from '../pdf/build'
import { buildAuthView } from '../auth-view'
import type { ShiftRollup } from '../load-shift-rollup'
import { MCDO_CONFIG } from '../clients'
import { DEFAULT_STORE_FILTERS } from '../store-filters'
import { temporaryNote, closedStoresNote } from '../auth-labels'

function mkRollup(): ShiftRollup {
  const roll: Omit<ShiftRollup, 'auth'> = {
    clientName: 'McDonalds',
    refDate: '2026-07-02',
    rows: [],
    summary: {
      hoursPresent: [12, 10],
      totalPosts: 20,
      distinctStores: 12,
      regions: [
        { region: 'NCR', totalPosts: 9, byHours: new Map([[12, { day: 1, night: 2 }], [10, { day: 3, night: 3 }]]) },
        { region: 'Region 3', totalPosts: 11, byHours: new Map([[12, { day: 2, night: 4 }], [10, { day: 2, night: 3 }]]) },
        { region: 'Combined', totalPosts: 20, byHours: new Map([[12, { day: 3, night: 6 }], [10, { day: 5, night: 6 }]]) },
      ],
    },
    perStore: [
      {
        id: 'a', name: 'McDo Alpha', city: 'Manila', region: 'NCR',
        saRefs: [{ name: 'Dela Cruz, Juan M.', employeeId: 'e-a' }],
        dayHours: 12, dayWindow: '06:00-18:00', nightHours: null, nightWindow: null,
        windowState: { day: 'complete', night: 'blank' },
        relieverRatio: '5:1', netRelieverTotal: 1.4, slotsFilled: 2, slotsTotal: 3,
        dayDrift: true, nightDrift: false, guards: [], authDayToday: 1, authNightToday: 0,
        franchiseOwner: null,
      } as never,
      {
        id: 'b', name: 'McDo Bravo', city: 'Manila', region: 'Region 3',
        saRefs: [],
        dayHours: null, dayWindow: null, nightHours: 10, nightWindow: '20:00-06:00',
        windowState: { day: 'blank', night: 'complete' },
        relieverRatio: null, netRelieverTotal: 0, slotsFilled: 0, slotsTotal: 0,
        dayDrift: false, nightDrift: false, guards: [], authDayToday: 0, authNightToday: 1,
        franchiseOwner: null,
      } as never,
    ],
    dq: [
      { detId: 'a', store: 'McDo Alpha', region: 'NCR', shift: 'day', kind: 'window_no_idof', detail: 'Day window 12h scheduled but no authorized IDOF day post' } as never,
      { detId: 'b', store: 'McDo Bravo', region: 'Region 3', shift: 'night', kind: 'hours_drift', detail: 'Night window drift' } as never,
    ],
    agg: {
      manHours: [
        { region: 'NCR', cell: { ds: 0, ns: 0, total: 100 } },
        { region: 'Region 3', cell: { ds: 0, ns: 0, total: 120 } },
        { region: 'Combined', cell: { ds: 0, ns: 0, total: 220 } },
      ],
      authManHours: [
        { region: 'NCR', cell: { ds: 0, ns: 0, total: 90 } },
        { region: 'Region 3', cell: { ds: 0, ns: 0, total: 120 } },
        { region: 'Combined', cell: { ds: 0, ns: 0, total: 210 } },
      ],
      relievers: [
        { region: 'NCR', cell: { ds: 1.5, ns: 2, total: 3.5 } },
        { region: 'Region 3', cell: { ds: 1, ns: 1, total: 2 } },
        { region: 'Combined', cell: { ds: 2.5, ns: 3, total: 5.5 } },
      ],
      idofPosts: [
        { region: 'NCR', day: 4, night: 5 },
        { region: 'Region 3', day: 4, night: 7 },
        { region: 'Combined', day: 8, night: 12 },
      ],
      relieverByRatio: [], relieverTotal: 5.5, vacancies: 1, slotsFilled: 2, slotsTotal: 3,
    } as never,
    dayPosts: 8,
    nightPosts: 12,
    phonesUnavailable: false,
  }
  return { ...roll, auth: buildAuthView({ rollup: roll, idofsByDet: new Map(), asOf: roll.refDate, isToday: true }) }
}

describe('buildStoresPdfData', () => {
  it('flattens the matrix with the region total only on each region’s first row', () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
    expect(d.matrix).toHaveLength(12) // 3 regions × 2 hours × 2 shifts
    expect(d.matrix[0]).toMatchObject({ region: 'NCR', hours: 12, shift: 'Dayshift', count: 1, regionTotal: 9 })
    expect(d.matrix[1].regionTotal).toBeNull()
    expect(d.matrix[4]).toMatchObject({ region: 'Region 3 (Central Luzon)', regionTotal: 11 })
  })

  it('computes the man-hours delta per region', () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
    expect(d.manHours[0]).toMatchObject({ region: 'NCR', scheduled: 100, authorized: 90, delta: 10, weekly: 700 })
    expect(d.manHours[1].delta).toBe(0)
  })

  it('formats store rows with windows, coverage, flags, and the SA column', () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
    expect(d.stores[0]).toMatchObject({
      name: 'McDo Alpha', city: 'Manila', region: 'NCR', sa: 'Dela Cruz, Juan M.',
      day: '12h 06:00-18:00', night: '—', relievers: '1.4', coverage: '2/3', flags: 'drift · vacancy · 5:1',
    })
    // unassigned store renders '—' for SA, matching the client's own em-dash convention
    expect(d.stores[1]).toMatchObject({ name: 'McDo Bravo', sa: '—' })
  })

  it("prints a selection's own SA text in place of the roll-up's names", () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG, DEFAULT_STORE_FILTERS, {
      ids: new Set(['a', 'b']), filterDesc: null, saText: new Map([['b', 'Reyes, Ana']]),
    })
    expect(d.stores.map((s) => s.sa)).toEqual(['—', 'Reyes, Ana'])
  })

  it('carries totals + dq rows', () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
    expect(d.totals).toMatchObject({ posts: 20, stores: 12, storesListed: 2, day: 8, night: 12, manHours: 220, vacancies: 1 })
    expect(d.dq[0]).toMatchObject({ store: 'McDo Alpha', region: 'NCR' })
  })

  it('totals.stores is the with-a-post count; totals.storesListed is the whole non-terminated list, even for a filtered export', () => {
    const base = mkRollup()
    const noPost = { ...(base.perStore[1] as object), id: 'c', name: 'McDo Charlie', saRefs: [] } as never
    const roll: ShiftRollup = { ...base, summary: { ...base.summary, distinctStores: 2 }, perStore: [...base.perStore, noPost] }
    const full = buildStoresPdfData(roll, MCDO_CONFIG)
    expect(full.totals).toMatchObject({ stores: 2, storesListed: 3 })
    const filtered = buildStoresPdfData(roll, MCDO_CONFIG, { ...DEFAULT_STORE_FILTERS, sa: 'Dela Cruz, Juan M.' })
    expect(filtered.stores).toHaveLength(1)
    expect(filtered.totals).toMatchObject({ stores: 2, storesListed: 3 })
    expect(filtered.filterNote).toContain('1 of 3 stores')
  })

  it('filterNote is null when no filter is active', () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
    expect(d.filterNote).toBeNull()
    expect(d.filterNote).toBe(buildStoresPdfData(mkRollup(), MCDO_CONFIG, DEFAULT_STORE_FILTERS).filterNote)
  })

  it('filters the store list + dq to the SA filter and sets filterNote, WITHOUT touching the summary tables', () => {
    const roll = mkRollup()
    const d = buildStoresPdfData(roll, MCDO_CONFIG, { ...DEFAULT_STORE_FILTERS, sa: 'Dela Cruz, Juan M.' })
    expect(d.stores.map((s) => s.name)).toEqual(['McDo Alpha'])
    expect(d.dq.map((x) => x.store)).toEqual(['McDo Alpha'])
    expect(d.filterNote).toBe('Store list filtered — SA: Dela Cruz, Juan M. · 1 of 2 stores. Summary tables above cover all 2 stores.')
    // the summary tables are whole-client aggregates, untouched by the filter
    expect(d.matrix).toEqual(buildStoresPdfData(roll, MCDO_CONFIG).matrix)
    expect(d.manHours).toEqual(buildStoresPdfData(roll, MCDO_CONFIG).manHours)
    expect(d.relievers).toEqual(buildStoresPdfData(roll, MCDO_CONFIG).relievers)
    expect(d.recon).toEqual(buildStoresPdfData(roll, MCDO_CONFIG).recon)
    expect(d.totals).toEqual(buildStoresPdfData(roll, MCDO_CONFIG).totals)
  })

  it('combines multiple active filter dimensions in filterNote, in a stable order', () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG, {
      ...DEFAULT_STORE_FILTERS, region: 'NCR', shift: 'day', hours: 12, issuesOnly: true,
    })
    expect(d.filterNote).toBe('Store list filtered — NCR · Day shift · 12 Hrs · Issues only · 1 of 2 stores. Summary tables above cover all 2 stores.')
  })

  it('noWindowOnly keeps the window-coverage problem stores and says so in filterNote', () => {
    const base = mkRollup()
    // Alpha is windowed; Bravo is authorized for the day shift but has no window (fillable).
    const roll = {
      ...base,
      perStore: [
        { ...base.perStore[0], basis: 'window' },
        { ...base.perStore[1], basis: 'none', windowState: { day: 'blank', night: 'blank' } },
      ],
      dq: [{ detId: 'b', store: 'McDo Bravo', region: 'Region 3', shift: 'day', kind: 'idof_no_window', detail: '' } as never],
    } as ShiftRollup
    const d = buildStoresPdfData(roll, MCDO_CONFIG, { ...DEFAULT_STORE_FILTERS, noWindowOnly: true })
    expect(d.stores.map((s) => s.name)).toEqual(['McDo Bravo'])
    expect(d.filterNote).toBe('Store list filtered — No duty window · 1 of 2 stores. Summary tables above cover all 2 stores.')
  })

  it("sa: 'none' describes as 'No SA assigned' in filterNote", () => {
    const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG, { ...DEFAULT_STORE_FILTERS, sa: 'none' })
    expect(d.stores.map((s) => s.name)).toEqual(['McDo Bravo'])
    expect(d.filterNote).toBe('Store list filtered — No SA assigned · 1 of 2 stores. Summary tables above cover all 2 stores.')
  })

  describe('authorized as of a past date', () => {
    function asOfRoll(): ShiftRollup {
      const roll = mkRollup()
      return {
        ...roll,
        auth: {
          ...roll.auth,
          asOf: '2026-06-01', isToday: false,
          authManHours: [
            { region: 'NCR', cell: { day: 0, night: 0, total: 60 } },
            { region: 'Region 3', cell: { day: 0, night: 0, total: 70 } },
            { region: 'Combined', cell: { day: 0, night: 0, total: 130 } },
          ],
          relievers: [{ region: 'Combined', cell: { ds: 1, ns: 0.5, total: 1.5 } }],
          idofPosts: [{ region: 'NCR', day: 1, night: 1 }, { region: 'Combined', day: 2, night: 3 }],
          idofPostsWeek: [{ region: 'NCR', day: 3, night: 2 }, { region: 'Combined', day: 5, night: 4 }],
        },
      }
    }
    it('prints Authorized / relievers / IDOF recon from the as-of view while Scheduled stays today', () => {
      const d = buildStoresPdfData(asOfRoll(), MCDO_CONFIG)
      expect(d.authAsOf).toBe('2026-06-01')
      expect(d.authIsToday).toBe(false)
      expect(d.refDate).toBe('2026-07-02')
      expect(d.manHours[0]).toMatchObject({ region: 'NCR', scheduled: 100, authorized: 60, delta: 40, weekly: 700 })
      expect(d.relievers).toEqual([{ region: 'Combined', day: '1', night: '0.5', total: '1.5' }])
      // IDOF side comes from the as-of view's WEEKLY presence (idofPostsWeek, not the same-day idofPosts: 1/1 here);
      // the scheduled side (window posts) stays today
      expect(d.recon[0]).toEqual({ region: 'NCR', schedDay: 4, idofDay: 3, schedNight: 5, idofNight: 2 })
      expect(d.totals.relievers).toBe('5.5') // KPI strip = today
    })
    it('a today view reports authIsToday with the roster date', () => {
      const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
      expect(d.authAsOf).toBe('2026-07-02')
      expect(d.authIsToday).toBe(true)
    })
  })

  describe('man-hours rows cover cohort-only regions (F1)', () => {
    it('a closed-since store in a region with no current store still gets a row, scheduled 0, and the rows add up to Combined', () => {
      const roll = mkRollup()
      const past: ShiftRollup = {
        ...roll,
        auth: {
          ...roll.auth, asOf: '2026-06-01', isToday: false,
          authManHours: [
            { region: 'NCR', cell: { day: 0, night: 0, total: 60 } },
            { region: 'Region 3', cell: { day: 0, night: 0, total: 70 } },
            { region: 'Other', cell: { day: 0, night: 0, total: 12 } },
            { region: 'Combined', cell: { day: 0, night: 0, total: 142 } },
          ],
        },
      }
      const d = buildStoresPdfData(past, MCDO_CONFIG)
      expect(d.manHours.map((m) => m.region)).toEqual(['NCR', 'Region 3 (Central Luzon)', 'Other', 'Combined'])
      expect(d.manHours[2]).toMatchObject({ region: 'Other', scheduled: 0, authorized: 12, delta: -12, weekly: 0 })
      const parts = d.manHours.filter((m) => m.region !== 'Combined')
      expect(parts.reduce((n, m) => n + m.authorized, 0)).toBe(d.manHours.find((m) => m.region === 'Combined')!.authorized)
    })
  })

  describe('filterNote names both cohorts off-today (F2)', () => {
    const filters = { ...DEFAULT_STORE_FILTERS, region: 'NCR' as const }
    it('today: the existing sentence, unchanged', () => {
      expect(buildStoresPdfData(mkRollup(), MCDO_CONFIG, filters).filterNote)
        .toBe('Store list filtered — NCR · 1 of 2 stores. Summary tables above cover all 2 stores.')
    })
    it('a past date: scheduled figures cover today’s stores, authorized figures the stores open on the as-of date', () => {
      const roll = mkRollup()
      const stores = [{}, {}, {}, {}, {}] as ShiftRollup['auth']['stores']
      const past: ShiftRollup = { ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false, stores } }
      expect(buildStoresPdfData(past, MCDO_CONFIG, filters).filterNote).toBe(
        'Store list filtered — NCR · 1 of 2 stores. Summary tables above: scheduled figures cover today’s 2 stores; authorized figures cover the 5 stores open on Jun 1, 2026.',
      )
    })
  })

  describe('coverageNote', () => {
    // Alpha is windowed; Bravo is authorized for the day shift but has no window (fillable).
    const withProblem = (): ShiftRollup => {
      const base = mkRollup()
      return {
        ...base,
        perStore: [
          { ...base.perStore[0], basis: 'window' },
          { ...base.perStore[1], basis: 'none', windowState: { day: 'blank', night: 'blank' } },
        ],
        dq: [{ detId: 'b', store: 'McDo Bravo', region: 'Region 3', shift: 'day', kind: 'idof_no_window', detail: '' } as never],
      } as ShiftRollup
    }
    it('summarises the duty-window problems (headline + clauses, no strong-evidence count)', () => {
      expect(buildStoresPdfData(withProblem(), MCDO_CONFIG).coverageNote).toBe('Scheduled fully covers 1 of 2 stores. 1 can be filled in bulk')
    })
    it('is null when every store is covered', () => {
      const base = mkRollup()
      const roll = { ...base, perStore: base.perStore.map((s) => ({ ...s, basis: 'window' })), dq: [] } as unknown as ShiftRollup
      expect(buildStoresPdfData(roll, MCDO_CONFIG).coverageNote).toBeNull()
    })
    it('starts "Shift times today:" on an off-today roll', () => {
      const roll = withProblem()
      const past = { ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false } } as ShiftRollup
      expect(buildStoresPdfData(past, MCDO_CONFIG).coverageNote).toBe('Shift times today: Scheduled fully covers 1 of 2 stores. 1 can be filled in bulk')
    })
  })

  describe('temporary / closed-store notes', () => {
    it('are null when there is nothing to say', () => {
      const d = buildStoresPdfData(mkRollup(), MCDO_CONFIG)
      expect(d.tempNote).toBeNull()
      expect(d.closedNote).toBeNull()
    })
    it('tempNote carries temporaryNote(auth.temporary); closedNote carries closedStoresNote off-today', () => {
      const roll = mkRollup()
      const past: ShiftRollup = {
        ...roll,
        auth: {
          ...roll.auth, asOf: '2026-06-01', isToday: false,
          temporary: { augment: 2, reduce: 1, stores: 2 }, closedSince: 3, undatedClosed: 1,
        },
      }
      const d = buildStoresPdfData(past, MCDO_CONFIG)
      expect(d.tempNote).toBe(temporaryNote({ augment: 2, reduce: 1, stores: 2 }))
      expect(d.tempNote).toContain('Not included')
      expect(d.closedNote).toBe(closedStoresNote(3, 1))
      expect(d.closedNote).toContain('3 stores closed since this date')
    })
    it('closedNote also says how many stores were left out for a recorded closed period', () => {
      const roll = mkRollup()
      const d = buildStoresPdfData({ ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false, closedPeriod: 2 } }, MCDO_CONFIG)
      expect(d.closedNote).toBe(closedStoresNote(0, 0, 2))
      expect(d.closedNote).toContain('2 stores were closed on that date (they reopened later) and are left out.')
    })
    it('closedNote stays null on a today view even if the counts are set (the page only says it off-today)', () => {
      const roll = mkRollup()
      const d = buildStoresPdfData({ ...roll, auth: { ...roll.auth, closedSince: 3, undatedClosed: 1 } }, MCDO_CONFIG)
      expect(d.closedNote).toBeNull()
    })
  })
})
