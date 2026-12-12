import { describe, it, expect } from 'vitest'
import {
  bucketEraPoints,
  buildEraSeries,
  buildStackedSeries,
  cumulateStacked,
  enumerateBuckets,
  latestKpi,
  mergeVal,
  netSeries,
  pickEraRows,
  sourceLabel,
  sparkline,
  sumDimsToGroups,
  sumKpi,
  sumOrNull,
  sumSparklines,
  topDims,
  type EraPoint,
} from './chart-data'
import type { StatRow } from './types'
import { METRIC_COVERAGE } from './coverage'

function row(day: string, metric_key: string, dim: string, value: number, source: StatRow['source'] = 'app'): StatRow {
  return { day, metric_key, dim, value, source }
}

describe('enumerateBuckets', () => {
  it('day granularity returns every day in range inclusive', () => {
    expect(enumerateBuckets('2026-01-01', '2026-01-03', 'day')).toEqual([
      '2026-01-01', '2026-01-02', '2026-01-03',
    ])
  })

  it('week granularity starts at weekStart(from) and steps 7 days', () => {
    // 2026-05-01 is a Friday; its week starts 2026-04-27 (Monday).
    expect(enumerateBuckets('2026-05-01', '2026-05-10', 'week')).toEqual([
      '2026-04-27', '2026-05-04',
    ])
  })

  it('month granularity starts at monthStart(from) and steps a month', () => {
    expect(enumerateBuckets('2026-04-17', '2026-06-05', 'month')).toEqual([
      '2026-04-01', '2026-05-01', '2026-06-01',
    ])
  })

  it('single-day range returns exactly one bucket', () => {
    expect(enumerateBuckets('2026-01-01', '2026-01-01', 'day')).toEqual(['2026-01-01'])
  })
})

describe('loan figures across the zero floor (13 Aug)', () => {
  it.each(['loans_started', 'loans_returned'] as const)(
    '%s: a month bucket straddling the floor counts every exact loan (5, not just the 2 after the floor)',
    (key) => {
      const rows: StatRow[] = [
        row('2026-08-05', key, 'total', 3, 'app'),
        row('2026-08-20', key, 'total', 2, 'app'),
      ]
      const out = buildEraSeries(rows, key, 'total', {
        from: '2026-08-01', to: '2026-08-31', granularity: 'month',
        reliableFrom: METRIC_COVERAGE[key].reliableFrom,
      })
      expect(out).toHaveLength(1)
      expect(mergeVal(out[0])).toBe(5)
      expect(out[0].ramp).toBeNull()
    },
  )

  it.each(['loans_started', 'loans_returned'] as const)(
    '%s: loans before the floor are exact app counts, not the muted ramp era',
    (key) => {
      const out = buildEraSeries([row('2026-07-01', key, 'total', 4, 'app')], key, 'total', {
        from: '2026-06-03', to: '2026-08-12', granularity: 'day',
        reliableFrom: METRIC_COVERAGE[key].reliableFrom,
      })
      const p = out.find((x) => x.day === '2026-07-01')!
      expect(p).toMatchObject({ app: 4, ramp: null })
    },
  )
})

