import { describe, expect, it } from 'vitest'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'
import { buildMcdoRegionRows, buildPsAreaRows } from '../region-overview'

// Every source has its own numbers, so a column read from the wrong one shows.
const store = (over: Record<string, unknown>) => ({
  id: 'x', name: 'X', region: 'NCR', area: 'NCR', basis: 'window' as const, dayWindow: '07:00-19:00', nightWindow: null,
  dayHours: 12 as number | null, nightHours: null as number | null, dayDrift: false, vacancies: 0, ...over,
})
const mh = (region: string, total: number) => ({ region, cell: { day: total, night: 0, total } })
const rel = (region: string, ds: number, ns: number) => ({ region, cell: { ds, ns, total: ds + ns } })
const authStore = (id: string, region: string, area: string, hours: number, authDayToday = 1) => ({
  id, name: id, region, area, brand: null, closedOn: null, authDayToday, authNightToday: 0,
  authManHoursDay: hours, authManHoursNight: 0,
})

const mcdo = {
  config: MCDO_CONFIG,
  stores: [
    store({ id: 'a', vacancies: 2, nightWindow: '19:00-07:00', nightHours: 12 }),
    store({ id: 'b', region: 'Region 3', area: 'Luzon', dayHours: 10, dayWindow: '08:00-18:00', vacancies: 1 }),
    store({ id: 'c', region: 'Region 3', area: 'Visayas', vacancies: 3 }),
  ],
  summary: {
    regions: [
      { region: 'NCR', cells: [{ hours: 12, day: 1, night: 1 }, { hours: 10, day: 0, night: 0 }] },
      { region: 'Region 3', cells: [{ hours: 12, day: 1, night: 0 }, { hours: 10, day: 1, night: 0 }] },
      { region: 'Combined', cells: [{ hours: 12, day: 2, night: 1 }, { hours: 10, day: 1, night: 0 }] },
    ],
  },
  agg: { manHours: [mh('NCR', 24), mh('Region 3', 22), mh('Combined', 46)] },
  auth: {
    authManHours: [mh('NCR', 20.4), mh('Region 3', 30), mh('Combined', 50.4)],
    relievers: [rel('NCR', 0.5, 0.25), rel('Region 3', 1.5, 0), rel('Combined', 2, 0.25)],
    idofPosts: [{ region: 'NCR', day: 4, night: 3 }, { region: 'Region 3', day: 6, night: 0 }, { region: 'Combined', day: 10, night: 3 }],
    idofPostsWeek: [{ region: 'NCR', day: 5, night: 2 }, { region: 'Region 3', day: 7, night: 1 }, { region: 'Combined', day: 12, night: 3 }],
    // 'd' closed since the as-of date, in an area no store of today's has.
    stores: [authStore('a', 'NCR', 'NCR', 20.4), authStore('b', 'Region 3', 'Luzon', 12), authStore('d', 'Region 3', 'Mindanao', 18)],
  },
}

