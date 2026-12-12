// __tests__/lib/manhour/crosscheck-trend.test.ts
import { describe, it, expect } from 'vitest'
import {
  halfMonthKey, halfMonthStart, halfMonthLabel, enumerateHalfMonths,
  familyTypes, STATUS_LABELS,
} from '@/lib/manhour/crosscheck-trend'

describe('halfMonthKey', () => {
  it('day <= 15 is H1', () => {
    expect(halfMonthKey('2026-02-01')).toBe('2026-02-H1')
    expect(halfMonthKey('2026-02-15')).toBe('2026-02-H1')
  })
  it('day >= 16 is H2', () => {
    expect(halfMonthKey('2026-02-16')).toBe('2026-02-H2')
    expect(halfMonthKey('2026-02-28')).toBe('2026-02-H2')
  })
})

describe('halfMonthStart', () => {
  it('H1 starts on the 1st, H2 on the 16th', () => {
    expect(halfMonthStart('2026-02-H1')).toBe('2026-02-01')
    expect(halfMonthStart('2026-02-H2')).toBe('2026-02-16')
  })
})

describe('halfMonthLabel', () => {
  it('formats as "Mon YYYY · range"', () => {
    expect(halfMonthLabel('2026-02-H1')).toBe('Feb 2026 · 1–15')
    expect(halfMonthLabel('2026-02-H2')).toBe('Feb 2026 · 16–EOM')
  })
})

describe('enumerateHalfMonths', () => {
  it('produces a contiguous ordered axis incl. endpoints, crossing a year', () => {
    expect(enumerateHalfMonths('2025-12-H2', '2026-02-H1')).toEqual([
      '2025-12-H2', '2026-01-H1', '2026-01-H2', '2026-02-H1',
    ])
  })
  it('single bucket when from === to', () => {
    expect(enumerateHalfMonths('2026-03-H1', '2026-03-H1')).toEqual(['2026-03-H1'])
  })
})

describe('familyTypes', () => {
  it('all → null (no filter)', () => {
    expect(familyTypes('all')).toBeNull()
  })
  it('coupled → the 8 DAR-coupled types', () => {
    expect(familyTypes('coupled')).toContain('tardiness_mounting')
    expect(familyTypes('coupled')).toHaveLength(8)
  })
  it('blind → the 3 import-time types', () => {
    expect(familyTypes('blind')).toEqual(['successive_do', 'workday_pattern', 'excessive_io'])
  })
})

describe('STATUS_LABELS', () => {
  it('covers every violation status', () => {
    expect(Object.keys(STATUS_LABELS).sort()).toEqual(
      ['acknowledged', 'auto_resolved', 'escalated', 'exempt', 'pending', 'resolved'])
  })
})

// ---------------------------------------------------------------------------
// Task 3: shapeSeries
// ---------------------------------------------------------------------------
import { shapeSeries } from '@/lib/manhour/crosscheck-trend'
import type { TrendNumeratorRow, ObservedShiftsRow } from '@/lib/manhour/crosscheck-trend'

