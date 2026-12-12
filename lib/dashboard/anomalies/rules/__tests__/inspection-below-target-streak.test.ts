import { describe, it, expect } from 'vitest'
import { belowTargetStreak, type DayCompliance } from '../inspection-below-target-streak'

const day = (d: string, filed: number, required: number, applicable = true): DayCompliance =>
  ({ day: d, filed, required, applicable })

describe('belowTargetStreak', () => {
  it('counts a clean trailing run of days below the floor', () => {
    expect(belowTargetStreak([
      day('2026-08-31', 0, 10), day('2026-09-01', 1, 10), day('2026-09-02', 2, 10),
    ], 70)).toBe(3)
  })

  it('stops at the first day at or above the floor', () => {
    expect(belowTargetStreak([
      day('2026-08-31', 0, 10), day('2026-09-01', 7, 10), day('2026-09-02', 2, 10),
    ], 70)).toBe(1)
  })

  it('treats exactly the floor as NOT below it', () => {
    expect(belowTargetStreak([day('2026-09-02', 7, 10)], 70)).toBe(0)
  })

  it('skips non-applicable days without breaking the run', () => {
    // Nobody was rostered on 09-01. That is not a compliance failure, and it
    // must not silently reset an alarm on a site that is genuinely failing.
    expect(belowTargetStreak([
      day('2026-08-31', 0, 10), day('2026-09-01', 0, 0, false), day('2026-09-02', 0, 10),
    ], 70)).toBe(2)
  })

  it('returns 0 for an empty or wholly non-applicable window', () => {
    expect(belowTargetStreak([], 70)).toBe(0)
    expect(belowTargetStreak([day('2026-09-02', 0, 0, false)], 70)).toBe(0)
  })

  it('reads the LAST days, not the first', () => {
    expect(belowTargetStreak([
      day('2026-08-30', 0, 10), day('2026-08-31', 10, 10), day('2026-09-01', 0, 10),
    ], 70)).toBe(1)
  })

  it('credits over-filing without letting it exceed 100%', () => {
    expect(belowTargetStreak([day('2026-09-02', 20, 10)], 70)).toBe(0)
  })
})
