import { describe, it, expect } from 'vitest'
import { dayBeforeRun, evidenceBelowAdmin, sevenDayDetail, streakDaysLabel, streakStartCaveat } from '../streak-label'

describe('streakDaysLabel', () => {
  // Owner decision 2026-12-29: a blank day with no duty anywhere is a day off, so the count is exact ("+" is gone).
  it('states an exact count', () => {
    expect(streakDaysLabel(10)).toBe('10 consecutive days')
  })
})

describe('dayBeforeRun', () => {
  // A wrong date here names the wrong day as the day off, and the reader "fixes" a day the guard worked.
  it('is the day before the first day of a run ending on the given date, across a month end', () => {
    expect(dayBeforeRun('2026-12-19', 10)).toBe('2026-12-09')
    expect(dayBeforeRun('2026-03-03', 3)).toBe('2026-02-28')
  })
})

describe('streakStartCaveat', () => {
  it('has nothing to add when a rest day was filed', () => {
    expect(streakStartCaveat('rested', '2026-12-09')).toBeNull()
  })
  it('names the unfiled day off', () => {
    expect(streakStartCaveat('unfiled_off', '2026-12-09')).toBe('no duty Dec 9 (day off, not filed)')
  })
  // The app goes live before the migration, and the old database answers `filing_gap` for filed absences and long breaks too.
  it('never calls the value from before the migration a day off', () => {
    expect(streakStartCaveat('filing_gap', '2026-12-09')).toBe('no duty Dec 9')
  })
  // Owner decision: a day filed absent is never called a day off.
  it('calls a filed absence an absence', () => {
    expect(streakStartCaveat('absent', '2026-12-09')).toBe('no duty Dec 9')
  })
  // Failure caught: the one value a reader below the admin tier gets falling through to no wording at all.
  it('says only that there was no duty for the value a reader below the admin tier gets', () => {
    expect(streakStartCaveat('no_duty', '2026-12-09')).toBe('no duty Dec 9')
  })
  it('does not call a long break one day off', () => {
    expect(streakStartCaveat('after_break', '2026-12-09')).toBe('first duty in over a week')
  })
  it('keeps the warning when the start cannot be known', () => {
    expect(streakStartCaveat('unknown', '2026-12-09')).toBe('start unverified')
  })
  it('says nothing when the verdict is absent', () => {
    expect(streakStartCaveat(undefined, '2026-12-09')).toBeNull()
    expect(streakStartCaveat(null, '2026-12-09')).toBeNull()
  })
})

describe('evidenceBelowAdmin', () => {
  // Failure caught: text built from a service-key read telling a supervisor a blank day from a filed absence.
  it('gives a blank day, a long break and a filed absence one value and leaves the others', () => {
    expect((['absent', 'after_break', 'unfiled_off', 'filing_gap'] as const).map(evidenceBelowAdmin)).toEqual(['no_duty', 'no_duty', 'no_duty', 'no_duty'])
    expect((['rested', 'unknown', null] as const).map(evidenceBelowAdmin)).toEqual(['rested', 'unknown', null])
  })
})

describe('sevenDayDetail', () => {
  it('leaves a run after a filed rest day unqualified', () => {
    expect(sevenDayDetail(9, 'rested', '2026-12-18')).toBe('9 consecutive days')
  })
  // The last duty day of the run is what the callers hold; the caveat must date the day before the run.
  it('dates the unfiled day off from the last day of the run', () => {
    expect(sevenDayDetail(10, 'unfiled_off', '2026-12-19')).toBe('10 consecutive days · no duty Dec 9 (day off, not filed)')
  })
  // The RPC gained streak_start_evidence in migration 20260818140000. A deploy
  // that runs ahead of it must fall back to the plain label, not brand every row.
  it('falls back to the plain label when the field is absent', () => {
    expect(sevenDayDetail(9, undefined, '2026-12-18')).toBe('9 consecutive days')
    expect(sevenDayDetail(9, null, '2026-12-18')).toBe('9 consecutive days')
  })
})
