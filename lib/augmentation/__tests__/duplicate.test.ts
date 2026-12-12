import { describe, it, expect } from 'vitest'
import { rangesOverlap } from '../duplicate'

describe('rangesOverlap', () => {
  it('true when ranges intersect', () => {
    expect(rangesOverlap('2026-07-20', '2026-07-26', '2026-07-25', '2026-07-30')).toBe(true)
  })
  it('false when disjoint', () => {
    expect(rangesOverlap('2026-07-20', '2026-07-22', '2026-07-25', '2026-07-30')).toBe(false)
  })
  it('true when touching at a boundary', () => {
    expect(rangesOverlap('2026-07-20', '2026-07-25', '2026-07-25', '2026-07-30')).toBe(true)
  })
})
