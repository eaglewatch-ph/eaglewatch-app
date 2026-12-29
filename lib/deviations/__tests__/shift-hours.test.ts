// The per-shift breakdown behind the Manhour Deviation page: missing hours and extra hours are counted per store, date and
// shift, so one never cancels the other, and "nothing filed" stays separate from "filed short".
import { describe, it, expect } from 'vitest'
import { countedDates, storeShiftHours } from '@/lib/deviations/shift-hours'
import { deriveDeviationFlag } from '@/lib/deviations/home-summary'

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
/** 1 DS × 12h and 1 NS × 12h every day. */
const LINE: Record<string, unknown> & { request_type: string; start_date: string; end_date: null; hours_per_day: number } = {
  request_type: 'increase', start_date: '2020-01-01', end_date: null, hours_per_day: 12,
}
for (const d of DOW) { LINE[`${d}_ds_count`] = 1; LINE[`${d}_ns_count`] = 1 }

describe('storeShiftHours — the breakdown', () => {
  it('a missing shift on one date and an extra shift on another do not cancel; an open row is short + no end report', () => {
    const h = storeShiftHours([LINE], [], countedDates('2026-09-14', '2026-09-16'), () => true, [
      // DS: nothing on the 14th, double on the 15th, filed without an end report on the 16th.
      { work_date: '2026-09-15', shift: 'DS', hours_rendered: 12, status: 'present', time_in: '2026-09-13T23:00:00Z', time_out: null },
      { work_date: '2026-09-15', shift: 'day', hours_rendered: '12', status: 'present', time_in: '2026-09-13T23:00:00Z', time_out: null },
      { work_date: '2026-09-16', shift: 'DS', hours_rendered: null, status: 'present', time_in: '2026-09-15T23:00:00Z', time_out: null },
      // NS: 8 of 12 on the 14th, a leave on the 15th and an ended duty on the 16th, both with no hours: short, not a
      // missing end report.
      // A row with no shift belongs to no cell.
      { work_date: '2026-09-15', shift: 'NS', hours_rendered: null, status: 'leave', time_in: '2026-09-15T11:00:00Z', time_out: null },
      { work_date: '2026-09-16', shift: 'NS', hours_rendered: null, status: 'present', time_in: '2026-09-16T11:00:00Z', time_out: '2026-09-16T23:00:00Z' },
      { work_date: '2026-09-14', shift: 'NS', hours_rendered: 8, status: 'present', time_in: '2026-09-13T23:00:00Z', time_out: null },
      { work_date: '2026-09-15', shift: null, hours_rendered: 12, status: 'present', time_in: '2026-09-13T23:00:00Z', time_out: null },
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
    const h = storeShiftHours([], [{ ...LINE, hours_per_day: 8.25, mon_ns_count: 0 }], countedDates('2026-09-14', '2026-09-14'), () => true, [
      { work_date: '2026-09-14', shift: 'DS', hours_rendered: 8.25, status: 'present', time_in: '2026-09-13T23:00:00Z', time_out: null },
    ])
    expect(h.dsGap).toEqual({ noRecordHrs: 0, shortHrs: 0, noEndReportHrs: 0, extraHrs: 0 })
    expect(deriveDeviationFlag([h]).hasDeviation).toBe(false)
  })
})
