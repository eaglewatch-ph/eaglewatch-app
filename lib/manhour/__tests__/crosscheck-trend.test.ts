import { describe, it, expect } from 'vitest'
import { halfMonthEnd } from '../crosscheck-trend'

describe('halfMonthEnd', () => {
  it('H1 ends on the 15th', () => {
    expect(halfMonthEnd('2026-06-H1')).toBe('2026-06-15')
  })
  it('H2 ends on the last day of the month', () => {
    expect(halfMonthEnd('2026-04-H2')).toBe('2026-04-30')
    expect(halfMonthEnd('2026-12-H2')).toBe('2026-12-31')
  })
  it('handles February incl. leap years', () => {
    expect(halfMonthEnd('2026-02-H2')).toBe('2026-02-28')
    expect(halfMonthEnd('2028-02-H2')).toBe('2028-02-29')
  })
})
