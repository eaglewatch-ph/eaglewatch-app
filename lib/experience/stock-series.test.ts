// lib/experience/stock-series.test.ts
import { describe, expect, it } from 'vitest'
import { DAYS_PER_YEAR } from './constants'
import type { StockDelta } from './stock-decomposition'
import { firstKnownMonth, seriesEndpoints, stockMonthlyRows, stockPanelSummary, stockSparklines, type StockSeriesRow } from './stock-series'

function row(over: Partial<StockSeriesRow> & { as_of: string }): StockSeriesRow {
  return {
    counted: 10,
    unknown: 0,
    total_days: 3652.5,
    avg_days: 365.25,
    median_days: 365.25,
    hires: 4,
    hires_known: 10,
    at_risk_days: 730.5,
    ...over,
  }
}

const MONTHS = ['2026-06', '2026-07', '2026-08']

describe('stockSparklines', () => {
  it('converts days to years and aligns rows to the month list', () => {
    const s = stockSparklines(
      [row({ as_of: '2026-06-30' }), row({ as_of: '2026-07-31' }), row({ as_of: '2026-08-24' })],
      MONTHS,
    )
    expect(s.totalYears.map(p => p.month)).toEqual(MONTHS)
    expect(s.totalYears[0].value).toBeCloseTo(10)
    expect(s.avgYears[0].value).toBeCloseTo(1)
    expect(s.medianYears[0].value).toBeCloseTo(1)
    expect(s.atRiskYears[0].value).toBeCloseTo(2)
    expect(s.counted[0].value).toBe(10)
    expect(s.newHirePct[0].value).toBeCloseTo(40)
  })

  it('nulls a month the RPC returned no row for, keeping the others in place', () => {
    const s = stockSparklines([row({ as_of: '2026-08-24' })], MONTHS)
    expect(s.totalYears.map(p => p.value == null)).toEqual([true, true, false])
    expect(s.counted.map(p => p.value)).toEqual([null, null, 10])
  })

  it('nulls the years metrics for an empty roster instead of plotting 0', () => {
    // The unit-filter case: a detachment that had no members that month.
    const s = stockSparklines(
      [row({ as_of: '2026-06-30', counted: 0, total_days: 0, avg_days: null, median_days: null, hires: 0, hires_known: 0 })],
      ['2026-06'],
    )
    expect(s.totalYears[0].value).toBeNull()
    expect(s.avgYears[0].value).toBeNull()
    expect(s.medianYears[0].value).toBeNull()
    expect(s.newHirePct[0].value).toBeNull()
    // A real zero headcount IS the answer for the "Guards counted" tile.
    expect(s.counted[0].value).toBe(0)
  })

  it('nulls at-risk for months the status ledger cannot answer', () => {
    const s = stockSparklines(
      [
        row({ as_of: '2026-06-30', at_risk_days: null }),
        row({ as_of: '2026-07-31', at_risk_days: 0 }),
        row({ as_of: '2026-08-24', at_risk_days: DAYS_PER_YEAR }),
      ],
      MONTHS,
    )
    // null = unknowable; 0 = known and genuinely nobody out.
    expect(s.atRiskYears.map(p => p.value)).toEqual([null, 0, 1])
  })
})

