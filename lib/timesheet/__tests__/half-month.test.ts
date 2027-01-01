import { describe, expect, it } from 'vitest'
import { halfDates, halfLabel, prevHalf } from '../half-month'

describe('half months', () => {
  it('does not lose 29 February from the second half of a leap year', () => {
    const dates = halfDates('2028-02-16')
    expect(dates).toHaveLength(14)
    expect(dates.at(-1)).toBe('2028-02-29')
  })

  it('does not name the second half after the wrong last day', () => {
    expect(halfLabel('2026-12-16')).toBe('Dec 16 to 31')
  })

  it('does not stay in the new year when stepping back from 1 January', () => {
    expect(prevHalf('2027-01-01')).toBe('2026-12-16')
  })
})
