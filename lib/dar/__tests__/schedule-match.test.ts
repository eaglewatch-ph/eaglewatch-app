import { describe, it, expect } from 'vitest'
import { timesAreFromSchedule } from '../schedule-match'
import type { DetachmentDutyWindows, PostHoursOverride } from '@/lib/detachment-areas/types'

const INOZA: DetachmentDutyWindows = {
  duty_ds_start: '07:00:00', duty_ds_end: '19:00:00',
  duty_ns_start: '19:00:00', duty_ns_end: '07:00:00',
}
const NO_WINDOWS: DetachmentDutyWindows = {
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
}
const NO_OVERRIDE: PostHoursOverride = { ds_start: null, ds_end: null, ns_start: null, ns_end: null }

const D = '2026-09-14'
const base = { workDate: D, post: NO_OVERRIDE, detachment: INOZA }

describe('timesAreFromSchedule — day shift', () => {
  it('flags the untouched pre-fill, which is what a submit actually stores', () => {
    // These are the exact instants the 2026-09-14 prod smoke wrote to every row
    // without a single time field being touched.
    expect(timesAreFromSchedule({
      ...base, shift: 'DS',
      timeIn: '2026-09-14T07:00:00+08:00', timeOut: '2026-09-14T19:00:00+08:00',
    })).toBe(true)
  })

  it('matches across spellings of the same instant', () => {
    // A saved row comes back from Postgres as '+00'; the roster hands over
    // '+08:00'. Comparing strings would call these different.
    expect(timesAreFromSchedule({
      ...base, shift: 'DS',
      timeIn: '2026-09-13T23:00:00Z', timeOut: '2026-09-14T11:00:00.000Z',
    })).toBe(true)
  })

  it('still flags the bare HH:MM pre-fill the roster hands over before normalisation', () => {
    expect(timesAreFromSchedule({ ...base, shift: 'DS', timeIn: '07:00', timeOut: '19:00' }))
      .toBe(true)
  })

  it('does NOT flag a time the supervisor actually changed', () => {
    expect(timesAreFromSchedule({
      ...base, shift: 'DS',
      timeIn: '2026-09-14T07:05:00+08:00', timeOut: '2026-09-14T19:00:00+08:00',
    })).toBe(false)
    expect(timesAreFromSchedule({
      ...base, shift: 'DS',
      timeIn: '2026-09-14T07:00:00+08:00', timeOut: '2026-09-14T19:12:00+08:00',
    })).toBe(false)
  })

  it('flags a mid-shift row whose time_in is the scheduled start', () => {
    // No time_out yet; the time_in on it was not observed either.
    expect(timesAreFromSchedule({
      ...base, shift: 'DS', timeIn: '2026-09-14T07:00:00+08:00', timeOut: null,
    })).toBe(true)
  })

  it('is false with no time_in at all', () => {
    expect(timesAreFromSchedule({ ...base, shift: 'DS', timeIn: null, timeOut: null })).toBe(false)
  })
})

describe('timesAreFromSchedule — night shift', () => {
  it('flags the 19:00 -> 07:00 pre-fill with its end rolled to the next day', () => {
    expect(timesAreFromSchedule({
      ...base, shift: 'NS',
      timeIn: '2026-09-14T19:00:00+08:00', timeOut: '2026-09-15T07:00:00+08:00',
    })).toBe(true)
  })

  it('does not flag a night pair that ends on the work date itself', () => {
    // 07:00 on the SAME day is the shape PR1's normaliser exists to prevent;
    // whatever it is, it is not this site's schedule.
    expect(timesAreFromSchedule({
      ...base, shift: 'NS',
      timeIn: '2026-09-14T19:00:00+08:00', timeOut: '2026-09-14T07:00:00+08:00',
    })).toBe(false)
  })
})

describe('timesAreFromSchedule — windows and overrides', () => {
  it('is false at a site with no windows — there is no schedule to come from', () => {
    // Ayala North Exchange and three others. Nothing pre-fills there, which is
    // the silent-zero path PR1 closed; a time on such a row was typed by hand.
    expect(timesAreFromSchedule({
      ...base, detachment: NO_WINDOWS, shift: 'DS',
      timeIn: '2026-09-14T07:00:00+08:00', timeOut: '2026-09-14T19:00:00+08:00',
    })).toBe(false)
  })

  it('honours a per-post override over the detachment default', () => {
    const post: PostHoursOverride = { ds_start: '06:00:00', ds_end: '18:00:00', ns_start: null, ns_end: null }
    // The detachment default (07:00) must NOT match once the post overrides it.
    expect(timesAreFromSchedule({
      ...base, post, shift: 'DS',
      timeIn: '2026-09-14T07:00:00+08:00', timeOut: '2026-09-14T19:00:00+08:00',
    })).toBe(false)
    expect(timesAreFromSchedule({
      ...base, post, shift: 'DS',
      timeIn: '2026-09-14T06:00:00+08:00', timeOut: '2026-09-14T18:00:00+08:00',
    })).toBe(true)
  })

  it('falls back to the detachment default for a shift the post does not override', () => {
    const post: PostHoursOverride = { ds_start: '06:00:00', ds_end: '18:00:00', ns_start: null, ns_end: null }
    expect(timesAreFromSchedule({
      ...base, post, shift: 'NS',
      timeIn: '2026-09-14T19:00:00+08:00', timeOut: '2026-09-15T07:00:00+08:00',
    })).toBe(true)
  })
})
