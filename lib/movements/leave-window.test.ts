import { describe, it, expect } from 'vitest'
import {
  REST_CREDITING_LEAVE_TYPES,
  leaveWindowEnd,
  isDateOnLeave,
  type LeaveMovement,
} from './leave-window'

// Every case below is the TS side of a case the SQL is asserted on by
// scripts/test_streak_bounds_agreement.sql. If you change one, change both.

describe('REST_CREDITING_LEAVE_TYPES', () => {
  it('carries all eight leave types from the movement_type CHECK constraint', () => {
    // The bug: three of these were missing everywhere for months.
    expect([...REST_CREDITING_LEAVE_TYPES].sort()).toEqual([
      'on_201_completion_leave',
      'on_educational_leave',
      'on_emergency_leave',
      'on_maternity_leave',
      'on_paternity_leave',
      'on_sick_leave',
      'on_training_leave',
      'on_vacation_leave',
    ])
  })

  it('excludes the non-rest out-statuses', () => {
    const types = [...REST_CREDITING_LEAVE_TYPES] as string[]
    for (const notRest of ['under_investigation', 'suspended', 'awol_confirmed', 'awol_unverified']) {
      expect(types).not.toContain(notRest)
    }
  })
})

describe('leaveWindowEnd', () => {
  const leave = (effective_date: string, expected_return: string | null): LeaveMovement =>
    ({ effective_date, expected_return })

  it('ends at expected_return when the guard has not filed a duty day since', () => {
    expect(leaveWindowEnd(leave('2026-08-01', '2026-08-10'), [])).toBe('2026-08-10')
  })

  it('ends at the first duty day when it comes before expected_return', () => {
    expect(leaveWindowEnd(leave('2026-08-01', '2026-08-10'), ['2026-08-05'])).toBe('2026-08-05')
  })

  it('ends at expected_return when the guard came back later than promised', () => {
    expect(leaveWindowEnd(leave('2026-08-01', '2026-08-10'), ['2026-08-20'])).toBe('2026-08-10')
  })

  // THE BUG. An open-ended leave used to run forever; the guard's own duty day
  // closes it now.
  it('ends an open-ended leave at the first duty day filed after it started', () => {
    expect(leaveWindowEnd(leave('2026-08-17', null), ['2026-08-18', '2026-08-19'])).toBe('2026-08-18')
  })

  it('stays open only when there is neither an expected return nor a duty day since', () => {
    expect(leaveWindowEnd(leave('2026-08-17', null), [])).toBeNull()
  })

  it('ignores duty days filed BEFORE the leave started', () => {
    expect(leaveWindowEnd(leave('2026-08-17', null), ['2026-08-01', '2026-08-16'])).toBeNull()
  })

  it('produces an empty window when the guard worked on the day the leave starts', () => {
    // effective_date === windowEnd, so [effective_date, windowEnd) covers nothing.
    expect(leaveWindowEnd(leave('2026-08-10', null), ['2026-08-10'])).toBe('2026-08-10')
  })
})

describe('isDateOnLeave', () => {
  it('covers the start date and excludes the end date (half-open)', () => {
    const ms = [{ effective_date: '2026-08-01', expected_return: '2026-08-05' }]
    expect(isDateOnLeave('2026-07-31', ms, [])).toBe(false)
    expect(isDateOnLeave('2026-08-01', ms, [])).toBe(true)
    expect(isDateOnLeave('2026-08-04', ms, [])).toBe(true)
    expect(isDateOnLeave('2026-08-05', ms, [])).toBe(false)
  })

  // The regression this whole change exists to prevent: a guard back on duty,
  // filing daily, under an open-ended leave nobody ever closed.
  it('stops covering days once the guard is back on duty under an open-ended leave', () => {
    const ms = [{ effective_date: '2026-08-17', expected_return: null }]
    const dutyDates = ['2026-08-18', '2026-08-19', '2026-08-20']
    expect(isDateOnLeave('2026-08-17', ms, dutyDates)).toBe(true)
    expect(isDateOnLeave('2026-08-18', ms, dutyDates)).toBe(false)
    expect(isDateOnLeave('2026-09-07', ms, dutyDates)).toBe(false)
  })

  it('still covers everything after an open-ended leave with no duty day since', () => {
    const ms = [{ effective_date: '2026-08-17', expected_return: null }]
    expect(isDateOnLeave('2026-08-17', ms, [])).toBe(true)
    expect(isDateOnLeave('2027-01-01', ms, [])).toBe(true)
  })

  it('is a union over overlapping movements', () => {
    const ms = [
      { effective_date: '2026-08-01', expected_return: '2026-08-05' },
      { effective_date: '2026-08-04', expected_return: '2026-08-09' },
    ]
    expect(isDateOnLeave('2026-08-06', ms, [])).toBe(true)
    expect(isDateOnLeave('2026-08-09', ms, [])).toBe(false)
  })

  it('returns false with no movements', () => {
    expect(isDateOnLeave('2026-08-01', [], ['2026-08-01'])).toBe(false)
  })
})