describe('buildEraSeries', () => {
  it('an absent day stays all-null (rule 1)', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'resigned', 'total', 5, 'app'),
      row('2026-01-03', 'resigned', 'total', 7, 'app'),
    ]
    const out = buildEraSeries(rows, 'resigned', 'total', {
      from: '2026-01-01', to: '2026-01-03', granularity: 'day',
    })
    expect(out).toHaveLength(3)
    expect(out[1]).toEqual({ day: '2026-01-02', sheet: null, ramp: null, app: null, manual: null })
  })

  it('a genuine value:0 row lands as 0, not null', () => {
    const rows: StatRow[] = [row('2026-01-01', 'resigned', 'total', 0, 'app')]
    const out = buildEraSeries(rows, 'resigned', 'total', {
      from: '2026-01-01', to: '2026-01-01', granularity: 'day',
    })
    expect(out[0].app).toBe(0)
  })

  it('app rows before reliableFrom land in ramp, on/after land in app', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'x', 'total', 1, 'app'),
      row('2026-01-05', 'x', 'total', 2, 'app'),
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-01-01', to: '2026-01-05', granularity: 'day', reliableFrom: '2026-01-03',
    })
    expect(out[0]).toMatchObject({ day: '2026-01-01', ramp: 1, app: null })
    expect(out[4]).toMatchObject({ day: '2026-01-05', ramp: null, app: 2 })
  })

  it('does NOT join ramp and app across a null gap', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'x', 'total', 1, 'app'),
      row('2026-01-05', 'x', 'total', 2, 'app'),
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-01-01', to: '2026-01-05', granularity: 'day', reliableFrom: '2026-01-03',
    })
    // day 04 (immediately before the first app point) has no ramp data, so no join.
    expect(out[3].ramp).toBeNull()
    expect(out[4].ramp).toBeNull()
  })

  it('joins ramp into app on the boundary when the previous bucket has ramp data', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'x', 'total', 1, 'app'), // < reliableFrom -> ramp
      row('2026-01-02', 'x', 'total', 2, 'app'), // >= reliableFrom -> app
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-01-01', to: '2026-01-02', granularity: 'day', reliableFrom: '2026-01-02',
    })
    expect(out[0]).toMatchObject({ day: '2026-01-01', ramp: 1, app: null })
    // The join point copies the first app value into ramp so the segments visually connect.
    expect(out[1]).toMatchObject({ day: '2026-01-02', ramp: 2, app: 2 })
  })

  it('sheet and app rows on the same day coexist (both non-null)', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'x', 'total', 3, 'sheet'),
      row('2026-01-01', 'x', 'total', 4, 'app'),
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-01-01', to: '2026-01-01', granularity: 'day',
    })
    expect(out[0]).toMatchObject({ sheet: 3, app: 4 })
  })

  it('aggregates within a week bucket', () => {
    const rows: StatRow[] = [
      row('2026-04-27', 'x', 'total', 1, 'app'), // Monday
      row('2026-04-28', 'x', 'total', 2, 'app'),
      row('2026-05-01', 'x', 'total', 3, 'app'), // Friday, same week
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-04-27', to: '2026-05-01', granularity: 'week',
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ day: '2026-04-27', app: 6 })
  })

  it('partitions ramp vs app by RAW row day BEFORE bucketing, not by the bucket start — a week bucket straddling reliableFrom must not merge the two eras into one number under one label', () => {
    // Week of 2026-06-08 (Mon) .. 2026-06-14 (Sun); reliableFrom falls mid-week
    // on 06-11. 06-09/06-10 are ramp-quality, 06-12/06-13 are reliable.
    const rows: StatRow[] = [
      row('2026-06-09', 'x', 'total', 100, 'app'),
      row('2026-06-10', 'x', 'total', 200, 'app'),
      row('2026-06-12', 'x', 'total', 3, 'app'),
      row('2026-06-13', 'x', 'total', 4, 'app'),
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-06-08', to: '2026-06-14', granularity: 'week', reliableFrom: '2026-06-11',
    })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ day: '2026-06-08', ramp: 300, app: 7 })
  })

  it('averages the ramp and app subsets of a straddling bucket independently (avg aggregate)', () => {
    const rows: StatRow[] = [
      row('2026-06-09', 'x', 'total', 100, 'app'),
      row('2026-06-10', 'x', 'total', 200, 'app'),
      row('2026-06-12', 'x', 'total', 3, 'app'),
      row('2026-06-13', 'x', 'total', 4, 'app'),
    ]
    const out = buildEraSeries(rows, 'x', 'total', {
      from: '2026-06-08', to: '2026-06-14', granularity: 'week',
      reliableFrom: '2026-06-11', aggregate: 'avg',
    })
    // ramp avg = (100+200)/2 = 150 over its own 2 observed days; app avg = (3+4)/2 = 3.5
    expect(out[0]).toMatchObject({ day: '2026-06-08', ramp: 150, app: 3.5 })
  })
})

