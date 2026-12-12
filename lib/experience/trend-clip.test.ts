import { describe, it, expect } from 'vitest'
import { clipTrendOutliers, dropClippedMonths, monthTick } from './trend-clip'
import type { TrendPoint } from './types'

const pt = (month: string, gained: number, lost: number): TrendPoint =>
  ({ month, gained, lost, net: gained - lost })

describe('clipTrendOutliers', () => {
  it('is a no-op on normal data', () => {
    const rows = [pt('2026-01', 30, 20), pt('2026-02', 10, 45), pt('2026-03', 25, 5)]
    const r = clipTrendOutliers(rows)
    expect(r.cap).toBeNull()
    expect(r.clipped).toEqual([])
    expect(r.rows).toEqual(rows)
  })

  it('clips a single dominant lost spike (the May-2026 backfill shape)', () => {
    const rows = [pt('2026-03', 20, 30), pt('2026-04', 15, 60), pt('2026-05', 25, 5855), pt('2026-06', 30, 80)]
    const r = clipTrendOutliers(rows)
    expect(r.cap).not.toBeNull()
    // Cap padded ~20% above the largest normal magnitude (lost=80).
    expect(r.cap!).toBeGreaterThanOrEqual(80)
    expect(r.cap!).toBeLessThan(200)
    expect(r.clipped).toEqual([{ month: '2026-05', field: 'lost', actual: 5855 }])
    const may = r.rows.find(x => x.month === '2026-05')!
    expect(may.lost).toBe(r.cap)
    // Non-outlier rows untouched.
    expect(r.rows.find(x => x.month === '2026-06')!.lost).toBe(80)
  })

  it('clips gained-side outliers too', () => {
    const rows = [pt('2026-01', 900, 10), pt('2026-02', 20, 15), pt('2026-03', 25, 30)]
    const r = clipTrendOutliers(rows)
    expect(r.clipped).toEqual([{ month: '2026-01', field: 'gained', actual: 900 }])
    expect(r.rows.find(x => x.month === '2026-01')!.gained).toBe(r.cap)
  })

  it('does not clip when the largest value is small in absolute terms', () => {
    // 40 is >4x of 8, but under the 50-yr absolute floor — churn this small
    // never needs clipping.
    const rows = [pt('2026-01', 40, 2), pt('2026-02', 8, 3)]
    expect(clipTrendOutliers(rows).cap).toBeNull()
  })

  it('clips a staircase of two spikes that both dwarf normal months', () => {
    // A top-vs-next rule would let −5,855 and −1,500 protect each other
    // (5855 < 4×1500); the median baseline clips both.
    const rows = [
      pt('2026-01', 20, 30), pt('2026-02', 15, 60), pt('2026-03', 25, 80),
      pt('2026-04', 30, 45), pt('2026-05', 25, 5855), pt('2026-06', 30, 1500),
    ]
    const r = clipTrendOutliers(rows)
    expect(r.clipped.map(c => c.actual).sort((a, b) => a - b)).toEqual([1500, 5855])
    expect(r.cap!).toBeLessThan(200)
  })

  it('refuses to clip when spikes are the dominant shape of the series', () => {
    // Half the months are "spikes" — that IS the series; clipping would lie.
    const rows = [pt('2026-01', 5000, 10), pt('2026-02', 4800, 20), pt('2026-03', 5100, 15)]
    expect(clipTrendOutliers(rows).cap).toBeNull()
  })

  it('handles all-zero rows', () => {
    const rows = [pt('2026-01', 0, 0), pt('2026-02', 0, 0)]
    const r = clipTrendOutliers(rows)
    expect(r.cap).toBeNull()
    expect(r.rows).toEqual(rows)
  })
})

describe('monthTick', () => {
  it('formats YYYY-MM as short month + 2-digit year', () => {
    expect(monthTick('2026-05')).toBe("May '26")
    expect(monthTick('2025-08')).toBe("Aug '25")
    expect(monthTick('2026-01')).toBe("Jan '26")
  })
})

describe('dropClippedMonths', () => {
  const rows = [
    { month: '2026-01', gained: 10, lost: 8, net: 2 },
    { month: '2026-02', gained: 12, lost: 5855, net: -5843 },
    { month: '2026-03', gained: 9, lost: 12, net: -3 },
  ]
  it('removes every month with a clipped bar', () => {
    const clip = clipTrendOutliers(rows)
    expect(clip.clipped.map(c => c.month)).toEqual(['2026-02'])
    expect(dropClippedMonths(rows, clip).map(r => r.month)).toEqual(['2026-01', '2026-03'])
  })
  it('returns rows unchanged (same reference) when nothing was clipped', () => {
    const clean = [
      { month: '2026-01', gained: 10, lost: 8, net: 2 },
      { month: '2026-02', gained: 12, lost: 9, net: 3 },
    ]
    const clip = clipTrendOutliers(clean)
    expect(dropClippedMonths(clean, clip)).toBe(clean)
  })
})
