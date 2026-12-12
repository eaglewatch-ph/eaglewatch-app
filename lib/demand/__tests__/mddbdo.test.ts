import { describe, it, expect } from 'vitest'
import {
  computeMddbdo,
  mddbdoState,
  relieverRatioRegular,
} from '../mddbdo'

describe('relieverRatioRegular', () => {
  it('parses the regular part of a ratio', () => {
    expect(relieverRatioRegular('4:1')).toBe(4)
    expect(relieverRatioRegular(' 6 : 1 ')).toBe(6)
  })
  it('falls back to 1 for missing / malformed', () => {
    expect(relieverRatioRegular(null)).toBe(1)
    expect(relieverRatioRegular('')).toBe(1)
    expect(relieverRatioRegular('abc')).toBe(1)
    expect(relieverRatioRegular('0:1')).toBe(1)
  })
})

describe('computeMddbdo', () => {
  it('R / (A + W/K)', () => {
    // A=2, W=4, K=4 → denom = 2 + 1 = 3; R=12 → 4
    expect(computeMddbdo({ R: 12, A: 2, W: 4, K: 4 })).toBe(4)
  })
  it('returns null when the denominator is zero (understaffed / no ratio)', () => {
    expect(computeMddbdo({ R: 10, A: 0, W: 0, K: 4 })).toBeNull()
    expect(computeMddbdo({ R: 10, A: 5, W: 0, K: 0 })).toBeNull()
  })
})

describe('mddbdoState', () => {
  it('tiers around K', () => {
    expect(mddbdoState(null, 4)).toBe('undefined')
    expect(mddbdoState(3.5, 4)).toBe('compliant') // ≤ K
    expect(mddbdoState(4, 4)).toBe('compliant')
    expect(mddbdoState(4.4, 4)).toBe('warning') // ≤ K+0.5
    expect(mddbdoState(4.5, 4)).toBe('warning')
    expect(mddbdoState(4.6, 4)).toBe('noncompliant') // > K+0.5
  })
})
