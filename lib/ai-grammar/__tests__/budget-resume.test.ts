// MUTATION: return the first of the SAME month (drop the +1 month) or add 30 days -> the table below goes red.
import { describe, it, expect } from 'vitest'
import { budgetResumeDate } from '../budget-resume'

describe('budgetResumeDate — the 1st of the next PHT month', () => {
  it.each([
    ['mid-month', '2026-11-15', '2026-12-01'],
    ['first day of the month', '2026-11-01', '2026-12-01'],
    ['last day of a 30-day month', '2026-11-30', '2026-12-01'],
    ['last day of a 31-day month', '2026-10-31', '2026-11-01'],
    ['December rolls into January of the NEXT year', '2026-12-15', '2027-01-01'],
    ['31 December', '2026-12-31', '2027-01-01'],
    ['February in a leap year', '2028-02-29', '2028-03-01'],
    ['February in a common year', '2026-02-28', '2026-03-01'],
  ])('%s: %s -> %s', (_n, today, expected) => {
    expect(budgetResumeDate(today)).toBe(expected)
  })
})