describe('pickEraRows', () => {
  it('keeps sheet on a day <= SHEET_ERA_END when both sources are present', () => {
    const rows: StatRow[] = [
      row('2026-04-15', 'x', 'total', 10, 'sheet'),
      row('2026-04-15', 'x', 'total', 20, 'app'),
    ]
    const out = pickEraRows(rows)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ source: 'sheet', value: 10 })
  })

  it('keeps app on a day after SHEET_ERA_END when both sources are present', () => {
    const rows: StatRow[] = [
      row('2026-05-15', 'x', 'total', 10, 'sheet'),
      row('2026-05-15', 'x', 'total', 20, 'app'),
    ]
    const out = pickEraRows(rows)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ source: 'app', value: 20 })
  })

  it('passes single-source days through unchanged', () => {
    const rows: StatRow[] = [row('2026-06-01', 'x', 'total', 5, 'app')]
    expect(pickEraRows(rows)).toEqual(rows)
  })

  it('is order-independent on a sheet-era day when neither candidate is the preferred source: manual beats app', () => {
    const manualFirst: StatRow[] = [
      row('2026-04-15', 'x', 'total', 1, 'manual'),
      row('2026-04-15', 'x', 'total', 2, 'app'),
    ]
    const appFirst: StatRow[] = [
      row('2026-04-15', 'x', 'total', 2, 'app'),
      row('2026-04-15', 'x', 'total', 1, 'manual'),
    ]
    expect(pickEraRows(manualFirst)).toEqual([row('2026-04-15', 'x', 'total', 1, 'manual')])
    expect(pickEraRows(appFirst)).toEqual([row('2026-04-15', 'x', 'total', 1, 'manual')])
  })

  it('is order-independent on a post-sheet-era day when neither candidate is the preferred source: manual beats sheet', () => {
    const manualFirst: StatRow[] = [
      row('2026-05-15', 'x', 'total', 1, 'manual'),
      row('2026-05-15', 'x', 'total', 9, 'sheet'),
    ]
    const sheetFirst: StatRow[] = [
      row('2026-05-15', 'x', 'total', 9, 'sheet'),
      row('2026-05-15', 'x', 'total', 1, 'manual'),
    ]
    expect(pickEraRows(manualFirst)).toEqual([row('2026-05-15', 'x', 'total', 1, 'manual')])
    expect(pickEraRows(sheetFirst)).toEqual([row('2026-05-15', 'x', 'total', 1, 'manual')])
  })
})

describe('buildStackedSeries', () => {
  it('turns dims into keys', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'movement_in', 'on_duty', 5, 'app'),
      row('2026-01-01', 'movement_in', 'borrowed', 3, 'app'),
    ]
    const out = buildStackedSeries(rows, 'movement_in', ['on_duty', 'borrowed'], {
      from: '2026-01-01', to: '2026-01-01', granularity: 'day',
    })
    expect(out).toEqual([{ day: '2026-01-01', on_duty: 5, borrowed: 3 }])
  })

  it('an absent day is all-null across every dim', () => {
    const rows: StatRow[] = [row('2026-01-01', 'movement_in', 'on_duty', 5, 'app')]
    const out = buildStackedSeries(rows, 'movement_in', ['on_duty', 'borrowed'], {
      from: '2026-01-01', to: '2026-01-02', granularity: 'day',
    })
    expect(out[1]).toEqual({ day: '2026-01-02', on_duty: null, borrowed: null })
  })

  it('does not double-count an overlap day (era-deduped)', () => {
    const rows: StatRow[] = [
      row('2026-04-15', 'x', 'a', 10, 'sheet'),
      row('2026-04-15', 'x', 'a', 999, 'app'),
    ]
    const out = buildStackedSeries(rows, 'x', ['a'], {
      from: '2026-04-15', to: '2026-04-15', granularity: 'day',
    })
    expect(out[0].a).toBe(10)
  })
})

