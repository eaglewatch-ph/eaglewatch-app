// lib/experience/milestone-progress.test.ts
import { describe, it, expect } from 'vitest'
import { daysBetween, nextMilestone } from './milestone-progress'

describe('daysBetween', () => {
  it('counts whole days forward', () => {
    expect(daysBetween('2026-01-01', '2026-01-11')).toBe(10)
  })
  it('is negative when `to` precedes `from`', () => {
    expect(daysBetween('2026-01-11', '2026-01-01')).toBe(-10)
  })
  it('zero for the same date', () => {
    expect(daysBetween('2026-07-26', '2026-07-26')).toBe(0)
  })
})

describe('nextMilestone', () => {
  it('finds the 1-yr milestone for a guard hired under a year ago', () => {
    const m = nextMilestone('2026-01-15', '2026-07-26')
    expect(m).not.toBeNull()
    expect(m!.years).toBe(1)
    expect(m!.anniversaryDate).toBe('2027-01-15')
    expect(m!.daysAway).toBe(daysBetween('2026-07-26', '2027-01-15'))
  })

  it('skips 1 and finds the 5-yr milestone once 1 is already completed', () => {
    // Hired 2023-07-26 -> exactly 3 completed years on 2026-07-26.
    const m = nextMilestone('2023-07-26', '2026-07-26')
    expect(m).not.toBeNull()
    expect(m!.years).toBe(5)
    expect(m!.anniversaryDate).toBe('2028-07-26')
  })

  it('finds the 10-yr milestone once 5 is completed', () => {
    const m = nextMilestone('2020-01-01', '2026-01-02')
    expect(m).not.toBeNull()
    expect(m!.years).toBe(10)
  })

  it('keeps climbing past 10 for a long-service guard', () => {
    // 16 completed years on 2026-07-26 -> next rung is 20, not "nothing left".
    const m = nextMilestone('2010-01-01', '2026-07-26')
    expect(m).not.toBeNull()
    expect(m!.years).toBe(20)
    expect(m!.anniversaryDate).toBe('2030-01-01')
  })

  it('returns null once every milestone year is already completed', () => {
    // Past the top of the ladder (30) — a 35-year veteran has no rung left.
    const m = nextMilestone('1990-01-01', '2026-07-26')
    expect(m).toBeNull()
  })

  it('treats the exact anniversary day as having completed that year (next milestone is the one after)', () => {
    // Exactly 5 years to the day -> next is 10, not 5 again.
    const m = nextMilestone('2021-07-26', '2026-07-26')
    expect(m).not.toBeNull()
    expect(m!.years).toBe(10)
  })

  it('handles a Feb-29 start clamped into a non-leap target year', () => {
    // Hired 2016-02-29 (leap year); 10-yr milestone lands in 2026 (not a leap year).
    const m = nextMilestone('2016-02-29', '2024-01-01') // 7 completed years as of 2024-01-01
    expect(m).not.toBeNull()
    expect(m!.years).toBe(10)
    expect(m!.anniversaryDate).toBe('2026-02-28')
    expect(Number.isNaN(Date.parse(m!.anniversaryDate))).toBe(false)
  })
})
