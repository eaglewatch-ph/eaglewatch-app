import { describe, it, expect } from 'vitest'
import { sevenDayDetail, streakDaysLabel, streakStartCaveat } from '../streak-label'

describe('streakDaysLabel', () => {
  it('states an exact count when the start is proven', () => {
    expect(streakDaysLabel(9, 'rested')).toBe('9 consecutive days')
  })
  // The run may genuinely be longer — the preceding day was never filed, so
  // the number we can see is a floor, not the truth.
  it('reads as "at least" when the preceding day was never filed', () => {
    expect(streakDaysLabel(30, 'filing_gap')).toBe('30+ consecutive days')
  })
  it('states an exact count when nothing is knowable', () => {
    expect(streakDaysLabel(18, 'unknown')).toBe('18 consecutive days')
  })
})

describe('streakStartCaveat', () => {
  it('has nothing to add when the start is proven', () => {
    expect(streakStartCaveat('rested')).toBeNull()
  })
  it('names the two kinds of uncertainty differently', () => {
    expect(streakStartCaveat('filing_gap')).toBe('prior day unfiled')
    expect(streakStartCaveat('unknown')).toBe('start unverified')
  })
  it('says nothing when the verdict is absent', () => {
    expect(streakStartCaveat(undefined)).toBeNull()
    expect(streakStartCaveat(null)).toBeNull()
  })
})

describe('sevenDayDetail', () => {
  it('leaves a proven streak unqualified', () => {
    expect(sevenDayDetail(9, 'rested')).toBe('9 consecutive days')
  })
  it('marks a missed filing as a floor', () => {
    expect(sevenDayDetail(30, 'filing_gap')).toBe('30+ consecutive days · prior day unfiled')
  })
  it('marks an unknowable start', () => {
    expect(sevenDayDetail(18, 'unknown')).toBe('18 consecutive days · start unverified')
  })
  // The RPC gained streak_start_evidence in migration 20260818140000. A deploy
  // that runs ahead of it must fall back to the plain label, not brand every row.
  it('falls back to the plain label when the field is absent', () => {
    expect(sevenDayDetail(9, undefined)).toBe('9 consecutive days')
    expect(sevenDayDetail(9, null)).toBe('9 consecutive days')
  })
})