describe('topDims', () => {
  const rows: StatRow[] = [
    row('2026-01-01', 'm', 'a', 10, 'app'),
    row('2026-01-01', 'm', 'b', 30, 'app'),
    row('2026-01-01', 'm', 'c', 20, 'app'),
    row('2026-01-01', 'm', 'total', 60, 'app'),
    row('2026-01-01', 'm', '', 5, 'app'),
  ]

  it('orders dims by summed value descending', () => {
    expect(topDims(rows, 'm', 3)).toEqual(['b', 'c', 'a'])
  })

  it('excludes total and empty-string dims', () => {
    expect(topDims(rows, 'm', 3)).not.toContain('total')
    expect(topDims(rows, 'm', 3)).not.toContain('')
  })

  it('caps at n', () => {
    expect(topDims(rows, 'm', 1)).toEqual(['b'])
  })
})

describe('sumDimsToGroups', () => {
  it('maps dims to groups, folds unknown dims into other, drops total, sums within group', () => {
    const groups = { g1: ['a', 'b'], g2: ['c'] }
    const rows: StatRow[] = [
      row('2026-01-01', 'm', 'a', 5, 'app'),
      row('2026-01-01', 'm', 'b', 7, 'app'),
      row('2026-01-01', 'm', 'c', 3, 'app'),
      row('2026-01-01', 'm', 'd', 9, 'app'), // unmapped -> other
      row('2026-01-01', 'm', 'total', 999, 'app'), // dropped
    ]
    const out = sumDimsToGroups(rows, 'm', groups)
    const byDim = Object.fromEntries(out.map((r) => [r.dim, r.value]))
    expect(byDim).toEqual({ g1: 12, g2: 3, other: 9 })
  })
})

describe('sumDimsToGroups -> buildStackedSeries (composite, Movements tab shape)', () => {
  it('on a sheet-era overlap day, two dims mapping to the same group from different sources era-dedupe (sheet wins outright, not added to app)', () => {
    // Day <= SHEET_ERA_END (2026-04-30): dim 'a' (sheet) and dim 'b' (app) both
    // map to group 'g1'. sumDimsToGroups keys by day+group+SOURCE, so it does
    // NOT merge them into one number — it hands buildStackedSeries two
    // same-day 'g1' rows, one per source, and pickEraRows must then resolve
    // the era-overlap the same way it does for a single ungrouped dim: sheet
    // wins outright on a sheet-era day, the app value is dropped entirely
    // rather than summed in.
    const rows: StatRow[] = [
      row('2026-04-15', 'm', 'a', 5, 'sheet'),
      row('2026-04-15', 'm', 'b', 999, 'app'),
    ]
    const grouped = sumDimsToGroups(rows, 'm', { g1: ['a', 'b'] })
    const out = buildStackedSeries(grouped, 'm', ['g1'], {
      from: '2026-04-15', to: '2026-04-15', granularity: 'day',
    })
    expect(out[0].g1).toBe(5)
  })
})

describe('cumulateStacked', () => {
  it('carries the running sum through null days and stays monotone non-decreasing', () => {
    const wideRows: Array<{ day: string } & Record<string, number | null>> = [
      { day: '2026-01-01', a: 2, b: null },
      { day: '2026-01-02', a: null, b: 3 },
      { day: '2026-01-03', a: 1, b: null },
    ] as never
    const out = cumulateStacked(wideRows, ['a', 'b'])
    expect(out).toEqual([
      { day: '2026-01-01', a: 2, b: 0 },
      { day: '2026-01-02', a: 2, b: 3 },
      { day: '2026-01-03', a: 3, b: 3 },
    ])
    for (const d of ['a', 'b'] as const) {
      for (let i = 1; i < out.length; i++) expect(out[i][d]).toBeGreaterThanOrEqual(out[i - 1][d])
    }
  })
})

describe('netSeries', () => {
  it('is null unless both sides have a value in that era, and subtracts otherwise', () => {
    const inPoints: EraPoint[] = [
      { day: '2026-01-01', sheet: 10, ramp: null, app: null, manual: null },
      { day: '2026-01-02', sheet: null, ramp: null, app: 5, manual: null },
    ]
    const outPoints: EraPoint[] = [
      { day: '2026-01-01', sheet: 4, ramp: null, app: null, manual: null },
      { day: '2026-01-02', sheet: null, ramp: null, app: null, manual: null },
    ]
    const out = netSeries(inPoints, outPoints)
    expect(out[0]).toEqual({ day: '2026-01-01', sheet: 6, ramp: null, app: null, manual: null })
    // day 2: `in` has app=5 but `out` has app=null -> net app must be null, not 5.
    expect(out[1]).toEqual({ day: '2026-01-02', sheet: null, ramp: null, app: null, manual: null })
  })
})

