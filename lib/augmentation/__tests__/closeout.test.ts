import { describe, it, expect } from 'vitest'
import { compareCloseout, dtrShiftMatchesReportShift, type DtrPresentRow } from '../closeout'

const planned = ['2026-07-20', '2026-07-21', '2026-07-22']

/** Full 12h day-shift row, correct shift, no shortfall — the baseline "good"
 *  row every other case perturbs one field of. */
const fullDay = (workDate: string, overrides: Partial<DtrPresentRow> = {}): DtrPresentRow => ({
  workDate,
  shift: 'DS',
  hoursRendered: 12,
  ...overrides,
})

describe('dtrShiftMatchesReportShift', () => {
  it('matches day <-> DS/day (case-insensitive), never night/NS', () => {
    expect(dtrShiftMatchesReportShift('DS', 'day')).toBe(true)
    expect(dtrShiftMatchesReportShift('ds', 'day')).toBe(true)
    expect(dtrShiftMatchesReportShift('day', 'day')).toBe(true)
    expect(dtrShiftMatchesReportShift('NS', 'day')).toBe(false)
    expect(dtrShiftMatchesReportShift('night', 'day')).toBe(false)
  })
  it('matches night <-> NS/night (case-insensitive), never day/DS', () => {
    expect(dtrShiftMatchesReportShift('NS', 'night')).toBe(true)
    expect(dtrShiftMatchesReportShift('ns', 'night')).toBe(true)
    expect(dtrShiftMatchesReportShift('night', 'night')).toBe(true)
    expect(dtrShiftMatchesReportShift('DS', 'night')).toBe(false)
  })
  it('null/undefined shift never matches', () => {
    expect(dtrShiftMatchesReportShift(null, 'day')).toBe(false)
    expect(dtrShiftMatchesReportShift(undefined, 'night')).toBe(false)
  })
})

describe('compareCloseout', () => {
  it('all planned days present, correct shift, full hours -> full match', () => {
    const rows = planned.map((d) => fullDay(d))
    const r = compareCloseout(planned, rows, 'day', 12)
    expect(r.matched).toEqual(planned)
    expect(r.missed).toEqual([])
    expect(r.partial).toEqual([])
    expect(r.extra).toEqual([])
    expect(r.matchedCount).toBe(3)
    expect(r.isExactMatch).toBe(true)
  })

  it('zero DTR rows -> every planned day missed, nothing matched', () => {
    const r = compareCloseout(planned, [], 'day', 12)
    expect(r.missed).toEqual(planned)
    expect(r.matched).toEqual([])
    expect(r.matchedCount).toBe(0)
    expect(r.plannedCount).toBe(3)
    expect(r.isExactMatch).toBe(false)
  })

  // ── MUTATION CHECK: the exact scenario the old date-only matcher (guard +
  // detachment + date + status='present' — no shift, no hours) got wrong.
  // A guard's regular DAY-shift row at the same site, on the same date, for
  // a NIGHT augmentation report. Old logic: matched (bug). New logic: missed.
  it('wrong-shift row does NOT match a night report (regression: old date-only matcher counted this)', () => {
    const rows = [fullDay('2026-07-20', { shift: 'DS' })] // day-shift row
    const r = compareCloseout(['2026-07-20'], rows, 'night', 12) // night report
    expect(r.matched).toEqual([])
    expect(r.missed).toEqual(['2026-07-20'])
    expect(r.partial).toEqual([])
    expect(r.isExactMatch).toBe(false)
  })

  it('wrong-shift row does not match a day report either (symmetry)', () => {
    const rows = [fullDay('2026-07-20', { shift: 'NS' })]
    const r = compareCloseout(['2026-07-20'], rows, 'day', 12)
    expect(r.matched).toEqual([])
    expect(r.missed).toEqual(['2026-07-20'])
  })

  // ── MUTATION CHECK: an open/unfinished DAR-sourced row (hours_rendered
  // NULL, e.g. no time_out yet) — prod carries ~1,575 such 'present' rows.
  // Old logic counted any status='present' row as matched regardless of
  // hours; new logic must not.
  it('present row with hours_rendered NULL does NOT match (open/unfinished shift)', () => {
    const rows = [fullDay('2026-07-20', { hoursRendered: null })]
    const r = compareCloseout(['2026-07-20'], rows, 'day', 12)
    expect(r.matched).toEqual([])
    expect(r.missed).toEqual(['2026-07-20'])
    expect(r.partial).toEqual([])
  })

  it('short hours (correct shift, hours_rendered < planned) -> PARTIAL, not matched or missed', () => {
    const rows = [fullDay('2026-07-20', { hoursRendered: 6 })]
    const r = compareCloseout(['2026-07-20'], rows, 'day', 12)
    expect(r.matched).toEqual([])
    expect(r.missed).toEqual([])
    expect(r.partial).toEqual([{ date: '2026-07-20', renderedHours: 6, plannedHours: 12 }])
    expect(r.matchedCount).toBe(0)
    expect(r.isExactMatch).toBe(false)
  })

  it('hours_rendered exactly equal to planned hours counts as a full match (not partial)', () => {
    const rows = [fullDay('2026-07-20', { hoursRendered: 12 })]
    const r = compareCloseout(['2026-07-20'], rows, 'day', 12)
    expect(r.matched).toEqual(['2026-07-20'])
    expect(r.partial).toEqual([])
  })

  it('a single partial day among otherwise-full days blocks isExactMatch (autocomplete must refuse this)', () => {
    const rows = [fullDay('2026-07-20'), fullDay('2026-07-21', { hoursRendered: 4 }), fullDay('2026-07-22')]
    const r = compareCloseout(planned, rows, 'day', 12)
    expect(r.matched).toEqual(['2026-07-20', '2026-07-22'])
    expect(r.partial.map((p) => p.date)).toEqual(['2026-07-21'])
    // This is exactly the flag lib/augmentation/autocomplete.ts gates on
    // (`result.comparison.isExactMatch`) before calling
    // complete_augmentation_report — it must stay false here.
    expect(r.isExactMatch).toBe(false)
  })

  it('a single wrong-shift day among otherwise-full days blocks isExactMatch (autocomplete must refuse this)', () => {
    const rows = [fullDay('2026-07-20'), fullDay('2026-07-21', { shift: 'NS' }), fullDay('2026-07-22')]
    const r = compareCloseout(planned, rows, 'day', 12)
    expect(r.matched).toEqual(['2026-07-20', '2026-07-22'])
    expect(r.missed).toEqual(['2026-07-21'])
    expect(r.isExactMatch).toBe(false)
  })

  it('defaults planned hours per caller (closeout-data.ts passes COALESCE(hours,12) itself)', () => {
    const rows = [fullDay('2026-07-20', { hoursRendered: 11 })]
    const r = compareCloseout(['2026-07-20'], rows, 'day', 12)
    expect(r.partial).toEqual([{ date: '2026-07-20', renderedHours: 11, plannedHours: 12 }])
  })
})
