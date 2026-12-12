// lib/detachment-health/__tests__/present-count.test.ts
import { describe, it, expect } from 'vitest'
import { computePresentOverAuthorized } from '../present-count'

describe('computePresentOverAuthorized', () => {
  it('returns 100 when present matches authorized exactly', () => {
    expect(computePresentOverAuthorized(8, 8)).toBe(100)
  })

  it('returns 0 when nothing is present', () => {
    expect(computePresentOverAuthorized(0, 8)).toBe(0)
  })

  it('returns null when authorized is 0 (avoid divide-by-zero)', () => {
    expect(computePresentOverAuthorized(0, 0)).toBeNull()
  })

  it('rounds to integer pct', () => {
    expect(computePresentOverAuthorized(7, 8)).toBe(88)
  })

  it('caps over-staffing at >100 honestly (no clamping)', () => {
    expect(computePresentOverAuthorized(10, 8)).toBe(125)
  })
})
