// lib/uir-stats/where-when.test.ts
import { describe, it, expect } from 'vitest'
import {
  rankSites, siteScore, nestAreaCity, treemapData, quadrantPoints, median, calendarLayout, isoDow,
  heatmapGrid, peakWindow, peakWindowFromHourTotals, hourWindow, hour12, paretoCut, compareValues, bestWorst, DOW_SHORT, DOW_LONG,
} from './where-when'
import type { SiteRow, UirStatsResult } from './types'

const site = (o: Partial<SiteRow>): SiteRow => ({
  detachment_id: 'd', site: 'S', client: 'McDonalds', area: 'NCR', city: 'QC', n: 0, red_blue: 0, rejected: 0, decided: 0, approved: 0,
  with_photo: 0, store_side: 0, weighted: 0, median_h: null, guard_days: 0, guards: 0, ...o,
})

describe('site ranking', () => {
  const a = site({ site: 'A', n: 100, guard_days: 100, weighted: 150, rejected: 1 })
  const b = site({ site: 'B', n: 30, guard_days: 10, weighted: 90, rejected: 5 })
  const c = site({ site: 'C', n: 50, guard_days: 0, weighted: 10, rejected: 0 })
  it('scores each mode as the spec defines', () => {
    expect(siteScore(a, 'most')).toBe(100)
    expect(siteScore(b, 'per_gd')).toBe(3)
    expect(siteScore(b, 'weighted')).toBe(9)
    expect(siteScore(b, 'rejected')).toBe(5)
    expect(siteScore(c, 'per_gd')).toBe(-1)   // no guard-days: sinks, never divides by zero
  })
  it('ranks per mode and sinks zero-guard-day sites in the normalised modes', () => {
    expect(rankSites([a, b, c], 'most').map((s) => s.site)).toEqual(['A', 'C', 'B'])
    expect(rankSites([a, b, c], 'per_gd').map((s) => s.site)).toEqual(['B', 'A', 'C'])
    expect(rankSites([a, b, c], 'rejected').map((s) => s.site)).toEqual(['B', 'A', 'C'])
  })
})

describe('area → city → site nesting', () => {
  const rows: UirStatsResult['by_area_city'] = [
    { area: 'NCR', city: 'QC', detachment_id: '1', site: 'McDo Camarin', n: 300, red_blue: 90, rejected: 3 },
    { area: 'NCR', city: 'QC', detachment_id: '2', site: 'McDo Fairview', n: 100, red_blue: 10, rejected: 0 },
    { area: 'NCR', city: 'Manila', detachment_id: '3', site: 'SM Manila', n: 50, red_blue: 5, rejected: 1 },
    { area: 'Luzon', city: 'Tarlac City', detachment_id: '4', site: 'McDo Tarlac', n: 400, red_blue: 40, rejected: 2 },
  ]
  it('nests and sorts every level by count', () => {
    const t = nestAreaCity(rows)
    expect(t.map((a) => [a.area, a.n, a.red_blue, a.rejected])).toEqual([['Luzon', 400, 40, 2], ['NCR', 450, 105, 4]].sort((x, y) => (y[1] as number) - (x[1] as number)))
    const ncr = t.find((a) => a.area === 'NCR')!
    expect(ncr.cities.map((c) => [c.city, c.n])).toEqual([['QC', 400], ['Manila', 50]])
    expect(ncr.cities[0].sites.map((s) => s.site)).toEqual(['McDo Camarin', 'McDo Fairview'])
  })
  it('builds treemap nodes with a red+blue share at every level', () => {
    const d = treemapData(nestAreaCity(rows))
    const ncr = d.find((x) => x.name === 'NCR')!
    expect(ncr.share).toBeCloseTo(105 / 450)
    expect(ncr.children![0].children![0]).toMatchObject({ name: 'McDo Camarin', size: 300, detachment_id: '1' })
  })
})

describe('quadrants', () => {
  it('median handles odd, even and empty', () => {
    expect(median([3, 1, 2])).toBe(2); expect(median([4, 1, 3, 2])).toBe(2.5); expect(median([])).toBeNull()
  })
  it('drops sites under the minimum and with no guard-days, and returns the medians', () => {
    const sites = [
      site({ site: 'A', n: 100, red_blue: 30, guard_days: 50, guards: 6 }),
      site({ site: 'B', n: 20, red_blue: 10, guard_days: 10, guards: 2 }),
      site({ site: 'C', n: 3, red_blue: 3, guard_days: 10, guards: 1 }),   // under minUirs
      site({ site: 'D', n: 40, red_blue: 0, guard_days: 0, guards: 0 }),   // no guard-days
    ]
    const q = quadrantPoints(sites, 5)
    expect(q.points.map((p) => p.site)).toEqual(['A', 'B'])
    expect(q.points[0]).toMatchObject({ x: 2, y: 30, r: 6, n: 100 })
    expect(q.mx).toBe(2); expect(q.my).toBe(40)
  })
})

