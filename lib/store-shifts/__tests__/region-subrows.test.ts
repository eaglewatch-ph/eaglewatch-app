import { describe, it, expect } from 'vitest'
import {
  buildRegionSubRows, buildRegionManHourSubRows,
  type RegionManHourScheduledInput, type RegionManHourAuthorizedInput,
} from '../region-subrows'

const store = (over: Partial<Parameters<typeof buildRegionSubRows>[0][number]>) => ({
  region: 'Region 3', area: 'Region 3' as string | null,
  dayWindow: '08:00-16:00' as string | null, nightWindow: null as string | null,
  ...over,
})

describe('buildRegionSubRows', () => {
  it('groups a folded region into per-raw-area sub-rows with day/night post counts', () => {
    const stores = [
      store({ area: 'Pampanga', dayWindow: '08:00-16:00', nightWindow: null }),
      store({ area: 'Pampanga', dayWindow: '08:00-16:00', nightWindow: '20:00-04:00' }),
      store({ area: 'Bulacan', dayWindow: '06:00-18:00', nightWindow: null }),
    ]
    const rows = buildRegionSubRows(stores, 'Region 3')
    expect(rows.map((r) => r.area)).toEqual(['Pampanga', 'Bulacan'])
    expect(rows[0].dayPosts).toBe(2)
    expect(rows[0].nightPosts).toBe(1)
    expect(rows[1].dayPosts).toBe(1)
    expect(rows[1].nightPosts).toBe(0)
  })

  it('excludes stores whose area folds to a different region and stores with no window', () => {
    const stores = [
      store({ area: 'Pampanga', dayWindow: '08:00-16:00', nightWindow: null }),
      store({ region: 'NCR', area: 'NCR', dayWindow: '08:00-16:00', nightWindow: null }),
      store({ area: 'Pampanga', dayWindow: null, nightWindow: null }),
    ]
    const rows = buildRegionSubRows(stores, 'Region 3')
    expect(rows).toHaveLength(1)
    expect(rows[0].dayPosts).toBe(1)
    expect(rows[0].nightPosts).toBe(0)
  })
})

describe('buildRegionManHourSubRows', () => {
  const mh = (over: Partial<RegionManHourScheduledInput & RegionManHourAuthorizedInput>) => ({
    region: 'Region 3',
    area: 'Pampanga' as string | null,
    dayHours: 8 as number | null,
    nightHours: null as number | null,
    authManHoursDay: 12,
    authManHoursNight: 0,
    ...over,
  })

  it('groups per area and sub-rows sum to the region total', () => {
    const stores = [
      mh({ area: 'Pampanga', dayHours: 8, nightHours: 8, authManHoursDay: 12, authManHoursNight: 12 }),
      mh({ area: 'Pampanga', dayHours: 12, nightHours: null, authManHoursDay: 12, authManHoursNight: 0 }),
      mh({ area: 'Bulacan', dayHours: 6, nightHours: null, authManHoursDay: 6, authManHoursNight: 0 }),
      mh({ region: 'NCR', area: 'NCR', dayHours: 24, nightHours: null, authManHoursDay: 24, authManHoursNight: 0 }), // excluded (wrong region)
    ]
    const rows = buildRegionManHourSubRows(stores, stores, 'Region 3')
    expect(rows.map((r) => r.area)).toEqual(['Pampanga', 'Bulacan']) // scheduled desc: Pampanga 28, Bulacan 6
    expect(rows.find((r) => r.area === 'Pampanga')).toMatchObject({ scheduled: 28, authorized: 36 })
    expect(rows.find((r) => r.area === 'Bulacan')).toMatchObject({ scheduled: 6, authorized: 6 })
    // sum invariant: Region 3 totals
    expect(rows.reduce((n, r) => n + r.scheduled, 0)).toBe(34)
    expect(rows.reduce((n, r) => n + r.authorized, 0)).toBe(42)
  })

  it('omits areas with zero scheduled AND zero authorized', () => {
    const empty = [mh({ area: 'Empty', dayHours: null, nightHours: null, authManHoursDay: 0, authManHoursNight: 0 })]
    expect(buildRegionManHourSubRows(empty, empty, 'Region 3')).toHaveLength(0)
  })

  it('scheduled from today’s stores and authorized from the as-of cohort both reconcile to their parents', () => {
    const scheduled = [
      { region: 'Region 3', area: 'Pampanga', dayHours: 12, nightHours: null }, // open today, opened after D
      { region: 'Region 3', area: 'Bulacan', dayHours: 12, nightHours: 12 },
    ]
    const authorized = [
      { region: 'Region 3', area: 'Bulacan', authManHoursDay: 12, authManHoursNight: 12 },
      { region: 'Region 3', area: 'Tarlac', authManHoursDay: 10, authManHoursNight: 0 }, // closed since D
    ]
    const rows = buildRegionManHourSubRows(scheduled, authorized, 'Region 3')
    expect(rows.reduce((a, r) => a + r.scheduled, 0)).toBe(36)
    expect(rows.reduce((a, r) => a + r.authorized, 0)).toBe(34)
    expect(rows.find((r) => r.area === 'Tarlac')).toEqual({ area: 'Tarlac', scheduled: 0, authorized: 10 })
    expect(rows.find((r) => r.area === 'Pampanga')).toEqual({ area: 'Pampanga', scheduled: 12, authorized: 0 })
  })
})
