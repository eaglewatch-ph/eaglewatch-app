// lib/experience/drawer-headline.test.ts
import { describe, it, expect } from 'vitest'
import { crewHeadline } from './drawer-headline'
import type { StockSeriesRow } from './stock-series'

const row = (over: Partial<StockSeriesRow>): StockSeriesRow => ({
  as_of: '2026-08-25', counted: 178, unknown: 3, total_days: 86_525,
  avg_days: 486, median_days: 300, hires: 4, hires_known: 178, at_risk_days: null,
  ...over,
})

describe('crewHeadline', () => {
  it('reads off the series newest point when it is the current month', () => {
    const h = crewHeadline({
      seriesLast: { month: '2026-08', value: 236.9 },
      latestRow: row({}),
      currentMonth: '2026-08',
      snapshot: { totalDays: 999_999, counted: 999, unknown: 99 }, // must be ignored
    })
    expect(h).toEqual({
      totalYears: 236.9, counted: 178, unknown: 3,
      avgYears: 236.9 / 178, source: 'series',
    })
  })

  it('falls back to the snapshot when the series newest point is a STALE month', () => {
    // Site emptied this month: stockSparklines nulls Aug, seriesEndpoints.last
    // silently falls back to July. July's total must NOT be presented as
    // current — the snapshot (today) is the honest source.
    const h = crewHeadline({
      seriesLast: { month: '2026-07', value: 226.5 },
      latestRow: row({ as_of: '2026-07-31', counted: 161 }),
      currentMonth: '2026-08',
      snapshot: { totalDays: 36_525, counted: 100, unknown: 2 },
    })
    expect(h?.source).toBe('snapshot')
    expect(h?.counted).toBe(100)
    expect(h?.unknown).toBe(2)
    expect(h?.totalYears).toBeCloseTo(36_525 / 365.25, 5)
    expect(h?.avgYears).toBeCloseTo(36_525 / 365.25 / 100, 5)
  })

  it('falls back to the snapshot when the series failed entirely', () => {
    const h = crewHeadline({
      seriesLast: null, latestRow: undefined, currentMonth: '2026-08',
      snapshot: { totalDays: 3_652.5, counted: 5, unknown: 0 },
    })
    expect(h?.source).toBe('snapshot')
    expect(h?.totalYears).toBeCloseTo(10, 5)
  })

  it('snapshot with only unknown-start members: totalYears/avg null, counts kept', () => {
    // A total over zero counted guards is undefined, not 0 — same null
    // contract as stockSparklines. The section renders "—" + the unknown
    // qualifier, never "0.0 yrs".
    const h = crewHeadline({
      seriesLast: null, latestRow: undefined, currentMonth: '2026-08',
      snapshot: { totalDays: 0, counted: 0, unknown: 4 },
    })
    expect(h).toEqual({
      totalYears: null, counted: 0, unknown: 4, avgYears: null, source: 'snapshot',
    })
  })

  it('returns null when both sources are unusable', () => {
    expect(crewHeadline({
      seriesLast: null, latestRow: undefined, currentMonth: '2026-08', snapshot: null,
    })).toBeNull()
    // Stale series + failed snapshot: the stale point must not leak through.
    expect(crewHeadline({
      seriesLast: { month: '2026-07', value: 226.5 }, latestRow: row({}),
      currentMonth: '2026-08', snapshot: null,
    })).toBeNull()
  })

  it('series-current but latestRow missing (defensive): snapshot wins', () => {
    // Shouldn't happen (the row map is built from the same rows the spark
    // came from) but a partial RPC result must not crash the drawer.
    const h = crewHeadline({
      seriesLast: { month: '2026-08', value: 236.9 }, latestRow: undefined,
      currentMonth: '2026-08', snapshot: { totalDays: 365.25, counted: 1, unknown: 0 },
    })
    expect(h?.source).toBe('snapshot')
  })
})
