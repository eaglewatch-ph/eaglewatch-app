import { describe, expect, it } from 'vitest'
import { accrualYearsPerMonth } from './accrual'

describe('accrualYearsPerMonth', () => {
  it('is headcount spread over twelve months', () => {
    expect(accrualYearsPerMonth(12)).toBe(1)
    expect(accrualYearsPerMonth(1784)).toBeCloseTo(148.67, 2)
  })

  it('returns null rather than a measured-looking zero when nobody is counted', () => {
    expect(accrualYearsPerMonth(0)).toBeNull()
    expect(accrualYearsPerMonth(-5)).toBeNull()
    expect(accrualYearsPerMonth(Number.NaN)).toBeNull()
  })
})
