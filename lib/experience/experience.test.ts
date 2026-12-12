// lib/experience/experience.test.ts
import { describe, it, expect } from 'vitest'
import { scopeDays, daysToYears, yearsBand, bandCounts } from './experience'
import { bandDayRange, DAYS_PER_YEAR } from './constants'
import type { GuardFact } from './types'

function fact(partial: Partial<GuardFact>): GuardFact {
  return { id: 'g', det: null, st: 'on_duty', ew: 0, out: 0, hs: '2020-01-01', os: '2020-01-01', lx: null, ...partial }
}

describe('scopeDays', () => {
  it('EW scope ignores outside days', () => {
    expect(scopeDays(fact({ ew: 100, out: 50 }), 'ew')).toBe(100)
  })
  it('all scope adds outside days', () => {
    expect(scopeDays(fact({ ew: 100, out: 50 }), 'all')).toBe(150)
  })
})

describe('daysToYears', () => {
  it('divides by 365.25', () => {
    expect(daysToYears(DAYS_PER_YEAR)).toBeCloseTo(1, 5)
  })
})

describe('yearsBand', () => {
  it('unknown when hs is null (no usable start)', () => {
    expect(yearsBand(0, null)).toBe('unknown')
  })
  it('<1y just under a year', () => {
    expect(yearsBand(Math.floor(DAYS_PER_YEAR) - 1, '2026-01-01')).toBe('<1y')
  })
  it('1-3y at exactly one year', () => {
    expect(yearsBand(Math.ceil(DAYS_PER_YEAR), '2020-01-01')).toBe('1-3y')
  })
  it('3-5y at four years', () => {
    expect(yearsBand(Math.round(4 * DAYS_PER_YEAR), '2020-01-01')).toBe('3-5y')
  })
  it('5-10y at seven years', () => {
    expect(yearsBand(Math.round(7 * DAYS_PER_YEAR), '2018-01-01')).toBe('5-10y')
  })
  it('10y+ at eleven years', () => {
    expect(yearsBand(Math.round(11 * DAYS_PER_YEAR), '2014-01-01')).toBe('10y+')
  })
})

describe('bandCounts', () => {
  it('counts guards per band in fixed order, EW scope', () => {
    const facts: GuardFact[] = [
      fact({ ew: 10, hs: '2026-01-01' }),                       // <1y
      fact({ ew: Math.round(2 * DAYS_PER_YEAR), hs: '2024-01-01' }), // 1-3y
      fact({ ew: 0, hs: null }),                                // unknown
    ]
    const counts = bandCounts(facts, 'ew')
    expect(counts.map(c => c.band)).toEqual(['<1y', '1-3y', '3-5y', '5-10y', '10y+', 'unknown'])
    expect(counts.find(c => c.band === '<1y')?.count).toBe(1)
    expect(counts.find(c => c.band === '1-3y')?.count).toBe(1)
    expect(counts.find(c => c.band === 'unknown')?.count).toBe(1)
  })
})

describe('bandDayRange', () => {
  it('maps bands to half-open day ranges', () => {
    expect(bandDayRange('<1y')).toEqual({ minDays: 0, maxDays: DAYS_PER_YEAR })
    expect(bandDayRange('10y+')).toEqual({ minDays: 10 * DAYS_PER_YEAR, maxDays: null })
    expect(bandDayRange('unknown')).toBeNull()
  })
})
