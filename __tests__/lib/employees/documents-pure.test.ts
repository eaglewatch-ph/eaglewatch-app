// __tests__/lib/employees/documents-pure.test.ts
import { describe, it, expect } from 'vitest'
import {
  daysBetween,
  expiryFromIssue,
  expiryBucket,
  crossedReminderTiers,
} from '@/lib/employees/documents-pure'

describe('daysBetween', () => {
  it('counts whole days from a→b (b later = positive)', () => {
    expect(daysBetween('2026-06-01', '2026-06-11')).toBe(10)
  })
  it('is negative when b is earlier', () => {
    expect(daysBetween('2026-06-11', '2026-06-01')).toBe(-10)
  })
  it('is 0 for same day', () => {
    expect(daysBetween('2026-06-01', '2026-06-01')).toBe(0)
  })
})

describe('expiryFromIssue', () => {
  it('adds N months to the issue date', () => {
    expect(expiryFromIssue('2026-01-15', 12)).toBe('2027-01-15')
    expect(expiryFromIssue('2026-01-31', 1)).toBe('2026-02-28') // clamps to month end
  })
  it('returns null when validity months is null', () => {
    expect(expiryFromIssue('2026-01-15', null)).toBeNull()
  })
  it('returns null for empty issue date', () => {
    expect(expiryFromIssue('', 12)).toBeNull()
  })
})

describe('expiryBucket', () => {
  // today is passed in for determinism
  const today = '2026-06-01'
  it('classifies expired', () => {
    expect(expiryBucket('2026-05-31', today)).toBe('expired')
  })
  it('classifies <=30 as critical', () => {
    expect(expiryBucket('2026-06-20', today)).toBe('critical')
  })
  it('classifies <=90 as warning', () => {
    expect(expiryBucket('2026-08-01', today)).toBe('warning')
  })
  it('classifies beyond 90 as ok', () => {
    expect(expiryBucket('2027-01-01', today)).toBe('ok')
  })
  it('returns null for no expiry', () => {
    expect(expiryBucket(null, today)).toBeNull()
  })
})

describe('crossedReminderTiers', () => {
  // tiers = [60,30,7]; expired sentinel = -1
  const today = '2026-06-01'
  it('fires a tier when daysToExpiry <= tier and not already fired', () => {
    // expiry 2026-06-20 → 19 days → crosses 60 and 30, not 7
    expect(crossedReminderTiers('2026-06-20', today, [60, 30, 7], [])).toEqual([60, 30])
  })
  it('does not refire already-fired tiers', () => {
    expect(crossedReminderTiers('2026-06-20', today, [60, 30, 7], [60])).toEqual([30])
  })
  it('fires the expired sentinel -1 once when lapsed', () => {
    expect(crossedReminderTiers('2026-05-31', today, [60, 30, 7], [60, 30, 7])).toEqual([-1])
  })
  it('returns [] when nothing new crosses', () => {
    expect(crossedReminderTiers('2027-01-01', today, [60, 30, 7], [])).toEqual([])
  })
  it('returns [] for null expiry', () => {
    expect(crossedReminderTiers(null, today, [60, 30, 7], [])).toEqual([])
  })
})