describe('shapeSeries', () => {
  const buckets = ['2026-02-H1', '2026-02-H2']
  const labelFor = (k: string) => ({ d1: 'Alpha', d2: 'Bravo' }[k] ?? k)

  it('per-entity denominator (detachment): rate = count/shifts*100, gaps fill to 0/null', () => {
    const num: TrendNumeratorRow[] = [
      { bucket_key: '2026-02-H1', bucket_start: '2026-02-01', group_key: 'd1', violation_count: 5 },
      { bucket_key: '2026-02-H2', bucket_start: '2026-02-16', group_key: 'd1', violation_count: 3 },
    ]
    const obs: ObservedShiftsRow[] = [
      { bucket_key: '2026-02-H1', group_key: 'd1', observed_guard_shifts: 100 },
      { bucket_key: '2026-02-H2', group_key: 'd1', observed_guard_shifts: 50 },
    ]
    const series = shapeSeries({ numerator: num, observed: obs, buckets, labelFor })
    expect(series).toHaveLength(1)
    expect(series[0].label).toBe('Alpha')
    expect(series[0].points.map((p) => p.count)).toEqual([5, 3])
    expect(series[0].points.map((p) => p.rate)).toEqual([5, 6]) // 5/100*100, 3/50*100
  })

  it('rate is null when denominator is 0 or missing', () => {
    const num: TrendNumeratorRow[] = [
      { bucket_key: '2026-02-H1', bucket_start: '2026-02-01', group_key: 'd1', violation_count: 4 },
    ]
    const obs: ObservedShiftsRow[] = [
      { bucket_key: '2026-02-H1', group_key: 'd1', observed_guard_shifts: 0 },
    ]
    const series = shapeSeries({ numerator: num, observed: obs, buckets, labelFor })
    expect(series[0].points[0].rate).toBeNull()
    expect(series[0].points[1].count).toBe(0) // missing bucket fills to 0
  })

  it('bucket-total denominator (group_key null) broadcasts to every series', () => {
    const num: TrendNumeratorRow[] = [
      { bucket_key: '2026-02-H1', bucket_start: '2026-02-01', group_key: 'tardiness_duty', violation_count: 2 },
      { bucket_key: '2026-02-H1', bucket_start: '2026-02-01', group_key: 'undertime', violation_count: 8 },
    ]
    const obs: ObservedShiftsRow[] = [
      { bucket_key: '2026-02-H1', group_key: null, observed_guard_shifts: 200 },
    ]
    const series = shapeSeries({
      numerator: num, observed: obs, buckets: ['2026-02-H1'], labelFor: (k) => k,
    })
    const byKey = Object.fromEntries(series.map((s) => [s.groupKey, s.points[0].rate]))
    expect(byKey['tardiness_duty']).toBe(1) // 2/200*100
    expect(byKey['undertime']).toBe(4)      // 8/200*100
  })
})

// ---------------------------------------------------------------------------
// Task 4: movers, default window, CSV
// ---------------------------------------------------------------------------
import { seriesDelta, computeMovers, defaultWindow, windowDates, seriesToCsv, topSeries, combinedSeries } from '@/lib/manhour/crosscheck-trend'
import type { Series } from '@/lib/manhour/crosscheck-trend'

describe('seriesDelta', () => {
  it('delta of the last two DATA buckets (ignores zero-fill gaps)', () => {
    expect(seriesDelta([
      { bucketKey: 'b0', count: 140, observedShifts: 200, rate: 70 },
      { bucketKey: 'b1', count: 23, observedShifts: 28, rate: 82.1 },
      { bucketKey: 'b2', count: 0, observedShifts: null, rate: null },
    ], 'count')).toEqual({ prev: 140, latest: 23, delta: -117 })
  })
  it('null with fewer than 2 data buckets', () => {
    expect(seriesDelta([
      { bucketKey: 'b0', count: 3, observedShifts: 100, rate: 3 },
      { bucketKey: 'b1', count: 0, observedShifts: null, rate: null },
    ], 'count')).toBeNull()
  })
})

const mkSeries = (groupKey: string, label: string, counts: number[]): Series => ({
  groupKey, label,
  points: counts.map((c, i) => ({ bucketKey: `b${i}`, count: c, observedShifts: 100, rate: c })),
})

