import { describe, it, expect } from 'vitest'
import { isStaleOutNoMovement } from '../stale-out-no-movement'

describe('isStaleOutNoMovement', () => {
  // today = '2026-06-14', threshold = 7 days → cutoff = '2026-06-07'
  // Stale when outSince < '2026-06-07' (strictly MORE than 7 days ago)

  it('true when out strictly more than threshold days ago', () => {
    // '2026-06-06' < '2026-06-07' → stale
    expect(isStaleOutNoMovement('2026-06-06', '2026-06-14', 7)).toBe(true)
  })

  it('true when out significantly longer than threshold', () => {
    expect(isStaleOutNoMovement('2026-05-01', '2026-06-14', 7)).toBe(true)
  })

  it('false when out exactly at threshold boundary', () => {
    // '2026-06-07' is NOT < '2026-06-07' → not stale (exactly threshold)
    expect(isStaleOutNoMovement('2026-06-07', '2026-06-14', 7)).toBe(false)
  })

  it('false when out fewer days than threshold', () => {
    // '2026-06-10' < '2026-06-07' is false → not stale
    expect(isStaleOutNoMovement('2026-06-10', '2026-06-14', 7)).toBe(false)
  })

  it('false when out today (same day as today)', () => {
    expect(isStaleOutNoMovement('2026-06-14', '2026-06-14', 7)).toBe(false)
  })

  it('false when outSince is null (no audit row → cannot determine age)', () => {
    expect(isStaleOutNoMovement(null, '2026-06-14', 7)).toBe(false)
  })
})
