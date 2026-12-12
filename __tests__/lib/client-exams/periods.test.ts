import { describe, it, expect } from 'vitest'
import {
  FALLBACK_PERIOD_KEYS,
  currentQuarterKey,
  isValidPeriodKey,
  manageableQuarterKeys,
  nextQuarterKey,
  openPeriodKeys,
  previousQuarterKey,
  quarterKeyForDate,
  quarterLabel,
  quarterRange,
  quarterShortLabel,
  resolvePeriod,
  resolvePeriodKey,
} from '@/lib/client-exams/periods'

describe('quarterKeyForDate', () => {
  it('maps each month to its calendar quarter', () => {
    expect(quarterKeyForDate('2026-01-01')).toBe('2026-Q1')
    expect(quarterKeyForDate('2026-03-31')).toBe('2026-Q1')
    expect(quarterKeyForDate('2026-04-01')).toBe('2026-Q2')
    expect(quarterKeyForDate('2026-08-24')).toBe('2026-Q3')
    expect(quarterKeyForDate('2026-12-31')).toBe('2026-Q4')
  })
})

describe('currentQuarterKey', () => {
  it('uses the PHT calendar date, not UTC', () => {
    // 2026-03-31 20:30 UTC is already 2026-04-01 in Manila → Q2, not Q1.
    const utcInstant = Date.parse('2026-03-31T20:30:00Z')
    expect(currentQuarterKey(utcInstant)).toBe('2026-Q2')
  })
})

describe('quarterRange', () => {
  it('covers whole calendar quarters including 31-day ends', () => {
    expect(quarterRange('2026-Q1')).toMatchObject({ start: '2026-01-01', end: '2026-03-31' })
    expect(quarterRange('2026-Q2')).toMatchObject({ start: '2026-04-01', end: '2026-06-30' })
    expect(quarterRange('2026-Q3')).toMatchObject({ start: '2026-07-01', end: '2026-09-30' })
    expect(quarterRange('2026-Q4')).toMatchObject({ start: '2026-10-01', end: '2026-12-31' })
  })

  it('anchors the instant bounds to +08:00 so a PHT-evening attempt stays inside', () => {
    const { startIso, endIso } = quarterRange('2026-Q3')
    expect(startIso).toBe('2026-07-01T00:00:00.000+08:00')
    expect(endIso).toBe('2026-09-30T23:59:59.999+08:00')
    // 2026-09-30 22:00 PHT = 14:00Z — the naive UTC end (`…T23:59:59Z`) would
    // also catch 2026-10-01 07:00 PHT, which belongs to Q4.
    const lateSeptPht = '2026-09-30T14:00:00.000Z'
    const earlyOctPht = '2026-09-30T16:30:00.000Z' // = Oct 1, 00:30 PHT
    expect(lateSeptPht <= new Date(endIso).toISOString()).toBe(true)
    expect(earlyOctPht <= new Date(endIso).toISOString()).toBe(false)
  })

  it('throws on a malformed key rather than guessing', () => {
    expect(() => quarterRange('2026-Q5')).toThrow()
    expect(() => quarterRange('bogus')).toThrow()
  })
})

describe('labels', () => {
  it('matches the ordinal wording on GADC’s own sheet', () => {
    expect(quarterLabel('2026-Q1')).toBe('1st QTR 2026')
    expect(quarterLabel('2025-Q4')).toBe('4th QTR 2025')
    expect(quarterShortLabel('2025-Q4')).toBe("Q4 '25")
  })
})

describe('quarter arithmetic', () => {
  it('wraps across the year boundary', () => {
    expect(previousQuarterKey('2026-Q1')).toBe('2025-Q4')
    expect(nextQuarterKey('2026-Q4')).toBe('2027-Q1')
  })

})

describe('openPeriodKeys', () => {
  it('sorts oldest first and drops malformed keys', () => {
    expect(openPeriodKeys(['2026-Q2', '2025-Q4', 'bogus'])).toEqual(['2025-Q4', '2026-Q2'])
  })

  it('falls back rather than leaving the page with no quarter at all', () => {
    // An empty table, a failed read, or a client nobody has opened a quarter for.
    expect(openPeriodKeys([])).toEqual([...FALLBACK_PERIOD_KEYS])
    expect(openPeriodKeys(null)).toEqual([...FALLBACK_PERIOD_KEYS])
    expect(openPeriodKeys(['nope'])).toEqual([...FALLBACK_PERIOD_KEYS])
  })
})

describe('resolvePeriod', () => {
  const open = ['2026-Q1', '2026-Q2']

  it('honours an open quarter', () => {
    expect(resolvePeriod('2026-Q1', open)).toEqual({ periodKey: '2026-Q1', closedRequest: null })
    expect(resolvePeriodKey('2026-Q1', open)).toBe('2026-Q1')
  })

  it('opens the newest quarter when none was asked for', () => {
    expect(resolvePeriod(undefined, open)).toEqual({ periodKey: '2026-Q2', closedRequest: null })
  })

  it('reports a well-formed but closed quarter so the page can explain the swap', () => {
    expect(resolvePeriod('2025-Q4', open)).toEqual({
      periodKey: '2026-Q2',
      closedRequest: '2025-Q4',
    })
  })

  it('treats junk as "no quarter asked for" — nothing to explain', () => {
    expect(resolvePeriod('2026-Q9', open)).toEqual({ periodKey: '2026-Q2', closedRequest: null })
    expect(resolvePeriod('; drop table', open)).toEqual({
      periodKey: '2026-Q2',
      closedRequest: null,
    })
  })
})

describe('manageableQuarterKeys', () => {
  const now = Date.parse('2026-08-24T04:00:00Z') // 2026-Q3 in PHT

  it('offers a year back through one quarter ahead', () => {
    expect(manageableQuarterKeys([], now)).toEqual([
      '2025-Q3', '2025-Q4', '2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4',
    ])
  })

  it('folds in an open quarter outside the window, so it can always be closed again', () => {
    expect(manageableQuarterKeys(['2024-Q1'], now)).toContain('2024-Q1')
  })
})

describe('isValidPeriodKey', () => {
  it('accepts only the DB CHECK’s shape', () => {
    expect(isValidPeriodKey('2026-Q3')).toBe(true)
    expect(isValidPeriodKey('2026-Q0')).toBe(false)
    expect(isValidPeriodKey('26-Q3')).toBe(false)
    expect(isValidPeriodKey('2026-q3')).toBe(false)
  })
})
