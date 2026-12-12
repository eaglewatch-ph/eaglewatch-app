import { describe, it, expect } from 'vitest'
import { projectMddbdo, projectedLackingRegulars, projectedLackingRelievers } from '@/lib/guard-requests/decision-support'

describe('projectMddbdo', () => {
  it('lowers cushion by 1 when one guard goes on VL', () => {
    // Current: R=8 active regulars + 2 on duty cushion + W=0 + K=4 → MDDBDO=4
    // Projected: cushion drops to 1 → MDDBDO = 8 / (1 + 0) = 8
    const r = projectMddbdo({ R: 8, A: 2, W: 0, K: 4, guardsLeaving: 1 })
    expect(r).toBeCloseTo(8.0)
  })

  it('returns null when projected denominator is 0', () => {
    const r = projectMddbdo({ R: 8, A: 1, W: 0, K: 4, guardsLeaving: 1 })
    expect(r).toBeNull()
  })

  it('handles W via /K', () => {
    // R=8 A=2 W=4 K=4 → denom = 2 + 4/4 = 3 → 8/3 ≈ 2.67
    const r = projectMddbdo({ R: 8, A: 2, W: 4, K: 4, guardsLeaving: 0 })
    expect(r).toBeCloseTo(8 / 3, 2)
  })
})

describe('projectedLackingRegulars', () => {
  it('is 0 when cushion absorbs the departure', () => {
    expect(projectedLackingRegulars({ onDutyCount: 9, neededToday: 8, guardsLeaving: 1 })).toBe(0)
  })
  it('is positive when departures exceed cushion', () => {
    expect(projectedLackingRegulars({ onDutyCount: 8, neededToday: 8, guardsLeaving: 1 })).toBe(1)
  })
})

describe('projectedLackingRelievers', () => {
  it('returns 1 when cushion drops below expected relievers', () => {
    expect(projectedLackingRelievers({ relieversNeeded: 1, onDutyCount: 9, neededToday: 8, guardsLeaving: 1 })).toBe(1)
  })
  it('returns 0 when cushion still covers expected', () => {
    expect(projectedLackingRelievers({ relieversNeeded: 2, onDutyCount: 10, neededToday: 8, guardsLeaving: 0 })).toBe(0)
  })
})