describe('sumKpi', () => {
  it('returns null when the range has no rows at all (absent ≠ zero)', () => {
    const rows: StatRow[] = [row('2026-01-01', 'm', 'd', 5, 'app')]
    expect(sumKpi(rows, 'm', 'd', '2026-02-01', '2026-02-28')).toBeNull()
  })

  it('sums matching rows in range', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'm', 'd', 5, 'app'),
      row('2026-01-02', 'm', 'd', 7, 'app'),
    ]
    expect(sumKpi(rows, 'm', 'd', '2026-01-01', '2026-01-02')).toBe(12)
  })

  it('is era-deduped', () => {
    const rows: StatRow[] = [
      row('2026-04-15', 'm', 'd', 10, 'sheet'),
      row('2026-04-15', 'm', 'd', 999, 'app'),
    ]
    expect(sumKpi(rows, 'm', 'd', '2026-04-01', '2026-04-30')).toBe(10)
  })
})

describe('latestKpi', () => {
  it('picks the max day within range', () => {
    const rows: StatRow[] = [
      row('2026-01-01', 'm', 'd', 1, 'app'),
      row('2026-01-05', 'm', 'd', 9, 'app'),
      row('2026-01-03', 'm', 'd', 5, 'app'),
    ]
    expect(latestKpi(rows, 'm', 'd', '2026-01-01', '2026-01-05')).toEqual({ day: '2026-01-05', value: 9 })
  })

  it('returns null when never observed in range', () => {
    const rows: StatRow[] = [row('2026-01-01', 'm', 'd', 1, 'app')]
    expect(latestKpi(rows, 'm', 'd', '2026-02-01', '2026-02-28')).toBeNull()
  })
})

describe('mergeVal', () => {
  it.each([
    ['app wins over everything', { sheet: 24, ramp: 0.3, app: 5, manual: 9 }, 5],
    ['sheet wins when app is absent', { sheet: 24, ramp: 0.3, app: null, manual: null }, 24],
    ['manual wins over ramp when app and sheet are absent', { sheet: null, ramp: 0.3, app: null, manual: 9 }, 9],
    ['ramp is the last resort', { sheet: null, ramp: 0.3, app: null, manual: null }, 0.3],
    ['all-null stays null', { sheet: null, ramp: null, app: null, manual: null }, null],
  ] satisfies Array<[string, Omit<EraPoint, 'day'>, number | null]>)('%s', (_label, fields, expected) => {
    expect(mergeVal({ day: '2026-01-01', ...fields })).toBe(expected)
  })
})

describe('sourceLabel', () => {
  it.each([
    ['app', { sheet: 24, ramp: 0.3, app: 5, manual: 9 }, 'app'],
    ['sheet', { sheet: 24, ramp: 0.3, app: null, manual: null }, 'sheet'],
    ['manual', { sheet: null, ramp: 0.3, app: null, manual: 9 }, 'manual'],
    ['app (ramp)', { sheet: null, ramp: 0.3, app: null, manual: null }, 'app (ramp)'],
    ['empty string when nothing is set', { sheet: null, ramp: null, app: null, manual: null }, ''],
  ] satisfies Array<[string, Omit<EraPoint, 'day'>, string]>)('names the era mergeVal picked: %s', (_label, fields, expected) => {
    expect(sourceLabel({ day: '2026-01-01', ...fields })).toBe(expected)
  })
})

describe('sumOrNull', () => {
  it('sums non-null values, treating a null sibling as 0', () => {
    expect(sumOrNull([5, null, 3])).toBe(8)
  })

  it('is null only when every input is null', () => {
    expect(sumOrNull([null, null, null])).toBeNull()
  })

  it('a single non-null value passes through', () => {
    expect(sumOrNull([null, 7, null])).toBe(7)
  })

  it('empty input is null', () => {
    expect(sumOrNull([])).toBeNull()
  })
})

