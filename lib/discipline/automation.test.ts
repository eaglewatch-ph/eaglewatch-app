import { describe, it, expect } from 'vitest'
import { daysSince, shouldAutoNudge, shouldEscalate } from './automation'

describe('daysSince', () => {
  it('counts whole days between two PHT date strings (UTC-midnight anchored)', () => {
    expect(daysSince('2026-07-01', '2026-07-01')).toBe(0)
    expect(daysSince('2026-06-28', '2026-07-01')).toBe(3)
    expect(daysSince('2026-07-01', '2026-06-28')).toBe(-3)
  })
  it('returns 0 for unparseable input (never throws)', () => {
    expect(daysSince('', '2026-07-01')).toBe(0)
    expect(daysSince('2026-07-01', 'nope')).toBe(0)
  })
})

describe('shouldAutoNudge', () => {
  it('fires once at/after the threshold when no auto_nudge row exists', () => {
    expect(shouldAutoNudge({ filedDaysAgo: 3, autonudgeDays: 3, hasAutoNudgeRow: false })).toBe(true)
    expect(shouldAutoNudge({ filedDaysAgo: 5, autonudgeDays: 3, hasAutoNudgeRow: false })).toBe(true)
  })
  it('does not fire before the threshold or once already auto-nudged', () => {
    expect(shouldAutoNudge({ filedDaysAgo: 2, autonudgeDays: 3, hasAutoNudgeRow: false })).toBe(false)
    expect(shouldAutoNudge({ filedDaysAgo: 9, autonudgeDays: 3, hasAutoNudgeRow: true })).toBe(false)
  })
})

describe('shouldEscalate', () => {
  it('fires when still stalled, past the window, and not yet escalated', () => {
    expect(shouldEscalate({ autoNudgedDaysAgo: 3, escalationDays: 3, hasEscalationRow: false, stillStalled: true })).toBe(true)
  })
  it('suppresses when resolved, too soon, or already escalated', () => {
    expect(shouldEscalate({ autoNudgedDaysAgo: 3, escalationDays: 3, hasEscalationRow: false, stillStalled: false })).toBe(false)
    expect(shouldEscalate({ autoNudgedDaysAgo: 2, escalationDays: 3, hasEscalationRow: false, stillStalled: true })).toBe(false)
    expect(shouldEscalate({ autoNudgedDaysAgo: 9, escalationDays: 3, hasEscalationRow: true, stillStalled: true })).toBe(false)
  })
})
