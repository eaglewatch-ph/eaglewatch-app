// lib/dashboard/health/__tests__/helpers.test.ts
import { describe, it, expect } from 'vitest'
import {
  tenureBand,
  bucketByMonth,
  UNIFORM_OVERDUE_DAYS,
  subtractMonths,
  formatMonthLabel,
} from '../helpers'

describe('tenureBand', () => {
  it('returns <6mo for 0 days', () => {
    expect(tenureBand('2026-06-10', '2026-06-10')).toBe('<6mo')
  })
  it('returns <6mo for 5 months 29 days', () => {
    expect(tenureBand('2025-12-11', '2026-06-10')).toBe('<6mo')
  })
  it('returns 6-24mo for exactly 6 months', () => {
    expect(tenureBand('2025-12-10', '2026-06-10')).toBe('6-24mo')
  })
  it('returns 6-24mo for 23 months', () => {
    expect(tenureBand('2024-07-10', '2026-06-10')).toBe('6-24mo')
  })
  it('returns 2-5y for exactly 24 months (2 years)', () => {
    expect(tenureBand('2024-06-10', '2026-06-10')).toBe('2-5y')
  })
  it('returns 2-5y for 4 years 11 months', () => {
    expect(tenureBand('2021-07-11', '2026-06-10')).toBe('2-5y')
  })
  it('returns 5y+ for exactly 5 years', () => {
    expect(tenureBand('2021-06-10', '2026-06-10')).toBe('5y+')
  })
  it('returns 5y+ for 10 years', () => {
    expect(tenureBand('2016-06-10', '2026-06-10')).toBe('5y+')
  })
  it('returns unknown when startDate is null', () => {
    expect(tenureBand(null, '2026-06-10')).toBe('unknown')
  })
  it('returns unknown when startDate is empty string', () => {
    expect(tenureBand('', '2026-06-10')).toBe('unknown')
  })
})

describe('bucketByMonth', () => {
  it('groups rows by YYYY-MM of their end_date', () => {
    const rows = [
      { end_date: '2026-01-15', exit_reason: 'resigned' },
      { end_date: '2026-01-20', exit_reason: 'dismissed' },
      { end_date: '2026-02-05', exit_reason: 'resigned' },
    ]
    const result = bucketByMonth(rows)
    expect(result['2026-01']).toEqual([
      { end_date: '2026-01-15', exit_reason: 'resigned' },
      { end_date: '2026-01-20', exit_reason: 'dismissed' },
    ])
    expect(result['2026-02']).toEqual([
      { end_date: '2026-02-05', exit_reason: 'resigned' },
    ])
  })
  it('returns empty object for empty input', () => {
    expect(bucketByMonth([])).toEqual({})
  })
  it('skips rows with null end_date', () => {
    const rows = [{ end_date: null, exit_reason: 'resigned' }]
    expect(bucketByMonth(rows)).toEqual({})
  })
})

describe('UNIFORM_OVERDUE_DAYS', () => {
  it('is 30', () => {
    expect(UNIFORM_OVERDUE_DAYS).toBe(30)
  })
})

describe('subtractMonths', () => {
  it('normal case: 2026-06-10 minus 1 = 2026-05', () => {
    expect(subtractMonths('2026-06-10', 1)).toBe('2026-05')
  })
  it('month-end rollover: 2026-05-31 minus 1 = 2026-04 (not 2026-05)', () => {
    expect(subtractMonths('2026-05-31', 1)).toBe('2026-04')
  })
  it('February short month: 2026-03-31 minus 1 = 2026-02 (not 2026-03)', () => {
    expect(subtractMonths('2026-03-31', 1)).toBe('2026-02')
  })
  it('cross-year: 2026-01-15 minus 3 = 2025-10', () => {
    expect(subtractMonths('2026-01-15', 3)).toBe('2025-10')
  })
  it('6-month window from 2026-05-31 produces 6 distinct months', () => {
    const months = Array.from({ length: 6 }, (_, i) => subtractMonths('2026-05-31', 5 - i))
    expect(new Set(months).size).toBe(6)
    expect(months).toEqual(['2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05'])
  })
})

describe('formatMonthLabel', () => {
  it("formats 2026-01 as Jan 26", () => {
    expect(formatMonthLabel('2026-01')).toBe('Jan 26')
  })
  it("formats 2025-12 as Dec 25", () => {
    expect(formatMonthLabel('2025-12')).toBe('Dec 25')
  })
})
