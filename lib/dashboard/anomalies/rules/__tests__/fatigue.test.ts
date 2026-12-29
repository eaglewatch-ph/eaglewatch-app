import { describe, it, expect } from 'vitest'
import { isFatigued } from '../fatigue'

describe('isFatigued', () => {
  it('true when streak >= 14, still current, and the rest day before it is observed', () => {
    expect(isFatigued(14, '2026-05-30', '2026-05-30', '2026-05-29', 'rested')).toBe(true)
  })
  it('false when streak below threshold', () => {
    expect(isFatigued(13, '2026-05-30', '2026-05-30', '2026-05-29', 'rested')).toBe(false)
  })
  it('false when streak is stale (last worked before cutoff)', () => {
    expect(isFatigued(20, '2026-05-20', '2026-05-30', '2026-05-29', 'rested')).toBe(false)
  })

  // The SLT1 case: the site's first attendance record is the day the streak
  // "starts", so there was no system there to record a rest day. Nothing can
  // be claimed — stay silent however long the run looks.
  it('false when the day before predates the site going live', () => {
    expect(isFatigued(18, '2026-05-30', '2026-05-30', '2026-05-29', 'unknown')).toBe(false)
    expect(isFatigued(30, '2026-05-30', '2026-05-30', '2026-05-29', 'unknown')).toBe(false)
  })

  // The [name removed] case: the site had been filing for two weeks and one day is
  // simply blank. That is a missed filing, not a rest day — and the true run
  // may be even longer, so it belongs on the alarm.
  it('true when the site was already filing and the day is merely unfiled', () => {
    expect(isFatigued(30, '2026-05-30', '2026-05-30', '2026-05-29', 'unfiled_off')).toBe(true)
    // What the database still answers until 20270314110000 is applied.
    expect(isFatigued(30, '2026-05-30', '2026-05-30', '2026-05-29', 'filing_gap')).toBe(true)
  })
  it('still respects the threshold and staleness for a filing gap', () => {
    expect(isFatigued(13, '2026-05-30', '2026-05-30', '2026-05-29', 'filing_gap')).toBe(false)
    expect(isFatigued(30, '2026-05-20', '2026-05-30', '2026-05-29', 'filing_gap')).toBe(false)
  })

  // The two values 20270314110000 split off `filing_gap`: left off the list, those guards silently drop off the card.
  it('true after a filed absence or a long break: the run still has an observed start', () => {
    expect(isFatigued(14, '2026-05-30', '2026-05-30', '2026-05-29', 'absent')).toBe(true)
    expect(isFatigued(14, '2026-05-30', '2026-05-30', '2026-05-29', 'after_break')).toBe(true)
  })

  // Deploy that lands ahead of the migration: no verdict at all. Better to say
  // nothing than to flag every guard in the company.
  it('false when the verdict is missing', () => {
    expect(isFatigued(30, '2026-05-30', '2026-05-30', '2026-05-29', undefined)).toBe(false)
    expect(isFatigued(30, '2026-05-30', '2026-05-30', '2026-05-29', null)).toBe(false)
  })
})
