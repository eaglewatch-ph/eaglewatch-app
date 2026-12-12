import { describe, it, expect } from 'vitest'
import { calibrationFlags } from '../CalibrationCard'
import type { CalibrationRow } from '@/lib/ci-stats/types'

const row = (over: Partial<CalibrationRow>): CalibrationRow => ({ sa_id: null, name: 'SA', n: 6, crit_med: 5, agency_med: 5, guard_med: 5, ...over })

describe('calibrationFlags', () => {
  it('flags an SA whose agency-response median sits at the minimum', () => {
    const flags = calibrationFlags([row({ name: 'A', agency_med: 1 }), row({ name: 'B', agency_med: 2 })])
    // Wording fixed: the predicate is <= 1.5, so "at the minimum" overstated a 1.5
    // median — the message now says "at or near the minimum" to match the predicate.
    expect(flags.some((f) => f.includes('A rates agency response at or near the minimum'))).toBe(true)
  })

  it('does not flag an SA whose agency-response median is above the floor', () => {
    const flags = calibrationFlags([row({ agency_med: 4 }), row({ agency_med: 6 })])
    expect(flags.some((f) => f.includes('rates agency response at or near the minimum'))).toBe(false)
  })

  it('flags a 5+ point spread on one scale across SAs', () => {
    const flags = calibrationFlags([row({ crit_med: 2 }), row({ crit_med: 8 })])
    expect(flags.some((f) => f.includes('spread on criticality'))).toBe(true)
  })

  it('does not flag a spread under 5 points', () => {
    const flags = calibrationFlags([row({ crit_med: 4 }), row({ crit_med: 7 })])
    expect(flags.some((f) => f.includes('spread on'))).toBe(false)
  })
})
