import { describe, expect, it } from 'vitest'
import { dayMonthPht } from './day-month-pht'

describe('dayMonthPht', () => {
  it('is the PHT calendar day, day first (17:00 UTC on 1 Oct is already 2 Oct in Manila)', () => {
    expect(dayMonthPht('2026-10-01T17:00:00.000Z')).toBe('2 Oct')
    expect(dayMonthPht('2026-10-01T15:59:59.000Z')).toBe('1 Oct')
  })
  it('crosses a month and a year end in PHT', () => {
    expect(dayMonthPht('2026-12-31T16:00:00.000Z')).toBe('1 Jan')
  })
  it('is null for an unreadable or missing instant', () => {
    expect(dayMonthPht(null)).toBeNull()
    expect(dayMonthPht(undefined)).toBeNull()
    expect(dayMonthPht('')).toBeNull()
    expect(dayMonthPht('not a date')).toBeNull()
  })
})
