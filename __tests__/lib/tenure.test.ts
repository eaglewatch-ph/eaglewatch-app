import { describe, it, expect } from 'vitest'
import { tenureMonths, formatTenure } from '@/lib/tenure'

describe('tenureMonths', () => {
  it('returns null for missing start date', () => {
    expect(tenureMonths(null, '2026-06-17')).toBeNull()
    expect(tenureMonths('', '2026-06-17')).toBeNull()
    expect(tenureMonths(undefined, '2026-06-17')).toBeNull()
  })

  it('returns null for an unparseable date', () => {
    expect(tenureMonths('not-a-date', '2026-06-17')).toBeNull()
  })

  it('returns null when start is in the future', () => {
    expect(tenureMonths('2027-01-01', '2026-06-17')).toBeNull()
  })

  it('counts whole months, not crossing a partial month', () => {
    // Same day-of-month exactly N months later → N months.
    expect(tenureMonths('2023-04-17', '2026-06-17')).toBe(38) // 3y2m
    // One day short of the anniversary → previous month.
    expect(tenureMonths('2023-04-18', '2026-06-17')).toBe(37)
  })

  it('is 0 for under a month', () => {
    expect(tenureMonths('2026-06-01', '2026-06-17')).toBe(0)
  })
})

describe('formatTenure', () => {
  it('formats years and months', () => {
    expect(formatTenure('2023-04-17', '2026-06-17')).toBe('3y 2m')
  })
  it('omits months when zero', () => {
    expect(formatTenure('2023-06-17', '2026-06-17')).toBe('3y')
  })
  it('months only when under a year', () => {
    expect(formatTenure('2026-01-17', '2026-06-17')).toBe('5m')
  })
  it('shows <1m for under a month', () => {
    expect(formatTenure('2026-06-10', '2026-06-17')).toBe('<1m')
  })
  it('returns null when no start date', () => {
    expect(formatTenure(null, '2026-06-17')).toBeNull()
  })
})
