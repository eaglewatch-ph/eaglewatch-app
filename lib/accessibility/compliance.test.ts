import { describe, it, expect } from 'vitest'
import { complianceRate, cyclePoint } from './compliance'

describe('complianceRate', () => {
  it('is up-to-date / active headcount', () => {
    expect(complianceRate({ activeCount: 100, overdueCount: 20 })).toBe(80)
  })
  it('is 100 when nobody is overdue', () => {
    expect(complianceRate({ activeCount: 50, overdueCount: 0 })).toBe(100)
  })
  it('is 0 (not NaN) with no active users', () => {
    expect(complianceRate({ activeCount: 0, overdueCount: 0 })).toBe(0)
  })
})

describe('cyclePoint', () => {
  it('clamps rate at 100 when resubmissions exceed headcount', () => {
    // 3 submissions in the cycle but only 2 active guards → 150% raw.
    const pt = cyclePoint(Date.parse('2026-07-14T00:00:00.000Z'), 3, 2)
    expect(pt.submitted).toBe(3)
    expect(pt.rate).toBe(100)
  })
})
