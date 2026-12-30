import { describe, it, expect } from 'vitest'
import { parseStaleHours, minStaleHours, parseFailStreak, parseRetentionDays, DEFAULT_STALE_HOURS, DEFAULT_FAIL_STREAK, MAX_STALE_HOURS, isSnoozedUntil, parseSnoozeHours, MAX_SNOOZE_HOURS, parseEscalationHours, DEFAULT_ESCALATION_HOURS } from './settings'

describe('parseStaleHours', () => {
  it('defaults on blank / non-numeric', () => {
    expect(parseStaleHours(null)).toBe(DEFAULT_STALE_HOURS)
    expect(parseStaleHours('')).toBe(DEFAULT_STALE_HOURS)
    expect(parseStaleHours('abc')).toBe(DEFAULT_STALE_HOURS)
  })
  it('accepts in-range and rounds', () => {
    expect(parseStaleHours('48')).toBe(48)
    expect(parseStaleHours('30.4')).toBe(30)
  })
  it('accepts the widened range — weekly crons round-trip 192 (review C1)', () => {
    expect(parseStaleHours('192')).toBe(192)
    expect(parseStaleHours(String(MAX_STALE_HOURS))).toBe(MAX_STALE_HOURS)
  })
  it('defaults when out of range (1–800)', () => {
    expect(parseStaleHours('0')).toBe(DEFAULT_STALE_HOURS)
    expect(parseStaleHours('999')).toBe(DEFAULT_STALE_HOURS)
  })
  it('uses the per-cron fallback when provided', () => {
    expect(parseStaleHours(null, 192)).toBe(192)
    expect(parseStaleHours('999', 192)).toBe(192)
    expect(parseStaleHours('48', 192)).toBe(48)
  })
  it('ignores a leftover <= 400h window on a job whose default is above 400h (monthly crons)', () => {
    expect(parseStaleHours('30', 774)).toBe(774)
    expect(parseStaleHours('400', 774)).toBe(774)
    expect(parseStaleHours('780', 774)).toBe(780)
  })
})

describe('minStaleHours', () => {
  it('is the lowest window the server keeps on a monthly job, so the form and server cannot disagree', () => {
    expect(minStaleHours(774)).toBe(401)
    expect(parseStaleHours(String(minStaleHours(774)), 774)).toBe(401)
    expect(parseStaleHours(String(minStaleHours(774) - 1), 774)).toBe(774)
  })
  it('is 1 on a normal job, so the form does not refuse a short window the server accepts', () => {
    expect(minStaleHours(DEFAULT_STALE_HOURS)).toBe(1)
  })
})

describe('parseFailStreak', () => {
  it('defaults on blank / non-numeric', () => {
    expect(parseFailStreak(undefined)).toBe(DEFAULT_FAIL_STREAK)
    expect(parseFailStreak('x')).toBe(DEFAULT_FAIL_STREAK)
  })
  it('accepts in-range (1–10) and rounds', () => {
    expect(parseFailStreak('3')).toBe(3)
    expect(parseFailStreak('2.6')).toBe(3)
  })
  it('defaults when out of range', () => {
    expect(parseFailStreak('0')).toBe(DEFAULT_FAIL_STREAK)
    expect(parseFailStreak('50')).toBe(DEFAULT_FAIL_STREAK)
  })
  it('uses the per-cron fallback when provided', () => {
    expect(parseFailStreak('x', 3)).toBe(3)
    expect(parseFailStreak('50', 3)).toBe(3)
    expect(parseFailStreak('2', 3)).toBe(2)
  })
})

describe('parseRetentionDays', () => {
  it('defaults when unset/invalid', () => {
    expect(parseRetentionDays(undefined)).toBe(30)
    expect(parseRetentionDays('')).toBe(30)
    expect(parseRetentionDays('abc')).toBe(30)
  })
  it('passes through an in-range value (rounded)', () => {
    expect(parseRetentionDays('45')).toBe(45)
    expect(parseRetentionDays('45.4')).toBe(45)
  })
  it('clamps below the 8-day floor', () => {
    expect(parseRetentionDays('3')).toBe(8)
    expect(parseRetentionDays('0')).toBe(8)
  })
  it('clamps above the 365 ceiling', () => {
    expect(parseRetentionDays('9999')).toBe(365)
  })
  it('treats a NaN sentinel (blank field ⇒ String(NaN)) as the default, not the floor', () => {
    // The UI sends NaN for a blank field; the action stringifies it to 'NaN'.
    expect(parseRetentionDays(String(NaN))).toBe(30)
    // An explicit low value still clamps to the floor (distinct from blank).
    expect(parseRetentionDays('0')).toBe(8)
  })
})

describe('isSnoozedUntil', () => {
  const now = Date.parse('2026-07-02T12:00:00Z')
  it('false on blank / absent / unparseable (fail-open to alerting)', () => {
    expect(isSnoozedUntil(null, now)).toBe(false)
    expect(isSnoozedUntil(undefined, now)).toBe(false)
    expect(isSnoozedUntil('', now)).toBe(false)
    expect(isSnoozedUntil('not-a-date', now)).toBe(false)
  })
  it('true while the until-timestamp is in the future', () => {
    expect(isSnoozedUntil('2026-07-02T13:00:00Z', now)).toBe(true)
  })
  it('false once lapsed (boundary: exactly now is NOT snoozed)', () => {
    expect(isSnoozedUntil('2026-07-02T11:00:00Z', now)).toBe(false)
    expect(isSnoozedUntil('2026-07-02T12:00:00Z', now)).toBe(false)
  })
})

describe('parseSnoozeHours', () => {
  it('null on 0 / negative / non-finite (means: clear the snooze)', () => {
    expect(parseSnoozeHours(0)).toBe(null)
    expect(parseSnoozeHours(-4)).toBe(null)
    expect(parseSnoozeHours(NaN)).toBe(null)
  })
  it('rounds and clamps to 1–MAX_SNOOZE_HOURS', () => {
    expect(parseSnoozeHours(4)).toBe(4)
    expect(parseSnoozeHours(4.4)).toBe(4)
    expect(parseSnoozeHours(9999)).toBe(MAX_SNOOZE_HOURS)
  })
})

describe('parseEscalationHours', () => {
  it('defaults when absent/blank/garbage', () => {
    expect(parseEscalationHours(undefined)).toBe(DEFAULT_ESCALATION_HOURS)
    expect(parseEscalationHours(null)).toBe(DEFAULT_ESCALATION_HOURS)
    expect(parseEscalationHours('')).toBe(DEFAULT_ESCALATION_HOURS)
    expect(parseEscalationHours('abc')).toBe(DEFAULT_ESCALATION_HOURS)
  })
  it('accepts and rounds in-range values', () => {
    expect(parseEscalationHours('12')).toBe(12)
    expect(parseEscalationHours('6.6')).toBe(7)
    expect(parseEscalationHours('1')).toBe(1)
    expect(parseEscalationHours('168')).toBe(168)
  })
  it('clamps out-of-range values', () => {
    expect(parseEscalationHours('0')).toBe(1)
    expect(parseEscalationHours('-3')).toBe(1)
    expect(parseEscalationHours('169')).toBe(168)
    expect(parseEscalationHours('1000')).toBe(168)
  })
})
