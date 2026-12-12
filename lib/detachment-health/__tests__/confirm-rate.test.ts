// lib/detachment-health/__tests__/confirm-rate.test.ts
import { describe, it, expect } from 'vitest'
import { computeConfirmRate } from '../confirm-rate'

describe('computeConfirmRate', () => {
  it('returns 100 when every entry is confirmed', () => {
    expect(computeConfirmRate(10, 10)).toBe(100)
  })

  it('returns 0 when nothing is confirmed', () => {
    expect(computeConfirmRate(0, 10)).toBe(0)
  })

  it('returns null when no entries exist (avoid divide-by-zero)', () => {
    expect(computeConfirmRate(0, 0)).toBeNull()
  })

  it('rounds to integer pct', () => {
    expect(computeConfirmRate(7, 9)).toBe(78)
  })
})
