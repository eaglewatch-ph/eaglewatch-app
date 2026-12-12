import { describe, it, expect } from 'vitest'
import { formatTenure } from './tenure'

describe('formatTenure', () => {
  it('renders years + months against an as-of date', () => {
    expect(formatTenure('2023-03-15', '2026-08-18')).toBe('3 y 5 m')
  })
  it('renders months only under a year, and "under a month" under one', () => {
    expect(formatTenure('2026-02-18', '2026-08-18')).toBe('6 m')
    expect(formatTenure('2026-08-05', '2026-08-18')).toBe('under a month')
  })
  it('returns null for null/invalid/future dates', () => {
    expect(formatTenure(null, '2026-08-18')).toBeNull()
    expect(formatTenure('junk', '2026-08-18')).toBeNull()
    expect(formatTenure('2027-01-01', '2026-08-18')).toBeNull()
  })
})
