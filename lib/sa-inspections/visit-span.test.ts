import { describe, it, expect } from 'vitest'
import {
  visitSpan, validateVisitSpan, validateVisitDateWindow,
  visitTimeSpentMismatch, VISIT_TIME_SPENT_TOLERANCE_MINS,
  VISIT_CONFIRM_MINS, VISIT_MAX_MINS, VISIT_BACKDATE_DAYS, VISIT_FIELDS_VERSION,
} from './visit-span'

const base = { visit_date: '2026-11-04', end_date: '2026-11-04', start_time: '10:00', end_time: '11:00' }

describe('constants', () => {
  it('match the plan', () => {
    expect([VISIT_CONFIRM_MINS, VISIT_MAX_MINS, VISIT_BACKDATE_DAYS, VISIT_FIELDS_VERSION]).toEqual([360, 720, 7, '1'])
  })
})

describe('visitSpan', () => {
  it('same-day visit: PHT wall time becomes UTC ISO', () => {
    expect(visitSpan(base)).toEqual({
      startIso: '2026-11-04T02:00:00.000Z', endIso: '2026-11-04T03:00:00.000Z', mins: 60, overnight: false,
    })
  })
  it('overnight 23:30 -> 00:30 is 60 min with the right ISO on both dates', () => {
    expect(visitSpan({ visit_date: '2026-11-04', end_date: '2026-11-05', start_time: '23:30', end_time: '00:30' })).toEqual({
      startIso: '2026-11-04T15:30:00.000Z', endIso: '2026-11-04T16:30:00.000Z', mins: 60, overnight: true,
    })
  })
  it('accepts HH:MM:SS as Postgres returns it', () => {
    expect(visitSpan({ ...base, start_time: '10:00:00', end_time: '11:30:00' })?.mins).toBe(90)
  })
  it.each([
    ['visit_date', null], ['end_date', null], ['start_time', null], ['end_time', null],
    ['visit_date', ''], ['start_time', undefined], ['visit_date', 'not-a-date'], ['end_time', '25:99x'],
  ])('returns null when %s is %j', (k, v) => {
    expect(visitSpan({ ...base, [k]: v } as never)).toBeNull()
  })
  it('refuses 24:00 (the DB CHECK refuses it too: it would credit the next day while the lock checks visit_date)', () => {
    expect(visitSpan({ visit_date: '2026-11-04', end_date: '2026-11-05', start_time: '24:00', end_time: '01:00' })).toBeNull()
    expect(visitSpan({ ...base, start_time: '23:00', end_time: '24:00' })).toBeNull()
    expect(visitSpan({ ...base, start_time: '10:60', end_time: '11:00' })).toBeNull()
  })
  it('returns null for a span that does not run forward (end before start, end date before visit date)', () => {
    expect(visitSpan({ ...base, start_time: '11:00', end_time: '10:00' })).toBeNull()
    expect(visitSpan({ ...base, end_date: '2026-11-03' })).toBeNull()
    expect(visitSpan({ ...base, end_time: '10:00' })).toBeNull()
  })
})