describe('calendar layout', () => {
  it('knows ISO weekdays from the UTC-noon anchor', () => {
    expect(isoDow('2026-08-31')).toBe(1)   // Monday
    expect(isoDow('2026-09-06')).toBe(7)   // Sunday
    expect(DOW_SHORT[isoDow('2026-09-03') - 1]).toBe('Thu')
    expect(DOW_LONG[5]).toBe('Saturday')
  })
  it('lays weeks out as columns, Monday first, padding the edges with null', () => {
    const full = calendarLayout('2026-08-31', '2026-09-13')
    expect(full.weeks).toHaveLength(2)
    expect(full.weeks[0].days).toEqual(['2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05', '2026-09-06'])
    const ragged = calendarLayout('2026-09-02', '2026-09-08')
    expect(ragged.weeks).toHaveLength(2)
    expect(ragged.weeks[0].days.slice(0, 3)).toEqual([null, null, '2026-09-02'])
    expect(ragged.weeks[1].days.slice(0, 3)).toEqual(['2026-09-07', '2026-09-08', null])
    expect(ragged.monthStarts).toEqual([{ label: 'Sep', week: 0 }])
    expect(full.monthStarts).toEqual([{ label: 'Aug', week: 0 }, { label: 'Sep', week: 0 }])
  })
})

describe('hour × day grid', () => {
  const cells = [{ dow: 6, hour: 20, n: 10 }, { dow: 6, hour: 21, n: 5 }, { dow: 1, hour: 3, n: 2 }]
  it('fills a 7 × 24 grid with totals', () => {
    const g = heatmapGrid(cells)
    expect(g.grid).toHaveLength(7); expect(g.grid[5]).toHaveLength(24)
    expect(g.grid[5][20]).toBe(10); expect(g.grid[0][3]).toBe(2); expect(g.max).toBe(10)
    expect(g.hourTotals[20]).toBe(10); expect(g.dowTotals[5]).toBe(15); expect(g.total).toBe(17)
  })
  it('finds the busiest 4-hour window, wrapping midnight, with its share', () => {
    expect(peakWindow(cells, 4)).toEqual({ from: 18, to: 22, share: 15 / 17 })
    expect(peakWindow([{ dow: 1, hour: 23, n: 5 }, { dow: 1, hour: 0, n: 5 }, { dow: 1, hour: 12, n: 1 }], 4)).toEqual({ from: 21, to: 1, share: 10 / 11 })
    expect(peakWindow([], 4)).toBeNull()
  })
  // The page's `when` headline no longer folds the 7 x 24 grid down at render time: it
  // reads uir_stats' headlines.hour_counts, which IS heatmapGrid(cells).hourTotals. The
  // two paths must not be allowed to drift apart, so they are asserted equal here.
  it('reads the same peak from the 24 hourly totals alone', () => {
    expect(peakWindowFromHourTotals(heatmapGrid(cells).hourTotals, 4)).toEqual(peakWindow(cells, 4))
    const wrapping = [{ dow: 1, hour: 23, n: 5 }, { dow: 1, hour: 0, n: 5 }, { dow: 1, hour: 12, n: 1 }]
    expect(peakWindowFromHourTotals(heatmapGrid(wrapping).hourTotals, 4)).toEqual({ from: 21, to: 1, share: 10 / 11 })
    // The window slides over all 24 CIRCULAR starts, so a peak can begin at any hour --
    // this is the case a fixed set of bands would get wrong.
    const totals = Array<number>(24).fill(0); totals[7] = 9; totals[8] = 1
    expect(peakWindowFromHourTotals(totals, 4)).toEqual({ from: 5, to: 9, share: 1 })
    expect(peakWindowFromHourTotals(Array<number>(24).fill(0), 4)).toBeNull()
  })
  it('formats hours in 12-hour words', () => {
    expect(hour12(0)).toBe('12 am'); expect(hour12(12)).toBe('12 pm'); expect(hour12(20)).toBe('8 pm')
    expect(hourWindow(18, 22)).toBe('6–10 pm'); expect(hourWindow(21, 1)).toBe('9 pm–1 am'); expect(hourWindow(20, 21)).toBe('8–9 pm'); expect(hourWindow(11, 13)).toBe('11 am–1 pm')
  })
})

describe('pareto', () => {
  it('counts how many types reach the 80 % cut', () => {
    const rows = [{ type: 'a', risk: 'red', n: 50, cum_share: 0.5 }, { type: 'b', risk: 'red', n: 30, cum_share: 0.8 }, { type: 'c', risk: 'red', n: 20, cum_share: 1 }] as UirStatsResult['pareto']
    expect(paretoCut(rows)).toBe(2)
    expect(paretoCut([])).toBe(0)
  })
})

describe('compare table', () => {
  it('derives the seven metrics from a result and marks best/worst', () => {
    const r = {
      kpis: { total: 100, red_blue: 30, with_photo: 80, decided: 90, approved: 88, turnaround_p50_h: 11 },
      guard_days: { days: 50, ge2: 20 },
      controllable_by_type: [{ type: 'x', risk: 'red', guard: 60, store: 20, unknown: 20 }],
      repeat_issues: [{}, {}, {}],
    } as unknown as UirStatsResult
    expect(compareValues(r)).toEqual({ per_gd: 2, red_blue: 0.3, store_side: 0.25, repeat: 3, photo: 0.8, approval: 88 / 90, median_h: 11 })
    expect(bestWorst([2.1, 2.3, null], 'high')).toEqual({ best: 1, worst: 0 })
    expect(bestWorst([28, 31, 30], 'low')).toEqual({ best: 0, worst: 1 })
    expect(bestWorst([1, 1], 'high')).toEqual({ best: -1, worst: -1 })
    expect(bestWorst([null, null], 'high')).toEqual({ best: -1, worst: -1 })
  })
})
