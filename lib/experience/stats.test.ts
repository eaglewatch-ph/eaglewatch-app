// lib/experience/stats.test.ts
import { describe, it, expect } from 'vitest'
import { average, median, stockKpis, atRiskYears } from './stats'
import { DAYS_PER_YEAR } from './constants'
import type { GuardFact } from './types'

function fact(p: Partial<GuardFact>): GuardFact {
  return { id: 'g', det: null, st: 'on_duty', ew: 0, out: 0, hs: '2020-01-01', os: '2020-01-01', lx: null, ...p }
}

describe('average', () => {
  it('averages numbers', () => expect(average([1, 2, 3])).toBe(2))
  it('is 0 for empty', () => expect(average([])).toBe(0))
})

describe('median', () => {
  it('odd length', () => expect(median([3, 1, 2])).toBe(2))
  it('even length averages the middle two', () => expect(median([1, 2, 3, 4])).toBe(2.5))
  it('is 0 for empty', () => expect(median([])).toBe(0))
})

describe('stockKpis', () => {
  it('excludes unknown from avg/median but reports its count; totals over counted', () => {
    const facts: GuardFact[] = [
      fact({ ew: Math.round(2 * DAYS_PER_YEAR), hs: '2024-01-01' }),  // 2y
      fact({ ew: Math.round(4 * DAYS_PER_YEAR), hs: '2022-01-01' }),  // 4y
      fact({ ew: 0, hs: null }),                                      // unknown
    ]
    const k = stockKpis(facts, 'ew')
    expect(k.counted).toBe(2)
    expect(k.unknown).toBe(1)
    expect(k.totalYears).toBeCloseTo(6, 1)
    expect(k.avgYears).toBeCloseTo(3, 1)
    expect(k.medianYears).toBeCloseTo(3, 1)
  })
})

describe('atRiskYears', () => {
  it('sums years for guards in at-risk statuses only', () => {
    const facts: GuardFact[] = [
      fact({ ew: Math.round(3 * DAYS_PER_YEAR), st: 'on_vacation_leave' }),
      fact({ ew: Math.round(2 * DAYS_PER_YEAR), st: 'suspended' }),
      fact({ ew: Math.round(5 * DAYS_PER_YEAR), st: 'on_duty' }),   // excluded
    ]
    expect(atRiskYears(facts, 'ew')).toBeCloseTo(5, 1)
  })
})
