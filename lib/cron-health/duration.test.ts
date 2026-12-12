import { describe, it, expect } from 'vitest'
import {
  SLOWDOWN_FACTOR, MIN_SLOWDOWN_MS,
  nextDurationBaseline, isSlowRun, medianDurationMs, formatDurationMs,
} from './duration'

describe('nextDurationBaseline', () => {
  it('seeds the baseline with the first observed duration', () => {
    expect(nextDurationBaseline(null, 4000)).toBe(4000)
  })
  it('moves 20% toward the new duration (EMA, rounded)', () => {
    expect(nextDurationBaseline(1000, 2000)).toBe(1200)
  })
  it('is stable when the duration equals the baseline', () => {
    expect(nextDurationBaseline(1500, 1500)).toBe(1500)
  })
})

describe('isSlowRun', () => {
  it('flags a run at 10x baseline above the floor', () => {
    expect(isSlowRun(300_000, 30_000)).toBe(true)
  })
  it('does not flag below the 30s floor even at 10x', () => {
    expect(isSlowRun(2_500, 200)).toBe(false) // 12.5x but only 2.5s
  })
  it('does not flag under 10x even when very long', () => {
    expect(isSlowRun(500_000, 60_000)).toBe(false) // 8.3x
  })
  it('never flags without a baseline or duration', () => {
    expect(isSlowRun(null, 30_000)).toBe(false)
    expect(isSlowRun(300_000, null)).toBe(false)
    expect(isSlowRun(300_000, 0)).toBe(false)
  })
})

describe('medianDurationMs', () => {
  it('returns null for an empty list', () => {
    expect(medianDurationMs([])).toBeNull()
  })
  it('returns the middle value for odd counts', () => {
    expect(medianDurationMs([100, 900, 300])).toBe(300)
  })
  it('averages the middle pair for even counts', () => {
    expect(medianDurationMs([100, 200, 400, 900])).toBe(300)
  })
})

describe('formatDurationMs', () => {
  it('renders sub-second in ms', () => expect(formatDurationMs(850)).toBe('850ms'))
  it('renders seconds', () => expect(formatDurationMs(12_400)).toBe('12s'))
  it('renders minutes + seconds', () => expect(formatDurationMs(200_000)).toBe('3m 20s'))
  it('renders a dash for null', () => expect(formatDurationMs(null)).toBe('—'))
})

describe('constants', () => {
  it('locks the tuning values the UI copy references', () => {
    expect(SLOWDOWN_FACTOR).toBe(10)
    expect(MIN_SLOWDOWN_MS).toBe(30_000)
  })
})
