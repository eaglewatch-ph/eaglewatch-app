import { describe, it, expect } from 'vitest'
import { isZeroCheckCompletedShift } from '../rules/inspection-zero-checks'

describe('isZeroCheckCompletedShift', () => {
  it('true when the shift is completed (past end+grace) and filed = 0 with required > 0', () => {
    expect(isZeroCheckCompletedShift({ completed: true, filed: 0, required: 24 })).toBe(true)
  })
  it('false when any check was filed', () => {
    expect(isZeroCheckCompletedShift({ completed: true, filed: 1, required: 24 })).toBe(false)
  })
  it('false when the shift is not yet completed', () => {
    expect(isZeroCheckCompletedShift({ completed: false, filed: 0, required: 24 })).toBe(false)
  })
  it('false when nothing was required (no assignments)', () => {
    expect(isZeroCheckCompletedShift({ completed: true, filed: 0, required: 0 })).toBe(false)
  })
})
