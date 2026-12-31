// The per-shift breakdown behind the Manhour Deviation page: missing hours and extra hours are counted per store, date and
// shift, so one never cancels the other, and "nothing filed" stays separate from "filed short". A shift that has not
// finished is left out.
import { describe, it, expect } from 'vitest'
import { countedDates, shiftFinished, storeShiftHours } from '@/lib/deviations/shift-hours'
import { deriveDeviationFlag } from '@/lib/deviations/home-summary'

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
/** 1 DS × 12h and 1 NS × 12h every day. */
const LINE: Record<string, unknown> & { request_type: string; start_date: string; end_date: null; hours_per_day: number } = {
  request_type: 'increase', start_date: '2020-01-01', end_date: null, hours_per_day: 12,
}
for (const d of DOW) { LINE[`${d}_ds_count`] = 1; LINE[`${d}_ns_count`] = 1 }

const all = () => true

describe('storeShiftHours — the breakdown', () => {
  it('a missing shift on one date and an extra shift on another do not cancel; an open shift is short + no end report', () => {
    const h = storeShiftHours([LINE], [], countedDates('2026-09-14', '2026-09-16'), all, all, [
      // DS: nothing on the 14th, double on the 15th, filed without an end report on the 16th.
      ['2026-09-15', 'DS', 24, false],
      ['2026-09-16', 'DS', 0, true],
      // NS: 8 of 12 on the 14th, filed with no hours and nothing open on the 15th and 16th: short, not a missing end report.
      ['2026-09-14', 'NS', 8, false],
      ['2026-09-15', 'NS', 0, false],
      ['2026-09-16', 'NS', 0, false],
    ])
    expect(h.dsGap).toEqual({ noRecordHrs: 12, shortHrs: 12, noEndReportHrs: 12, extraHrs: 12 })
    expect(h.nsGap).toEqual({ noRecordHrs: 0, shortHrs: 28, noEndReportHrs: 0, extraHrs: 0 })
    expect([h.dsActualHrs, h.nsActualHrs]).toEqual([24, 8])
    for (const [gap, actual, auth, temp] of [
      [h.dsGap, h.dsActualHrs, h.dsAuthHrs, h.dsTempHrs],
      [h.nsGap, h.nsActualHrs, h.nsAuthHrs, h.nsTempHrs],
    ] as const) {
      expect(gap.extraHrs - gap.shortHrs - gap.noRecordHrs).toBeCloseTo(actual - (auth + temp))
    }
  })

  it('quarter-hour temporary authorization worked exactly is neither a gap nor a deviation', () => {
    const h = storeShiftHours([], [{ ...LINE, hours_per_day: 8.25, mon_ns_count: 0 }], countedDates('2026-09-14', '2026-09-14'), all, all, [
      ['2026-09-14', 'DS', 8.25, false],
    ])
    expect(h.dsGap).toEqual({ noRecordHrs: 0, shortHrs: 0, noEndReportHrs: 0, extraHrs: 0 })
    expect(deriveDeviationFlag([h]).hasDeviation).toBe(false)
  })

  it('an unfinished shift is left out of authorized, temporary, actual and every gap, and the identity still holds', () => {
    const lastNight = (date: string, shift: string) => !(date === '2026-09-15' && shift === 'NS')
    const h = storeShiftHours([LINE], [LINE], countedDates('2026-09-14', '2026-09-15'), all, lastNight, [
      ['2026-09-14', 'NS', 24, false],
      ['2026-09-15', 'DS', 24, false],
      ['2026-09-15', 'NS', 4, true],
    ])
    expect([h.nsAuthHrs, h.nsTempHrs, h.nsActualHrs]).toEqual([12, 12, 24])
    expect(h.nsGap).toEqual({ noRecordHrs: 0, shortHrs: 0, noEndReportHrs: 0, extraHrs: 0 })
    expect([h.dsAuthHrs, h.dsTempHrs, h.dsActualHrs]).toEqual([24, 24, 24])
    expect(h.dsGap.extraHrs - h.dsGap.shortHrs - h.dsGap.noRecordHrs).toBe(h.dsActualHrs - (h.dsAuthHrs + h.dsTempHrs))
    expect([h.dsPending, h.nsPending]).toEqual([false, true])
    // A store with neither authorization nor duty on that shift is not waiting for anything.
    const idle = storeShiftHours([], [], countedDates('2026-09-15', '2026-09-15'), all, lastNight, [])
    expect([idle.dsPending, idle.nsPending]).toEqual([false, false])
  })
})

describe('storeShiftHours — hasRecords', () => {
  // Without it a site nobody has uploaded hours for is indistinguishable from one that worked none of its shifts.
  it('is true for any counted cell, even 0 hours with a duty still open; false with none counted', () => {
    const dates = countedDates('2026-09-14', '2026-09-15')
    const none = storeShiftHours([LINE], [], dates, all, all, [])
    expect(none.hasRecords).toBe(false)
    expect(storeShiftHours([LINE], [], dates, all, all, [['2026-09-14', 'NS', 0, true]]).hasRecords).toBe(true)
    // A cell of a shift that is not counted yet is not a record of this period's figures.
    const lastNight = (date: string, shift: string) => !(date === '2026-09-15' && shift === 'NS')
    expect(storeShiftHours([LINE], [], dates, all, lastNight, [['2026-09-15', 'NS', 4, true]]).hasRecords).toBe(false)
  })
})

describe('shiftFinished — the store window end + 2 hours, PHT', () => {
  const window = (start: string | null, end: string | null) =>
    ({ duty_ds_start: start, duty_ds_end: end, duty_ns_start: start, duty_ns_end: end })

  it.each([
    ['a night shift ending 06:00', 'NS', '18:00:00', '06:00:00', '2026-09-21T08:00'],
    ['an end at the start crosses midnight', 'NS', '07:00:00', '07:00:00', '2026-09-21T09:00'],
    ['a 00:00 end crosses midnight', 'DS', '12:00:00', '00:00:00', '2026-09-21T02:00'],
    ['a night window that ends the same day', 'NS', '08:00:00', '18:00:00', '2026-09-20T20:00'],
    ['a night end with no start is next day', 'NS', null, '06:00:00', '2026-09-21T08:00'],
    ['a night with no end time ends 08:00', 'NS', '20:00:00', null, '2026-09-21T10:00'],
    ['a day shift ending 18:00', 'DS', '06:00:00', '18:00:00', '2026-09-20T20:00'],
    ['a day with no end time waits for its date to end', 'DS', null, null, '2026-09-21T00:00'],
  ] as const)('%s', (_label, shift, start, end, from) => {
    const at = Date.parse(`${from}:00+08:00`)
    expect(shiftFinished(window(start, end), '2026-09-20', shift, at - 60_000)).toBe(false)
    expect(shiftFinished(window(start, end), '2026-09-20', shift, at)).toBe(true)
  })
})
