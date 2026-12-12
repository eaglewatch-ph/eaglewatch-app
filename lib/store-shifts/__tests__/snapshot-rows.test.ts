import { describe, it, expect } from 'vitest'
import { buildSnapshotRows, type SnapshotSource } from '../snapshot-rows'
import type { StoreRollup, DqItem, ManpowerAgg } from '../manpower-rollup'
import type { ShiftSummary } from '../shift-count'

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
    vacancies: Math.max(0, (over.slotsTotal ?? 0) - (over.slotsFilled ?? 0)),
    guards: over.guards ?? [],
  }
}

const cell = (total: number) => ({ day: total, night: 0, total })
const dqItem = (detId: string, region: string): DqItem =>
  ({ detId, store: detId, region, shift: 'day', kind: 'idof_no_window', detail: '', saRefs: [] })

function agg(over: { manHours: [string, number][]; authManHours: [string, number][]; relievers: [string, number][] }): ManpowerAgg {
  return {
    manHours: over.manHours.map(([region, t]) => ({ region, cell: cell(t) })),
    manHoursTotal: 0,
    authManHours: over.authManHours.map(([region, t]) => ({ region, cell: cell(t) })),
    authManHoursTotal: 0,
    relievers: over.relievers.map(([region, t]) => ({ region, cell: { ds: t, ns: 0, total: t } })),
    relieverTotal: 0, relieverByRatio: [], slotsTotal: 0, slotsFilled: 0, vacancies: 0, idofPosts: [],
  }
}

const MCDO: SnapshotSource = {
  refDate: '2026-10-05',
  summary: {
    regions: [
      { region: 'NCR', totalPosts: 3, byHours: new Map([[12, { day: 1, night: 1 }], [10, { day: 1, night: 0 }]]) },
      { region: 'Region 3', totalPosts: 0, byHours: new Map() }, // zero-valued region
      { region: 'Combined', totalPosts: 3, byHours: new Map([[12, { day: 1, night: 1 }], [10, { day: 1, night: 0 }]]) },
    ],
    hoursPresent: [12, 10], totalPosts: 3, distinctStores: 2,
  } as ShiftSummary,
  agg: agg({
    manHours: [['NCR', 34], ['Region 3', 0], ['Combined', 34]],
    authManHours: [['NCR', 34.6], ['Region 3', 0], ['Combined', 34.6]], // rounds to 35
    relievers: [['NCR', 0.86], ['Region 3', 0], ['Combined', 0.86]],
  }),
  perStore: [
    store({ id: 'A', name: 'A', region: 'NCR', basis: 'window', slotsTotal: 2, slotsFilled: 1, authDayToday: 1, authNightToday: 1 }),
    store({ id: 'B', name: 'B', region: 'NCR', basis: 'window', slotsTotal: 1, slotsFilled: 1, authDayToday: 2, authNightToday: 0 }),
    store({ id: 'C', name: 'C', region: 'Region 3', basis: 'none', slotsTotal: 1, slotsFilled: 0 }),
  ],
  dq: [dqItem('A', 'NCR'), dqItem('C', 'Region 3')],
}

