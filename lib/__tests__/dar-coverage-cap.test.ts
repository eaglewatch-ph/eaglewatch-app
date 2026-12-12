import { describe, it, expect } from 'vitest'
import { coverageWindowCapError } from '../dar-coverage-cap'

describe('DAR coverage grant length cap', () => {
  // Catches: the grant form / action letting a 61+ day window through to the database (a raw constraint error shown to the admin, or, if the
  // database check were ever dropped, a standing window over a site's UIRs and guard documents).
  it('refuses a grant longer than 60 days, counting both ends, with a message that names the length', () => {
    expect(coverageWindowCapError('2026-11-01', '2026-12-30')).toBeNull() // 30 + 30 = 60 days
    expect(coverageWindowCapError('2026-11-01', '2026-11-01')).toBeNull()
    expect(coverageWindowCapError('2026-11-01', '2026-12-31')).toMatch(/at most 60 days \(this one is 61\)/)
  })

  // Catches (#3007): Postgres accepts 'infinity' / a 5-digit year in a date column and the RLS BETWEEN honours it, but isCoverageActiveOn
  // fails closed on anything but YYYY-MM-DD, so the supervisor could read document history yet never open the archived scan; the day count
  // is NaN there, so the 60-day cap silently passed.
  it.each([
    ['2026-11-01', 'infinity'],
    ['-infinity', '2026-11-01'],
    ['2026-11-01', '20261-01-01'],
    ['2026-02-30', '2026-03-05'],
    ['2026-11-01', '2026-02-30'],
    ['2026-11-01', ''],
    ['2026-11-01', ' 2026-11-05'],
    ['2026-13-01', '2026-11-05'], // month 13: an Invalid Date, toISOString() would throw instead of returning the message
    ['2026-11-01', '2026-01-00'],
    ['0000-01-01', '2026-11-05'], // Postgres has no year 0
  ])('refuses a grant whose dates are not real YYYY-MM-DD days (%s .. %s)', (from, until) => {
    expect(coverageWindowCapError(from, until)).toMatch(/calendar days \(YYYY-MM-DD\)/)
  })

  // Catches: an inverted window (until before from) passing the app check and surfacing as a raw database error.
  it('refuses a window that ends before it starts', () => {
    expect(coverageWindowCapError('2026-11-05', '2026-11-04')).toMatch(/on or after/)
  })
})
