import { describe, it, expect } from 'vitest'
import { ageHoursSince, stuckAgeLabel } from '../batch-age'

describe('batch age', () => {
  it('counts whole hours and never goes negative', () => {
    const now = Date.parse('2026-09-30T12:00:00Z')
    expect(ageHoursSince('2026-09-27T12:00:00Z', now)).toBe(72)
    expect(ageHoursSince('2026-09-30T13:00:00Z', now)).toBe(0)
    expect(ageHoursSince('garbage', now)).toBe(0)
  })
  it('says days from 48 hours, hours before, with correct singulars', () => {
    expect(stuckAgeLabel(72)).toBe('stuck 3 days')
    expect(stuckAgeLabel(48)).toBe('stuck 2 days')
    expect(stuckAgeLabel(49)).toBe('stuck 2 days')
    expect(stuckAgeLabel(1)).toBe('stuck 1 hour')
  })
})