describe('validateVisitSpan', () => {
  it('accepts a normal same-day and an overnight visit', () => {
    expect(validateVisitSpan(base)).toBeNull()
    expect(validateVisitSpan({ visit_date: '2026-11-04', end_date: '2026-11-05', start_time: '23:30', end_time: '00:30' })).toBeNull()
  })
  it('accepts exactly 12 h, refuses 12 h 1 min with the AM/PM hint', () => {
    expect(validateVisitSpan({ ...base, start_time: '08:00', end_time: '20:00' })).toBeNull()
    expect(validateVisitSpan({ ...base, start_time: '08:00', end_time: '20:01' })).toBe("A store visit can't be longer than 12 hours — check AM/PM.")
  })
  it('same-day end before (or equal to) start', () => {
    const msg = 'For a same-day visit, End Time must be after Start Time. For an overnight visit, set End Date to the next day.'
    expect(validateVisitSpan({ ...base, start_time: '11:00', end_time: '10:00' })).toBe(msg)
    expect(validateVisitSpan({ ...base, end_time: '10:00' })).toBe(msg)
  })
  it('end date before visit date', () => {
    expect(validateVisitSpan({ ...base, end_date: '2026-11-03' })).toBe('End date cannot be before the visit date.')
  })
  it('end date more than one day after the visit date', () => {
    expect(validateVisitSpan({ ...base, end_date: '2026-11-06' })).toBe('End Date can be at most one day after the Visit Date.')
  })
  it('overnight spanning 24 h or more is over the 12 h cap', () => {
    expect(validateVisitSpan({ visit_date: '2026-11-04', end_date: '2026-11-05', start_time: '09:00', end_time: '10:00' }))
      .toBe("A store visit can't be longer than 12 hours — check AM/PM.")
  })
  it('raw presence: both dates or neither', () => {
    const msg = 'Visit Date and End Date must both be filled in, or both left blank.'
    expect(validateVisitSpan({ ...base, end_date: '' })).toBe(msg)
    expect(validateVisitSpan({ ...base, visit_date: null })).toBe(msg)
    expect(validateVisitSpan({ visit_date: '', end_date: '', start_time: '', end_time: '' })).toBeNull()
    expect(validateVisitSpan({ visit_date: undefined, end_date: undefined, start_time: '10:00', end_time: '11:00' })).toBeNull()
  })
  it('dates without both times, or malformed dates', () => {
    expect(validateVisitSpan({ ...base, end_time: '' })).toBe('Start Time and End Time are required with the visit dates.')
    expect(validateVisitSpan({ ...base, visit_date: '2026-13-45' })).toBe('Visit Date and End Date must be valid dates.')
    expect(validateVisitSpan({ ...base, end_date: 'soon' })).toBe('Visit Date and End Date must be valid dates.')
  })
})

describe('validateVisitDateWindow', () => {
  const today = '2026-11-04'
  it('today and today - 7 are in; tomorrow and today - 8 are out', () => {
    expect(validateVisitDateWindow('2026-11-04', today)).toBeNull()
    expect(validateVisitDateWindow('2026-10-28', today)).toBeNull()
    expect(validateVisitDateWindow('2026-11-05', today)).toBe("A visit date can't be in the future.")
    expect(validateVisitDateWindow('2026-10-27', today)).toBe('This visit date is more than 7 days ago. Ask an admin to record it.')
  })
  it('crosses a month boundary correctly', () => {
    expect(validateVisitDateWindow('2026-09-30', '2026-10-07')).toBeNull()
    expect(validateVisitDateWindow('2026-09-29', '2026-10-07')).not.toBeNull()
  })
})

describe('visitTimeSpentMismatch', () => {
  it('tolerance is 15 minutes', () => {
    expect(VISIT_TIME_SPENT_TOLERANCE_MINS).toBe(15)
  })
  it('is null when either side is missing, NaN or negative', () => {
    expect(visitTimeSpentMismatch(null, 60)).toBeNull()
    expect(visitTimeSpentMismatch(60, null)).toBeNull()
    expect(visitTimeSpentMismatch(undefined, 600)).toBeNull()
    expect(visitTimeSpentMismatch(600, undefined)).toBeNull()
    expect(visitTimeSpentMismatch(NaN, 60)).toBeNull()
    expect(visitTimeSpentMismatch(600, NaN)).toBeNull()
    expect(visitTimeSpentMismatch(600, -5)).toBeNull()
    expect(visitTimeSpentMismatch(-5, 600)).toBeNull()
  })
  it('exactly 15 apart is fine in either direction; 16 apart is a mismatch', () => {
    expect(visitTimeSpentMismatch(60, 75)).toBeNull()
    expect(visitTimeSpentMismatch(75, 60)).toBeNull()
    expect(visitTimeSpentMismatch(60, 76)).toEqual({ spanMins: 60, timeSpentMins: 76 })
    expect(visitTimeSpentMismatch(76, 60)).toEqual({ spanMins: 76, timeSpentMins: 60 })
  })
  it('0 time spent is a real answer and mismatches a 60 min span', () => {
    expect(visitTimeSpentMismatch(60, 0)).toEqual({ spanMins: 60, timeSpentMins: 0 })
  })
})
