import { describe, it, expect } from 'vitest'
import { estimateTravelMinutes } from './travel'

describe('estimateTravelMinutes', () => {
  it('returns null for null/undefined/NaN/negative', () => {
    expect(estimateTravelMinutes(null)).toBeNull()
    expect(estimateTravelMinutes(undefined)).toBeNull()
    expect(estimateTravelMinutes(NaN)).toBeNull()
    expect(estimateTravelMinutes(-3)).toBeNull()
  })

  it('returns 0 for a 0 km (same-location) origin', () => {
    expect(estimateTravelMinutes(0)).toBe(0)
  })

  it('floors any positive distance at 1 minute', () => {
    expect(estimateTravelMinutes(0.05)).toBe(1)
  })

  it('scales roughly with distance (monotonic, whole minutes)', () => {
    const a = estimateTravelMinutes(2.9)!
    const b = estimateTravelMinutes(10)!
    expect(a).toBeGreaterThan(0)
    expect(Number.isInteger(a)).toBe(true)
    expect(b).toBeGreaterThan(a)
    // 2.9 km at ~18 km/h with a 1.3 road factor ≈ 13 min.
    expect(a).toBeGreaterThanOrEqual(10)
    expect(a).toBeLessThanOrEqual(16)
  })
})
