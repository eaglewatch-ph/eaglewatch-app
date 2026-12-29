// lib/training/dashboard-state.test.ts
import { describe, it, expect } from 'vitest'
import {
  deriveTrainingState,
  daysStuck,
  buildTrainingDashboardMetrics,
  matchesAudience,
  cohortLabel,
} from './dashboard-state'
import { EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'

const NOW = new Date('2026-06-20T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400_000).toISOString()
const S = { softDeadlineDays: 14, stuckThresholdDays: 7 }

describe('deriveTrainingState', () => {
  it('complete when enrollment is complete', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'complete', requiredComplete: true, assignedAt: daysAgo(30), lastActivityAt: daysAgo(1), now: NOW, ...S })).toBe('complete')
  })
  it('complete when required_complete even if enrollment not flipped', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'in_progress', requiredComplete: true, assignedAt: daysAgo(2), lastActivityAt: daysAgo(1), now: NOW, ...S })).toBe('complete')
  })
  it('overdue when assigned past the soft deadline and incomplete', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'in_progress', requiredComplete: false, assignedAt: daysAgo(20), lastActivityAt: daysAgo(1), now: NOW, ...S })).toBe('overdue')
  })
  it('overdue when no activity beyond the stuck threshold even if recently assigned', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'in_progress', requiredComplete: false, assignedAt: daysAgo(8), lastActivityAt: daysAgo(8), now: NOW, ...S })).toBe('overdue')
  })
  it('due_soon when approaching the soft deadline', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'in_progress', requiredComplete: false, assignedAt: daysAgo(12), lastActivityAt: daysAgo(1), now: NOW, ...S })).toBe('due_soon')
  })
  it('on_track when fresh and active', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'in_progress', requiredComplete: false, assignedAt: daysAgo(2), lastActivityAt: daysAgo(1), now: NOW, ...S })).toBe('on_track')
  })
  it('null lastActivity uses assignedAt for the stuck check', () => {
    expect(deriveTrainingState({ enrollmentStatus: 'in_progress', requiredComplete: false, assignedAt: daysAgo(9), lastActivityAt: null, now: NOW, ...S })).toBe('overdue')
  })
})

describe('daysStuck', () => {
  const base = { enrollmentStatus: 'in_progress', requiredComplete: false, now: NOW }

  it('counts whole days since the last activity', () => {
    expect(daysStuck({ ...base, assignedAt: daysAgo(30), lastActivityAt: daysAgo(9) })).toBe(9)
  })

  it('falls back to the assignment date when the guard never started', () => {
    expect(daysStuck({ ...base, assignedAt: daysAgo(12), lastActivityAt: null })).toBe(12)
  })

  it('is null for a finished enrollment — a completed guard is not stuck', () => {
    // Null (not 0) so the column blanks out and these rows sort AFTER real
    // stragglers instead of appearing to be the freshest.
    expect(daysStuck({ ...base, enrollmentStatus: 'complete', assignedAt: daysAgo(90), lastActivityAt: daysAgo(80) })).toBeNull()
    expect(daysStuck({ ...base, requiredComplete: true, assignedAt: daysAgo(90), lastActivityAt: daysAgo(80) })).toBeNull()
  })

  it('floors partial days and never goes negative', () => {
    const nearly = new Date(NOW.getTime() - 1.9 * 86400_000).toISOString()
    expect(daysStuck({ ...base, assignedAt: nearly, lastActivityAt: nearly })).toBe(1)
    // A future-dated activity row (clock skew / bad import) must not render "-3".
    const future = new Date(NOW.getTime() + 3 * 86400_000).toISOString()
    expect(daysStuck({ ...base, assignedAt: future, lastActivityAt: future })).toBe(0)
  })

  it('returns null rather than NaN for an unparseable date', () => {
    expect(daysStuck({ ...base, assignedAt: 'not-a-date', lastActivityAt: null })).toBeNull()
  })

  it('agrees with the Overdue state it explains', () => {
    // Same quantity deriveTrainingState thresholds against stuckThresholdDays
    // (7 here), so a 9-day gap must read as both 9 days stuck AND overdue.
    const args = { ...base, assignedAt: daysAgo(9), lastActivityAt: daysAgo(9) }
    expect(daysStuck(args)).toBe(9)
    expect(deriveTrainingState({ ...args, ...S })).toBe('overdue')
  })
})