describe('stockMonthlyRows', () => {
  const TODAY = '2026-08-24'

  it('dates each row at the month-end, and the in-progress month at today', () => {
    const rows = stockMonthlyRows(
      [row({ as_of: '2026-06-30' }), row({ as_of: '2026-07-31' }), row({ as_of: '2026-08-24' })],
      MONTHS, TODAY,
    )
    expect(rows.map(r => r.asOf)).toEqual(['2026-06-30', '2026-07-31', TODAY])
    expect(rows.map(r => r.month)).toEqual(MONTHS)
  })

  it('carries the same values — and the same blanks — as the sparklines', () => {
    // The whole point of deriving the table from stockSparklines: a printed
    // cell and the line above it can never be built from different math.
    const src = [
      row({ as_of: '2026-06-30', counted: 0, total_days: 0, avg_days: null, median_days: null, hires: 0, hires_known: 0, at_risk_days: null }),
      row({ as_of: '2026-07-31' }),
      row({ as_of: '2026-08-24' }),
    ]
    const rows = stockMonthlyRows(src, MONTHS, TODAY)
    const s = stockSparklines(src, MONTHS)
    expect(rows.map(r => r.totalYears)).toEqual(s.totalYears.map(p => p.value))
    expect(rows.map(r => r.avgYears)).toEqual(s.avgYears.map(p => p.value))
    expect(rows.map(r => r.medianYears)).toEqual(s.medianYears.map(p => p.value))
    expect(rows.map(r => r.newHirePct)).toEqual(s.newHirePct.map(p => p.value))
    expect(rows.map(r => r.atRiskYears)).toEqual(s.atRiskYears.map(p => p.value))
    // Blank, not 0, for the empty-roster month.
    expect(rows[0].avgYears).toBeNull()
    expect(rows[0].atRiskYears).toBeNull()
  })

  it('emits a row per requested month even when the RPC skipped one', () => {
    const rows = stockMonthlyRows([row({ as_of: '2026-08-24' })], MONTHS, TODAY)
    expect(rows).toHaveLength(3)
    // A head-count of zero is a fact; the years metrics stay unknown.
    expect(rows[0].counted).toBe(0)
    expect(rows[0].unknown).toBe(0)
    expect(rows[0].totalYears).toBeNull()
  })

  it('leaves the movement split null when the caller asks only for levels', () => {
    // The PDF's monthly block: it renders the levels and never the split, so
    // the fan-out that produces the split must stay opt-in.
    const rows = stockMonthlyRows([row({ as_of: '2026-08-24' })], MONTHS, TODAY)
    expect(rows.map(r => r.delta)).toEqual([null, null, null])
  })

  it('attaches each month its own split, and null for a month with none', () => {
    // A failed predecessor reading costs one month its split, not its levels
    // — and null must survive as null, never collapse to a zero movement.
    const src = [row({ as_of: '2026-06-30' }), row({ as_of: '2026-07-31' }), row({ as_of: '2026-08-24' })]
    const jul: StockDelta = {
      accrualYears: 1.2, joinedYears: 3, leftYears: 0.5, joinedCount: 2, leftCount: 1, stayedCount: 9,
    }
    const rows = stockMonthlyRows(src, MONTHS, TODAY, new Map([['2026-06', null], ['2026-07', jul]]))
    expect(rows[0].delta).toBeNull()
    expect(rows[1].delta).toEqual(jul)
    // A month absent from the map is unknown too, not zero.
    expect(rows[2].delta).toBeNull()
    // Levels are untouched by any of it.
    expect(rows[0].totalYears).toBeCloseTo(10)
  })
})

describe('firstKnownMonth', () => {
  it('names the month a partial series starts at', () => {
    expect(firstKnownMonth([
      { month: '2026-06', value: null },
      { month: '2026-07', value: 3 },
      { month: '2026-08', value: 4 },
    ])).toBe('2026-07')
  })

  it('returns null when the series is complete or entirely empty', () => {
    expect(firstKnownMonth([{ month: '2026-06', value: 1 }, { month: '2026-07', value: 2 }])).toBeNull()
    expect(firstKnownMonth([{ month: '2026-06', value: null }])).toBeNull()
  })
})