describe('buildMcdoRegionRows', () => {
  const rows = buildMcdoRegionRows(mcdo)

  it('takes each column from the source the five tables read: windows, the week, the as-of day ledger', () => {
    const { details, ...ncr } = rows[0]
    expect(ncr).toEqual({
      key: 'NCR', label: 'NCR', kind: 'region',
      dayScheduled: 1, dayAuthorized: 5, nightScheduled: 1, nightAuthorized: 2,
      manHoursScheduled: 24, manHoursAuthorized: 20.4, manHoursDelta: 24 - 20.4, manHoursWeek: 168,
      relievers: 0.75, unfilled: 2,
    })
    expect(details.postsOnAsOf).toEqual({ day: 4, night: 3, total: 7 })
    expect(details.relievers).toEqual({ day: 0.5, night: 0.25 })
    expect(details.areas).toEqual([])
    expect(rows.map((r) => [r.key, r.label, r.kind])).toEqual([
      ['NCR', 'NCR', 'region'],
      ['Region 3', 'Region 3 (Central Luzon)', 'region'],
      ['Combined', 'All regions', 'combined'],
    ])
  })

  it('unfilled posts add up to the roster total', () => {
    expect(rows.map((r) => r.unfilled)).toEqual([2, 4, 6])
  })

  it('shift-length man-hours are shown only when they add up to the scheduled total', () => {
    for (const row of rows) {
      expect(row.details.shiftLengths.reduce((n, l) => n + (l.manHoursScheduled ?? Number.NaN), 0)).toBe(row.manHoursScheduled)
    }
    // An 11.5h window is bucketed as 12h: the rows would claim more hours than are scheduled.
    const odd = buildMcdoRegionRows({ ...mcdo, agg: { manHours: [mh('NCR', 23.5), mh('Region 3', 22), mh('Combined', 45.5)] } })
    expect(odd[0].details.shiftLengths.map((l) => l.manHoursScheduled)).toEqual([null, null])
    expect(odd[1].details.shiftLengths.map((l) => l.manHoursScheduled)).toEqual([12, 10])
  })

  it('an area only one sub-table knows has no figure there, not a zero', () => {
    const areas = rows[1].details.areas
    expect(areas.map((a) => a.area)).toEqual(['Luzon', 'Visayas', 'Mindanao'])
    expect(areas[2]).toMatchObject({ dayPosts: null, nightPosts: null, manHoursScheduled: 0, manHoursAuthorized: 18 })
    expect(areas[0]).toMatchObject({ dayPosts: 1, nightPosts: 0, manHoursScheduled: 10, manHoursAuthorized: 12, manHoursDelta: -2, manHoursWeek: 70 })
    // The all-regions row can be opened too.
    expect(rows[2].details.areas.map((a) => a.area)).toEqual(['NCR', 'Luzon', 'Visayas', 'Mindanao'])
  })

  it('a region only the as-of cohort has keeps its row', () => {
    const past = buildMcdoRegionRows({
      ...mcdo,
      stores: [mcdo.stores[0]],
      summary: { regions: [mcdo.summary.regions[0]] },
      agg: { manHours: [mh('NCR', 24), mh('Combined', 24)] },
    })
    expect(past.map((r) => r.key)).toEqual(['NCR', 'Region 3', 'Combined'])
    expect(past[1]).toMatchObject({ dayScheduled: 0, manHoursScheduled: 0, manHoursAuthorized: 30, dayAuthorized: 7, unfilled: 0 })
  })
})

describe('buildPsAreaRows', () => {
  const ps = {
    config: PS_CONFIG,
    stores: [
      store({ id: 'a', vacancies: 1, dayDrift: true }),
      store({ id: 'b', region: 'Luzon', vacancies: 2 }),
      store({ id: 'c', region: 'Luzon', basis: 'idof', dayHours: null, dayWindow: null }),
      store({ id: 'd', region: 'Other' }),
    ],
    agg: { manHours: [mh('NCR', 12.5), mh('Luzon', 12), mh('Combined', 36.5)] },
    auth: {
      isToday: true,
      authManHours: [mh('NCR', 11.6), mh('Luzon', 24), mh('Combined', 35.6)],
      relievers: [rel('NCR', 0.2, 0), rel('Luzon', 0.4, 0), rel('Combined', 0.6, 0)],
      stores: [authStore('a', 'NCR', 'NCR', 12, 3)],
    },
  }

  it('lists every windowed store once, in its own area, even an area with no other row', () => {
    const rows = buildPsAreaRows(ps)
    expect(rows.map((r) => r.area)).toEqual(['NCR', 'Luzon', 'Other', 'Combined'])
    expect(rows.flatMap((r) => r.windowedStores.map((s) => `${r.area}:${s.id}`))).toEqual(['NCR:a', 'Luzon:b', 'Other:d'])
    expect(rows[0].windowedStores[0]).toEqual({ id: 'a', name: 'X', window: '07:00-19:00', windowHours: 12, authorized: 3, drift: true })
    // Rounded on both sides first: 13 - 12, not round(0.9).
    expect(rows[0]).toMatchObject({ manHoursDelta: 1, relievers: 0.2, unfilled: 1 })
    expect(rows[3]).toMatchObject({ label: 'All areas', unfilled: 3, relievers: 0.6 })
  })

  it('says nothing about drift on a past date', () => {
    const rows = buildPsAreaRows({ ...ps, auth: { ...ps.auth, isToday: false } })
    expect(rows[0].windowedStores[0].drift).toBe(false)
  })
})