describe('computeMovers', () => {
  const series = [
    mkSeries('a', 'Alpha', [10, 4]),  // improved (-6)
    mkSeries('b', 'Bravo', [2, 9]),   // regressed (+7)
    mkSeries('c', 'Charlie', [5, 5]), // flat (0)
  ]
  it('improving = decrease (latest - prev < 0), ranked by magnitude', () => {
    const { improved, regressed } = computeMovers(series, 'count', 5)
    expect(improved[0].groupKey).toBe('a')
    expect(improved[0].delta).toBe(-6)
    expect(regressed[0].groupKey).toBe('b')
    expect(regressed[0].delta).toBe(7)
  })
  it('excludes a series with only ONE data bucket (a no-scan gap is not comparable)', () => {
    const onlyOne: Series = {
      groupKey: 'd', label: 'Delta',
      points: [{ bucketKey: 'b0', count: 3, observedShifts: 100, rate: 3 },
               { bucketKey: 'b1', count: 0, observedShifts: null, rate: null }],
    }
    // b1 has no scans (observedShifts null, count 0) → not real data → no comparable delta
    const { improved, regressed } = computeMovers([onlyOne], 'count', 5)
    expect([...improved, ...regressed].some((m) => m.groupKey === 'd')).toBe(false)
  })
  it('compares the last two DATA buckets, not the last two calendar buckets (count)', () => {
    // Real-world sparse case: activity in early buckets, then no-scan zero-fill gaps.
    // The mover must compare the two buckets that have data, not the trailing zeros.
    const sparse: Series = {
      groupKey: 'inoza', label: 'Inoza Tower',
      points: [
        { bucketKey: 'b0', count: 140, observedShifts: 200, rate: 70 },
        { bucketKey: 'b1', count: 23, observedShifts: 28, rate: 82.1 },
        { bucketKey: 'b2', count: 0, observedShifts: null, rate: null },
        { bucketKey: 'b3', count: 0, observedShifts: null, rate: null },
      ],
    }
    const { improved } = computeMovers([sparse], 'count', 5)
    expect(improved[0]?.groupKey).toBe('inoza')
    expect(improved[0]?.delta).toBe(-117) // 23 - 140, from the two data buckets
  })
  it('uses the rate metric when asked', () => {
    const s = [mkSeries('a', 'Alpha', [10, 4])]
    const { improved } = computeMovers(s, 'rate', 5)
    expect(improved[0].delta).toBe(-6) // rate equals count in mkSeries
  })
})

describe('defaultWindow / windowDates', () => {
  it('returns the trailing N buckets ending at the latest', () => {
    // 4 buckets: 2026-01-H2, 2026-02-H1, 2026-02-H2, 2026-03-H1
    const { fromKey, toKey } = defaultWindow('2026-03-H1', 4)
    expect(toKey).toBe('2026-03-H1')
    expect(fromKey).toBe('2026-01-H2')
  })
  it('windowDates spans from the from-bucket start to the to date', () => {
    const { from, to } = windowDates('2026-01-H1', '2026-03-H1', '2026-03-10')
    expect(from).toBe('2026-01-01')
    expect(to).toBe('2026-03-10')
  })
})

describe('seriesToCsv', () => {
  it('emits a header + one row per (series, bucket)', () => {
    // mkSeries generates bucketKeys b0, b1, … so pass matching bucket names
    const csv = seriesToCsv([mkSeries('a', 'Alpha', [10, 4])], ['b0', 'b1'])
    const lines = csv.trim().split('\n')
    expect(lines[0]).toBe('group,bucket,count,observed_guard_shifts,rate_per_100')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toBe('Alpha,b0,10,100,10')
  })
})

describe('topSeries', () => {
  it('returns the n series with the highest latest data value', () => {
    const s = [mkSeries('a','A',[1,2]), mkSeries('b','B',[9,8]), mkSeries('c','C',[5,4])]
    expect(topSeries(s, 'count', 2).map((x) => x.groupKey)).toEqual(['b','c'])
  })
})

describe('combinedSeries', () => {
  it('sums counts AND shifts for per-entity denominators', () => {
    const a: Series = { groupKey:'a', label:'A', points:[{bucketKey:'b0',count:10,observedShifts:100,rate:10}] }
    const b: Series = { groupKey:'b', label:'B', points:[{bucketKey:'b0',count:30,observedShifts:300,rate:10}] }
    const c = combinedSeries([a,b], ['b0'], false)
    expect(c.points[0].count).toBe(40)
    expect(c.points[0].observedShifts).toBe(400)
    expect(c.points[0].rate).toBe(10)
  })
  it('uses the SHARED bucket-total denominator when sharedDenominator (type/status)', () => {
    const t1: Series = { groupKey:'t1', label:'T1', points:[{bucketKey:'b0',count:2,observedShifts:200,rate:1}] }
    const t2: Series = { groupKey:'t2', label:'T2', points:[{bucketKey:'b0',count:8,observedShifts:200,rate:4}] }
    const c = combinedSeries([t1,t2], ['b0'], true)
    expect(c.points[0].count).toBe(10)
    expect(c.points[0].observedShifts).toBe(200)
    expect(c.points[0].rate).toBe(5)
  })
})