const PS: SnapshotSource = {
  refDate: '2026-10-05',
  summary: {
    regions: [
      { region: 'NCR', totalPosts: 2, byHours: new Map([[9, { day: 2, night: 0 }]]) },
      { region: 'Luzon', totalPosts: 1, byHours: new Map([[9, { day: 1, night: 0 }]]) },
      { region: 'Other', totalPosts: 1, byHours: new Map([[9, { day: 1, night: 0 }]]) },
      { region: 'Combined', totalPosts: 4, byHours: new Map([[9, { day: 4, night: 0 }]]) },
    ],
    hoursPresent: [9], totalPosts: 4, distinctStores: 4,
  } as ShiftSummary,
  agg: agg({
    manHours: [['NCR', 9], ['Luzon', 0], ['Other', 0], ['Combined', 9]],
    authManHours: [['NCR', 18.4], ['Luzon', 9.5], ['Other', 9], ['Combined', 36.9]],
    relievers: [['NCR', 0.33], ['Luzon', 0.17], ['Other', 0.17], ['Combined', 0.67]],
  }),
  perStore: [
    store({ id: 'P1', name: 'P1', region: 'NCR', basis: 'window', slotsTotal: 1, slotsFilled: 1, authDayToday: 1 }),
    store({ id: 'P2', name: 'P2', region: 'NCR', basis: 'idof', slotsTotal: 1, slotsFilled: 0, authDayToday: 1 }), // fallback basis
    store({ id: 'P3', name: 'P3', region: 'Luzon', basis: 'idof', slotsTotal: 2, slotsFilled: 1, authDayToday: 2 }),
    store({ id: 'P4', name: 'P4', region: 'Other', basis: 'idof', slotsTotal: 1, slotsFilled: 1, authDayToday: 1 }),
    store({ id: 'P5', name: 'P5', region: 'Luzon', basis: 'none' }),
  ],
  dq: [dqItem('P2', 'NCR'), dqItem('P5', 'Luzon'), dqItem('P5', 'Luzon')],
}

const base = { snapshot_date: '2026-10-05' }

describe('buildSnapshotRows — frozen against the pre-extraction cron math', () => {
  it('McDonald\'s: one row per summary region incl. a zero region and Combined', () => {
    expect(buildSnapshotRows(MCDO, 'McDonalds')).toEqual([
      { ...base, client_name: 'McDonalds', region: 'NCR', total_posts: 3, day_posts: 2, night_posts: 1, man_hours: 34, auth_man_hours: 35, net_relievers: 0.86, distinct_stores: 2, vacancies: 1, dq_count: 1, auth_day_posts: 3, auth_night_posts: 1, auth_posts: 4 },
      { ...base, client_name: 'McDonalds', region: 'Region 3', total_posts: 0, day_posts: 0, night_posts: 0, man_hours: 0, auth_man_hours: 0, net_relievers: 0, distinct_stores: 0, vacancies: 1, dq_count: 1, auth_day_posts: 0, auth_night_posts: 0, auth_posts: 0 },
      { ...base, client_name: 'McDonalds', region: 'Combined', total_posts: 3, day_posts: 2, night_posts: 1, man_hours: 34, auth_man_hours: 35, net_relievers: 0.86, distinct_stores: 2, vacancies: 2, dq_count: 2, auth_day_posts: 3, auth_night_posts: 1, auth_posts: 4 },
    ])
  })
  it('Planet Sports: fallback-basis stores count as distinct; auth-hour rounding; Other region kept', () => {
    expect(buildSnapshotRows(PS, 'Planet Sports')).toEqual([
      { ...base, client_name: 'Planet Sports', region: 'NCR', total_posts: 2, day_posts: 2, night_posts: 0, man_hours: 9, auth_man_hours: 18, net_relievers: 0.33, distinct_stores: 2, vacancies: 1, dq_count: 1, auth_day_posts: 2, auth_night_posts: 0, auth_posts: 2 },
      { ...base, client_name: 'Planet Sports', region: 'Luzon', total_posts: 1, day_posts: 1, night_posts: 0, man_hours: 0, auth_man_hours: 10, net_relievers: 0.17, distinct_stores: 1, vacancies: 1, dq_count: 2, auth_day_posts: 2, auth_night_posts: 0, auth_posts: 2 },
      { ...base, client_name: 'Planet Sports', region: 'Other', total_posts: 1, day_posts: 1, night_posts: 0, man_hours: 0, auth_man_hours: 9, net_relievers: 0.17, distinct_stores: 1, vacancies: 0, dq_count: 0, auth_day_posts: 1, auth_night_posts: 0, auth_posts: 1 },
      { ...base, client_name: 'Planet Sports', region: 'Combined', total_posts: 4, day_posts: 4, night_posts: 0, man_hours: 9, auth_man_hours: 37, net_relievers: 0.67, distinct_stores: 4, vacancies: 2, dq_count: 3, auth_day_posts: 5, auth_night_posts: 0, auth_posts: 5 },
    ])
  })
})