describe('seriesEndpoints', () => {
  it('reports the newest reading, the oldest, and the movement between them', () => {
    const e = seriesEndpoints([
      { month: '2026-06', value: 100 },
      { month: '2026-07', value: 110 },
      { month: '2026-08', value: 130.5 },
    ])
    expect(e.first).toEqual({ month: '2026-06', value: 100 })
    expect(e.last).toEqual({ month: '2026-08', value: 130.5 })
    expect(e.change).toBeCloseTo(30.5)
  })

  it('measures from the first month that HAS an answer, not from a null', () => {
    // A site that only opened part-way through the window.
    const e = seriesEndpoints([
      { month: '2026-06', value: null },
      { month: '2026-07', value: 20 },
      { month: '2026-08', value: 26 },
    ])
    expect(e.first?.month).toBe('2026-07')
    expect(e.change).toBeCloseTo(6)
  })

  it('has no movement to report from a single reading', () => {
    const e = seriesEndpoints([{ month: '2026-07', value: null }, { month: '2026-08', value: 26 }])
    expect(e.last).toEqual({ month: '2026-08', value: 26 })
    expect(e.first).toEqual({ month: '2026-08', value: 26 })
    expect(e.change).toBeNull()
  })

  it('is empty for a series with no answers at all', () => {
    const e = seriesEndpoints([{ month: '2026-07', value: null }, { month: '2026-08', value: null }])
    expect(e.first).toBeNull()
    expect(e.last).toBeNull()
    expect(e.change).toBeNull()
  })

  it('treats a genuine zero as an answer, not as missing', () => {
    const e = seriesEndpoints([{ month: '2026-07', value: 0 }, { month: '2026-08', value: 4 }])
    expect(e.first?.value).toBe(0)
    expect(e.change).toBe(4)
  })
})

describe('stockPanelSummary', () => {
  it('reads the headline off the newest plotted point, with its head-counts', () => {
    const s = stockPanelSummary(
      [
        row({ as_of: '2026-06-30', total_days: DAYS_PER_YEAR * 100, counted: 40 }),
        row({ as_of: '2026-07-31', total_days: DAYS_PER_YEAR * 110, counted: 44 }),
        row({ as_of: '2026-08-24', total_days: DAYS_PER_YEAR * 130, counted: 50, unknown: 3 }),
      ],
      MONTHS,
    )!
    // The headline IS the last point of the line under it — that identity is
    // the whole reason the card needs no second query.
    expect(s.totalYears).toBeCloseTo(130)
    expect(s.points.at(-1)!.value).toBeCloseTo(130)
    expect(s.points).toHaveLength(3)
    // Head-counts come from the row behind that same newest reading.
    expect(s.counted).toBe(50)
    expect(s.unknown).toBe(3)
    expect(s.change).toBeCloseTo(30)
    expect(s.changeFrom).toBe('2026-06')
    // Complete series — nothing to caption.
    expect(s.partialFrom).toBeNull()
  })

  it('measures a part-window unit from its first real month and says so', () => {
    // A client whose sites only opened part-way through the window: reporting
    // the movement "since" the window's start would imply a full year of it.
    const s = stockPanelSummary(
      [
        row({ as_of: '2026-06-30', counted: 0, total_days: 0, avg_days: null, median_days: null, hires: 0, hires_known: 0 }),
        row({ as_of: '2026-07-31', total_days: DAYS_PER_YEAR * 20, counted: 8 }),
        row({ as_of: '2026-08-24', total_days: DAYS_PER_YEAR * 26, counted: 9 }),
      ],
      MONTHS,
    )!
    expect(s.points[0].value).toBeNull()
    expect(s.change).toBeCloseTo(6)
    expect(s.changeFrom).toBe('2026-07')
    expect(s.partialFrom).toBe('2026-07')
  })

  it('reports no movement from a single reading rather than a flat 0', () => {
    const s = stockPanelSummary(
      [row({ as_of: '2026-08-24', total_days: DAYS_PER_YEAR * 26, counted: 9 })],
      MONTHS,
    )!
    expect(s.totalYears).toBeCloseTo(26)
    expect(s.change).toBeNull()
    expect(s.changeFrom).toBeNull()
  })

  it('is null when no month has an answer — an empty state, not 0.0 yrs', () => {
    // Every month empty: a unit with nobody on record. Rendering 0.0 yrs here
    // would claim its guards have no service.
    expect(stockPanelSummary([], MONTHS)).toBeNull()
    expect(stockPanelSummary(
      [row({ as_of: '2026-08-24', counted: 0, total_days: 0, avg_days: null, median_days: null, hires: 0, hires_known: 0 })],
      MONTHS,
    )).toBeNull()
  })
})
