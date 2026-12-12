// lib/dashboard/health/__tests__/share.test.ts
import { describe, it, expect } from 'vitest'
import { sharePct, sumSeriesValues } from '../share'

describe('sharePct', () => {
  it('returns the percentage rounded to one decimal', () => {
    expect(sharePct(412, 1194)).toBe(34.5)
    expect(sharePct(1, 3)).toBe(33.3)
  })

  it('returns 0 for a genuinely empty band over a real denominator', () => {
    // A zero numerator is a fact, not an unknown — "0%" is the honest render.
    expect(sharePct(0, 1194)).toBe(0)
  })

  it('returns null (not 0) when the denominator cannot support a share', () => {
    // Callers omit the row key on null so the tooltip drops the line rather
    // than printing a confident "0%" that reads as "this band is empty".
    expect(sharePct(5, 0)).toBeNull()
    expect(sharePct(5, -3)).toBeNull()
    expect(sharePct(Number.NaN, 100)).toBeNull()
    expect(sharePct(5, Number.POSITIVE_INFINITY)).toBeNull()
  })

  it('shares of an exhaustive partition sum to 100', () => {
    // The property the Tenure/Hiring tooltips rely on: computeTenure and
    // computeHiring both derive `total` by summing the plotted counts, so
    // every band's share is measured against exactly the bars on screen.
    const counts = [412, 388, 210, 154, 30]
    const total = counts.reduce((s, c) => s + c, 0)
    const sum = counts.reduce((s, c) => s + (sharePct(c, total) ?? 0), 0)
    expect(Math.abs(sum - 100)).toBeLessThan(0.5) // per-band rounding drift only
  })
})

describe('sumSeriesValues', () => {
  const KEYS = ['resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased'] as const

  it('sums the stacked series values on a row', () => {
    const row = { month: "Jan '26", resigned: 12, dismissed: 5, backout: 9, awol_permanent: 7, deceased: 1 }
    expect(sumSeriesValues(row, KEYS)).toBe(34)
  })

  it('skips non-numeric and missing keys instead of coercing them', () => {
    // Number(undefined) is NaN and would poison the whole sum.
    const row = { month: "Jan '26", resigned: 12, dismissed: 5 }
    expect(sumSeriesValues(row, KEYS)).toBe(17)
    expect(sumSeriesValues({ resigned: 3, dismissed: 'n/a' }, KEYS)).toBe(3)
  })

  it('returns null when no key holds a finite number', () => {
    expect(sumSeriesValues(undefined, KEYS)).toBeNull()
    expect(sumSeriesValues({ month: "Jan '26" }, KEYS)).toBeNull()
    expect(sumSeriesValues({ resigned: Number.NaN }, KEYS)).toBeNull()
  })

  it('an all-zero month sums to 0, not null', () => {
    // 0 is a real total (no exits that month); the share line is then
    // suppressed per-segment by the chart's value > 0 check, not here.
    const row = { resigned: 0, dismissed: 0, backout: 0, awol_permanent: 0, deceased: 0 }
    expect(sumSeriesValues(row, KEYS)).toBe(0)
  })
})