describe('buildTrainingDashboardMetrics', () => {
  // The failure caught: the first tile counted enrollments, so a guard on two tracks was two people in onboarding.
  it('counts a person on two tracks once, and says how many enrollments there are', () => {
    const rows = ['c1', 'c2'].map(() => ({ employeeId: 'e1', state: 'on_track', enrollmentStatus: 'in_progress', completedAt: null, overallPct: 0 }))
    const [first] = buildTrainingDashboardMetrics(rows as any, NOW)
    expect(first).toMatchObject({ value: 1, hint: '2 enrollments' })
  })

  it('counts cohort, in-progress, completed-30d, pass rate, overdue', () => {
    const rows = [
      { employeeId: 'e1', state: 'complete', enrollmentStatus: 'complete', completedAt: daysAgo(5), overallPct: 100 },
      { employeeId: 'e2', state: 'on_track', enrollmentStatus: 'in_progress', completedAt: null, overallPct: 40 },
      { employeeId: 'e3', state: 'overdue', enrollmentStatus: 'in_progress', completedAt: null, overallPct: 10 },
      { employeeId: 'e4', state: 'complete', enrollmentStatus: 'complete', completedAt: daysAgo(60), overallPct: 100 },
    ] as const
    const m = buildTrainingDashboardMetrics(rows as any, NOW)
    const byLabel = Object.fromEntries(m.map((x) => [x.label, x.value]))
    expect(byLabel['In onboarding']).toBe(4)
    expect(byLabel['In progress']).toBe(2)
    expect(byLabel['Completed (30d)']).toBe(1)
    expect(byLabel['Stuck / overdue']).toBe(1)
  })

  it('labels the cohort card per audience', () => {
    const rows = [{ state: 'on_track', enrollmentStatus: 'in_progress', completedAt: null, overallPct: 0 }] as const
    expect(buildTrainingDashboardMetrics(rows as any, NOW)[0].label).toBe('In onboarding')
    expect(buildTrainingDashboardMetrics(rows as any, NOW, 'guards')[0].label).toBe('In onboarding')
    expect(buildTrainingDashboardMetrics(rows as any, NOW, 'office')[0].label).toBe('Office accounts')
    expect(cohortLabel('office')).toBe('Office accounts')
  })
})

describe('matchesAudience', () => {
  it('keeps operational guards out of the office lens', () => {
    for (const status of ['on_duty', 'new_guard', 'for_interview', 'on_vacation_leave', 'resigned']) {
      expect(matchesAudience(status, 'guards')).toBe(true)
      expect(matchesAudience(status, 'office')).toBe(false)
    }
  })

  it('keeps head-office records out of the guard roster', () => {
    // Reads the shared deny-list rather than hardcoding 'office_staff', so a new
    // training-only status is covered by both lenses the moment it's added.
    for (const status of EMPLOYEE_TRAINING_ONLY_STATUSES) {
      expect(matchesAudience(status, 'office')).toBe(true)
      expect(matchesAudience(status, 'guards')).toBe(false)
    }
  })

  it('is a total partition — every status lands in exactly one audience', () => {
    // The invariant that makes the split safe: no enrollment can be hidden from
    // both lenses (which would lose it silently) or counted by both.
    for (const status of ['on_duty', 'office_staff', 'unknown', '']) {
      const inGuards = matchesAudience(status, 'guards')
      const inOffice = matchesAudience(status, 'office')
      expect(inGuards).not.toBe(inOffice)
    }
  })
})
