import { describe, expect, it } from 'vitest'
import {
  defaultRecalledDutyEnd,
  durationLabel,
  hhmmH,
  rollForward,
  suggestDate,
  type SuggestContext,
} from '../clock'

describe('rollForward', () => {
  it('keeps the date when the time is not earlier than the previous moment', () => {
    // previous = 07:00 PHT on 11-14 (2026-11-13T23:00Z); 19:00 PHT the same day is later
    expect(rollForward('2026-11-14', '19:00', '2026-11-13T23:00:00Z')).toBe('2026-11-14T11:00:00.000Z')
  })

  it('moves to the next PHT day when the time is earlier than the previous moment', () => {
    // previous = 19:00 PHT on 11-14; 07:00 the same day is earlier, so it is 07:00 on 11-15
    expect(rollForward('2026-11-14', '07:00', '2026-11-14T11:00:00Z')).toBe('2026-11-14T23:00:00.000Z')
  })

  it('does not roll when there is no previous moment, and returns null for a malformed time', () => {
    expect(rollForward('2026-11-14', '07:00', null)).toBe('2026-11-13T23:00:00.000Z')
    expect(rollForward('2026-11-14', 'later', null)).toBeNull()
    expect(rollForward('', '07:00', null)).toBeNull()
  })

  it('treats an equal instant as not earlier', () => {
    expect(rollForward('2026-11-14', '19:00', '2026-11-14T11:00:00Z')).toBe('2026-11-14T11:00:00.000Z')
  })
})

describe('defaultRecalledDutyEnd', () => {
  it('is regular end + 12 hours', () => {
    expect(defaultRecalledDutyEnd('2026-11-14T23:00:00Z')).toBe('2026-11-15T11:00:00.000Z')
  })
})

describe('durationLabel', () => {
  it('prints minutes, hours + minutes, and whole hours', () => {
    expect(durationLabel('2026-11-14T23:00:00Z', '2026-11-14T23:34:00Z')).toBe('34 min')
    expect(durationLabel('2026-11-14T23:34:00Z', '2026-11-15T11:00:00Z')).toBe('11 hrs 26 min')
    expect(durationLabel('2026-11-14T23:00:00Z', '2026-11-15T00:00:00Z')).toBe('1 hr')
    expect(durationLabel('2026-11-14T23:00:00Z', '2026-11-15T01:00:00Z')).toBe('2 hrs')
    expect(durationLabel('2026-11-14T23:00:00Z', '2026-11-15T01:01:00Z')).toBe('2 hrs 1 min')
    expect(durationLabel('2026-11-14T23:00:00Z', '2026-11-14T23:00:00Z')).toBe('0 min')
  })

  it('is null when either end is missing, malformed or the span is negative', () => {
    expect(durationLabel('2026-11-14T23:34:00Z', '2026-11-14T23:00:00Z')).toBeNull()
    expect(durationLabel(null, '2026-11-14T23:00:00Z')).toBeNull()
    expect(durationLabel('2026-11-14T23:00:00Z', null)).toBeNull()
    expect(durationLabel('nope', '2026-11-14T23:00:00Z')).toBeNull()
  })
})

describe('hhmmH', () => {
  it('prints the PHT clock as 24-hour HHmm + H', () => {
    expect(hhmmH('2026-11-14T23:34:00Z')).toBe('0734H')
    expect(hhmmH('2026-11-14T11:00:00Z')).toBe('1900H')
    expect(hhmmH('2026-11-14T16:00:00Z')).toBe('0000H')
    expect(hhmmH(null)).toBeNull()
    expect(hhmmH('nope')).toBeNull()
  })
})

