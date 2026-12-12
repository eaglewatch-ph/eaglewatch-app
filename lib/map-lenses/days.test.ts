// lib/map-lenses/days.test.ts
import { describe, it, expect } from 'vitest'
import { daysInStatus } from './days'

describe('daysInStatus', () => {
  it('counts whole days between an effective date and today (PHT date strings)', () => {
    expect(daysInStatus('2026-06-01', '2026-06-14')).toBe(13)
    expect(daysInStatus('2026-06-14', '2026-06-14')).toBe(0)
  })
  it('returns null for a missing effective date', () => {
    expect(daysInStatus(null, '2026-06-14')).toBeNull()
  })
  it('never returns negative (future-dated movement clamps to 0)', () => {
    expect(daysInStatus('2026-06-20', '2026-06-14')).toBe(0)
  })
})