describe('sumSparklines', () => {
  it('sums element-wise, null-safe per day', () => {
    const a = [1, null, 3]
    const b = [null, null, 4]
    const c = [2, null, null]
    expect(sumSparklines([a, b, c])).toEqual([3, null, 7])
  })

  it('empty input array is empty output', () => {
    expect(sumSparklines([])).toEqual([])
  })
})

describe('sparkline', () => {
  it('without reliableFrom, every app row is unsplit and wins (current behavior)', () => {
    const day = '2026-05-20'
    const rows: StatRow[] = [
      row(day, 'movement_in', 'total', 24, 'sheet'),
      row(day, 'movement_in', 'total', 0.3, 'app'),
    ]
    expect(sparkline(rows, 'movement_in', 'total', day, day)).toEqual([0.3])
  })

  it('with reliableFrom, a pre-reliable app row becomes ramp and loses to the same-day sheet value', () => {
    const day = '2026-05-20'
    const rows: StatRow[] = [
      row(day, 'movement_in', 'total', 24, 'sheet'),
      row(day, 'movement_in', 'total', 0.3, 'app'),
    ]
    // reliableFrom is later than `day`, so the app row is ramp-quality here.
    expect(sparkline(rows, 'movement_in', 'total', day, day, '2026-05-28')).toEqual([24])
  })

  it('preserves nulls for an absent day', () => {
    const rows: StatRow[] = [row('2026-01-01', 'm', 'd', 5, 'app')]
    expect(sparkline(rows, 'm', 'd', '2026-01-01', '2026-01-02')).toEqual([5, null])
  })
})

describe('bucketEraPoints', () => {
  function pt(day: string, p: Partial<EraPoint> = {}): EraPoint {
    return { day, sheet: null, ramp: null, app: null, manual: null, ...p }
  }

  it('day granularity is a no-op', () => {
    const points = [pt('2026-08-01', { app: 3 }), pt('2026-08-02')]
    expect(bucketEraPoints(points, 'day', 'sum')).toEqual(points)
  })

  it('sums each era over its own observed days, null when never observed', () => {
    const points = [
      pt('2026-08-01', { app: 3 }),
      pt('2026-08-02', { app: 4, sheet: 10 }),
      pt('2026-08-03'),
    ]
    const out = bucketEraPoints(points, 'month', 'sum')
    // 2 of August's 31 days had data in some era.
    expect(out).toEqual([pt('2026-08-01', { app: 7, sheet: 10, observedDays: 2, totalDays: 31 })])
  })

  it('averages over observed days only, rounded to 2dp like bucketByGranularity', () => {
    const points = [
      pt('2026-08-01', { app: 1 }),
      pt('2026-08-02', { app: 2 }),
      pt('2026-08-03', { app: 2 }),
      pt('2026-08-04'),
    ]
    const out = bucketEraPoints(points, 'month', 'avg')
    expect(out[0].app).toBe(1.67)
  })

  it('keeps empty buckets as all-null points on the bucket axis', () => {
    const points = [
      pt('2026-08-03', { app: 5 }), // Mon of week 08-03
      pt('2026-08-10'),             // Mon of week 08-10 — nothing observed
      pt('2026-08-17', { app: 7 }),
    ]
    const out = bucketEraPoints(points, 'week', 'sum')
    expect(out.map((p) => p.day)).toEqual(['2026-08-03', '2026-08-10', '2026-08-17'])
    expect(out.map((p) => p.app)).toEqual([5, null, 7])
  })
})

describe('enumerateBuckets — end of the calendar', () => {
  it('terminates when the range reaches 9999-12-31 (the next key sorts before it as a string)', { timeout: 2000 }, () => {
    expect(enumerateBuckets('9999-12-30', '9999-12-31', 'day')).toEqual(['9999-12-30', '9999-12-31'])
    expect(enumerateBuckets('9999-12-01', '9999-12-31', 'month')).toEqual(['9999-12-01'])
  })
})