describe('suggestDate (form suggestion only; the user can change every date)', () => {
  const night: SuggestContext = { reportType: 'beyond_12_hours', incidentDate: '2026-11-14', shift: 'night' }
  const day: SuggestContext = { reportType: 'beyond_12_hours', incidentDate: '2026-11-14', shift: 'day' }

  it('regular_end: the incident date, +1 day for a night shift ending before noon', () => {
    expect(suggestDate('regular_end', '07:00', night)).toBe('2026-11-15')
    expect(suggestDate('regular_end', '19:00', night)).toBe('2026-11-14')
    expect(suggestDate('regular_end', '19:00', day)).toBe('2026-11-14')
    expect(suggestDate('regular_end', '07:00', { ...day, shift: null })).toBe('2026-11-14')
  })

  it('unmanned_from: the incident date', () => {
    expect(suggestDate('unmanned_from', '23:00', { reportType: 'unmanned_post', incidentDate: '2026-11-14', shift: null })).toBe('2026-11-14')
  })

  it('recalled_at: the date nearest to the regular end (the recall may come before it)', () => {
    // night shift, regular end 07:00 on day 2: a recall at 06:50 is day 2, not day 1
    const ctx = { ...night, regularEndAt: '2026-11-14T23:00:00Z' } // 0700H 11-15 PHT
    expect(suggestDate('recalled_at', '06:50', ctx)).toBe('2026-11-15')
    expect(suggestDate('recalled_at', '07:16', ctx)).toBe('2026-11-15')
    expect(suggestDate('recalled_at', '23:30', ctx)).toBe('2026-11-14') // 7.5 h before beats 16.5 h after
    // tie: exactly 12 h either side picks the later date
    expect(suggestDate('recalled_at', '19:00', ctx)).toBe('2026-11-15')
  })

  it('time_out / recalled_time_in / recalled_duty_end: the earliest instant at or after the previous one', () => {
    const ctx: SuggestContext = {
      ...night,
      regularEndAt: '2026-11-14T23:00:00Z', // 0700H 11-15
      recalledAt: '2026-11-14T23:16:00Z', // 0716H 11-15
      recalledTimeInAt: '2026-11-14T23:34:00Z', // 0734H 11-15
    }
    expect(suggestDate('time_out', '07:34', ctx)).toBe('2026-11-15')
    expect(suggestDate('recalled_time_in', '07:34', ctx)).toBe('2026-11-15')
    expect(suggestDate('recalled_duty_end', '19:00', ctx)).toBe('2026-11-15')
    // earlier clock time than the predecessor rolls to the next day
    expect(suggestDate('time_out', '06:00', ctx)).toBe('2026-11-16')
    // equal instant stays on the same day
    expect(suggestDate('recalled_duty_end', '07:34', ctx)).toBe('2026-11-15')
  })

  it('an unmanned covering time follows unmanned_from, not recalled_at', () => {
    const ctx: SuggestContext = {
      reportType: 'unmanned_post',
      incidentDate: '2026-11-14',
      shift: null,
      unmannedFromAt: '2026-11-14T15:00:00Z', // 2300H 11-14
    }
    expect(suggestDate('recalled_time_in', '01:00', ctx)).toBe('2026-11-15')
    expect(suggestDate('recalled_time_in', '23:30', ctx)).toBe('2026-11-14')
  })

  it('falls back to the regular-end rule while the previous moment is not filled in yet', () => {
    expect(suggestDate('time_out', '07:30', night)).toBe('2026-11-15')
    expect(suggestDate('recalled_at', '19:00', day)).toBe('2026-11-14')
  })

  it('returns null for a malformed time or incident date', () => {
    expect(suggestDate('regular_end', '', night)).toBeNull()
    expect(suggestDate('regular_end', '25:99', night)).toBeNull()
    expect(suggestDate('regular_end', '07:00', { ...night, incidentDate: '' })).toBeNull()
  })

  it('guide example: night shift, in at 0734H, duty end 1900H gives 34 min and 11 hrs 26 min', () => {
    const base = night
    const reDate = suggestDate('regular_end', '07:00', base)!
    const regularEndAt = rollForward(reDate, '07:00', null)!
    const ctx: SuggestContext = { ...base, regularEndAt }
    const recalledAt = rollForward(suggestDate('recalled_at', '07:16', ctx)!, '07:16', null)!
    const timeOut = rollForward(suggestDate('time_out', '07:34', ctx)!, '07:34', null)!
    const timeIn = rollForward(suggestDate('recalled_time_in', '07:34', { ...ctx, recalledAt })!, '07:34', null)!
    const dutyEnd = rollForward(suggestDate('recalled_duty_end', '19:00', { ...ctx, recalledAt, recalledTimeInAt: timeIn })!, '19:00', null)!
    expect(durationLabel(regularEndAt, timeOut)).toBe('34 min')
    expect(durationLabel(timeIn, dutyEnd)).toBe('11 hrs 26 min')
    expect(hhmmH(regularEndAt)).toBe('0700H')
  })
})
