// lib/experience/format.test.ts
import { describe, it, expect } from 'vitest'
import { fmtYears, fmtDate, humanizeDaysAway } from './format'

describe('fmtYears', () => {
  it('renders one decimal place', () => {
    expect(fmtYears(3)).toBe('3.0')
    expect(fmtYears(3.14159)).toBe('3.1')
  })
})

describe('fmtDate', () => {
  it('renders an ISO date-only string', () => {
    expect(fmtDate('2024-01-05')).toBe('Jan 5, 2024')
  })
  it('dashes out a null date', () => {
    expect(fmtDate(null)).toBe('—')
  })
})

describe('humanizeDaysAway', () => {
  it('today for zero or negative days', () => {
    expect(humanizeDaysAway(0)).toBe('today')
    expect(humanizeDaysAway(-3)).toBe('today')
  })
  it('singular "1 day"', () => {
    expect(humanizeDaysAway(1)).toBe('in 1 day')
  })
  it('exact day counts under ~2 months', () => {
    expect(humanizeDaysAway(10)).toBe('in 10 days')
    expect(humanizeDaysAway(59)).toBe('in 59 days')
  })
  it('rounds to months once past ~2 months', () => {
    expect(humanizeDaysAway(60)).toBe('in about 2 months')
    expect(humanizeDaysAway(240)).toBe('in about 8 months')
  })
  it('rounds to years once past ~2 years', () => {
    expect(humanizeDaysAway(800)).toBe('in about 2 years')
    expect(humanizeDaysAway(1826)).toBe('in about 5 years')
  })
  it('singular "1 year"', () => {
    expect(humanizeDaysAway(370)).toBe('in about 1 year')
  })
})
