import { describe, it, expect } from 'vitest'
import { parseTimeToHours, fmtClockHour, addHoursToTime, dutyWindowError, isDutyWindowDbError, DUTY_WINDOW_MAX_MESSAGE } from '../duty-utils'
import {
  expectedShiftWindows, idofRowsForShift, activeIdofForShift, idofRatesForShift,
  driftForShift, isDutyIdofDrift, shiftHasPost, collectDriftingStores, driftSummary, type DutyWindowInput,
} from '../duty-utils'
import type { IdofEntry } from '@/types/master-lists'

describe('parseTimeToHours', () => {
  it('parses HH:MM:SS and HH:MM', () => {
    expect(parseTimeToHours('07:00:00')).toBe(7)
    expect(parseTimeToHours('07:30')).toBe(7.5)
  })
  it('returns null for blank', () => {
    expect(parseTimeToHours(null)).toBeNull()
    expect(parseTimeToHours('')).toBeNull()
  })
})

describe('fmtClockHour', () => {
  it('formats whole + half hours and wraps past 24', () => {
    expect(fmtClockHour(7)).toBe('7AM')
    expect(fmtClockHour(19)).toBe('7PM')
    expect(fmtClockHour(31)).toBe('7AM')   // wraps mod 24
    expect(fmtClockHour(7.5)).toBe('7:30AM')
    expect(fmtClockHour(0)).toBe('12AM')
    expect(fmtClockHour(12)).toBe('12PM')
  })
})

describe('addHoursToTime', () => {
  it('adds hours and wraps past midnight', () => {
    expect(addHoursToTime('06:00:00', 12)).toBe('18:00:00')
    expect(addHoursToTime('18:00:00', 12)).toBe('06:00:00')
    expect(addHoursToTime('07:30:00', 10.5)).toBe('18:00:00')
  })
})

// Catches: an editor/server action accepting 06:00 -> 06:00 (24 h) or a 13 h overnight window, which the Shift Count page then
// shows as "24 Hrs" (owner rule 2026-12-04).
describe('dutyWindowError', () => {
  it('rejects start = end and anything over 12 h, including overnight wraps', () => {
    expect(dutyWindowError('06:00', '06:00')).toBe(DUTY_WINDOW_MAX_MESSAGE)
    expect(dutyWindowError('06:00:00', '06:00:00')).toBe('A shift can be at most 12 hours')
    expect(dutyWindowError('18:00', '07:00')).toBe(DUTY_WINDOW_MAX_MESSAGE)
    expect(dutyWindowError('06:00', '18:01')).toBe(DUTY_WINDOW_MAX_MESSAGE)
    // 24:00 is a legal Postgres time: 24:00 -> 00:00 wraps to zero length and must not pass as "not 24 h".
    expect(dutyWindowError('24:00', '00:00')).toBe(DUTY_WINDOW_MAX_MESSAGE)
    // Seconds count, as in the DB CHECK: 12 h and 1 s is over the cap, 30 s is under one minute.
    expect(dutyWindowError('06:00:00', '18:00:01')).toBe(DUTY_WINDOW_MAX_MESSAGE)
    expect(dutyWindowError('06:00:00', '06:00:30')).toBe(DUTY_WINDOW_MAX_MESSAGE)
  })
  it('accepts up to exactly 12 h, overnight included, and a blank window', () => {
    expect(dutyWindowError('06:00', '18:00')).toBeNull()
    expect(dutyWindowError('18:00', '06:00')).toBeNull()
    expect(dutyWindowError('06:00:00', '18:00:00')).toBeNull()
    expect(dutyWindowError('20:00', '06:00')).toBeNull()
    expect(dutyWindowError(null, null)).toBeNull()
    expect(dutyWindowError('06:00', null)).toBeNull()
    expect(dutyWindowError('', '')).toBeNull()
  })
})

// Catches: the DB's check error reaching the user as a raw/redacted failure instead of the one friendly message.
describe('isDutyWindowDbError', () => {
  it('recognises the table constraint and the RPC raise, nothing else', () => {
    expect(isDutyWindowDbError({ code: '23514', message: 'new row for relation "detachments" violates check constraint "detachments_duty_ns_window_max_12h"' })).toBe(true)
    expect(isDutyWindowDbError({ code: '23514', message: DUTY_WINDOW_MAX_MESSAGE })).toBe(true)
    expect(isDutyWindowDbError({ code: '23514', message: 'violates check constraint "some_other_chk"' })).toBe(false)
    expect(isDutyWindowDbError({ code: '42501', message: DUTY_WINDOW_MAX_MESSAGE })).toBe(false)
    expect(isDutyWindowDbError(null)).toBe(false)
  })
})

// minimal IDOF row factory: permanent increase contributing to a shift
function idof(over: Partial<IdofEntry>): IdofEntry {
  return {
    id: 'x', detachment_id: 'd', request_type: 'increase', post_type: 'permanent',
    start_date: null, end_date: null, hours_per_day: 12, idof_number: null,
    mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0,
    fri_ds_count: 0, sat_ds_count: 0, sun_ds_count: 0,
    mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0,
    fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
    ...over,
  } as unknown as IdofEntry
}
const noTimes: DutyWindowInput = {
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
}
const dsIdof = idof({ mon_ds_count: 1, sun_ds_count: 1, hours_per_day: 12 })
const nsIdof = idof({ mon_ns_count: 1, sun_ns_count: 1, hours_per_day: 12 })

describe('expectedShiftWindows', () => {
  it('regression: no explicit times → matches old Sound-off ranges', () => {
    const w = expectedShiftWindows(noTimes, [dsIdof, nsIdof])
    expect(w.ds.rangeLabel).toBe('7AM-7PM')
    expect(w.ds.source).toBe('derived')
    expect(w.ds.hours).toBe(12)
    expect(w.ns.rangeLabel).toBe('7PM-7AM')   // NS starts when DS ends
    expect(w.ns.source).toBe('derived')
  })
  it('explicit DS window wins; idofHours preserved for drift', () => {
    const det: DutyWindowInput = { ...noTimes, duty_ds_start: '07:00:00', duty_ds_end: '17:00:00' }
    const w = expectedShiftWindows(det, [dsIdof])   // window 10h, idof 12h
    expect(w.ds.source).toBe('explicit')
    expect(w.ds.hours).toBe(10)
    expect(w.ds.idofHours).toBe(12)
    expect(w.ds.rangeLabel).toBe('7AM-5PM')
  })
  it('explicit DS + derived NS chains NS start off DS end', () => {
    const det: DutyWindowInput = { ...noTimes, duty_ds_start: '06:00:00', duty_ds_end: '14:00:00' }
    const w = expectedShiftWindows(det, [dsIdof, nsIdof])
    expect(w.ns.source).toBe('derived')
    expect(w.ns.rangeLabel).toBe('2PM-2AM')   // 14:00 + 12h
  })
  it('no contributing IDOF → idofHours null, derived hours default 12', () => {
    const w = expectedShiftWindows(noTimes, [])
    expect(w.ds.idofHours).toBeNull()
    expect(w.ds.hours).toBe(12)
    expect(driftForShift(w.ds)).toBe(false)
  })
})

describe('driftForShift / isDutyIdofDrift', () => {
  it('drifts only when explicit window ≠ real IDOF hours', () => {
    const det: DutyWindowInput = { ...noTimes, duty_ds_start: '07:00:00', duty_ds_end: '17:00:00' }
    expect(driftForShift(expectedShiftWindows(det, [dsIdof]).ds)).toBe(true)   // 10 ≠ 12
    const match: DutyWindowInput = { ...noTimes, duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' }
    expect(driftForShift(expectedShiftWindows(match, [dsIdof]).ds)).toBe(false) // 12 === 12
  })
  it('derived shift never drifts', () => {
    expect(driftForShift(expectedShiftWindows(noTimes, [dsIdof]).ds)).toBe(false)
  })
  it('isDutyIdofDrift primitive', () => {
    expect(isDutyIdofDrift('explicit', 10, [12])).toBe(true)
    expect(isDutyIdofDrift('explicit', 12, [12])).toBe(false)
    expect(isDutyIdofDrift('explicit', 10, [])).toBe(false)
    expect(isDutyIdofDrift('derived', 10, [12])).toBe(false)
    expect(isDutyIdofDrift('explicit', 12, [8, 12])).toBe(true)  // mixed rates always drift
    expect(isDutyIdofDrift('explicit', 12, [12, 8])).toBe(true)  // order-independent
  })
})

describe('shiftHasPost (nets the IDOF ledger)', () => {
  const anyDate = '2026-06-22'
  // full-week DS / NS increase + matching decrease, so the week-scan is exercised
  const dsInc = idof({ sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1 })
  const dsDec = idof({ sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1, request_type: 'decrease' })
  const nsInc = idof({ sun_ns_count: 1, mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1 })

  it('true for the shift with a post, false for the other (NS-only store)', () => {
    expect(shiftHasPost([nsInc], 'ns', anyDate)).toBe(true)
    expect(shiftHasPost([nsInc], 'ds', anyDate)).toBe(false)  // phantom DS suppressed
  })
  it('false when there is no IDOF at all (orphan explicit window has no post)', () => {
    expect(shiftHasPost([], 'ds', anyDate)).toBe(false)
  })
  it('regression (McDo Lagro): DS increase fully cancelled by a later decrease → no DS post', () => {
    const ledger = [dsInc, nsInc, dsDec]
    expect(shiftHasPost(ledger, 'ds', anyDate)).toBe(false)  // DS netted to 0 — was wrongly shown before
    expect(shiftHasPost(ledger, 'ns', anyDate)).toBe(true)   // NS still authorized
  })
  it('true when a decrease only partially reduces the post', () => {
    const dsInc2 = idof({ sun_ds_count: 2, mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: 2 })
    expect(shiftHasPost([dsInc2, dsDec], 'ds', anyDate)).toBe(true)  // net 2 − 1 = 1
  })
})

describe('idofRowsForShift / activeIdofForShift', () => {
  it('returns only permanent-increase rows contributing to the shift, date-scoped', () => {
    const expired = idof({ mon_ds_count: 1, end_date: '2020-01-01' })
    const decrease = idof({ mon_ds_count: 1, request_type: 'decrease' })
    const rows = idofRowsForShift([dsIdof, expired, decrease, nsIdof], 'ds', '2026-06-20')
    expect(rows).toHaveLength(1)
    expect(activeIdofForShift([dsIdof, nsIdof], 'ds')?.id).toBe('x')
    expect(activeIdofForShift([nsIdof], 'ds')).toBeNull()
  })
})

describe('collectDriftingStores', () => {
  const driftDet = { id: 'A', name: 'Drift Store', ...noTimes, duty_ds_start: '07:00:00', duty_ds_end: '17:00:00' } // 10h window
  const matchDet = { id: 'B', name: 'Match Store', ...noTimes, duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' } // 12h window == idof
  const idofsByDet = new Map<string, IdofEntry[]>([['A', [dsIdof]], ['B', [dsIdof]]]) // dsIdof = 12h

  it('returns only the shifts that drift, with write-back fields', () => {
    const res = collectDriftingStores([driftDet, matchDet], idofsByDet)
    expect(res).toHaveLength(1)
    expect(res[0]).toMatchObject({
      detachmentId: 'A', name: 'Drift Store', shift: 'ds',
      windowStart: '07:00:00', windowHours: 10, idofHours: 12,
      idofRates: [12], canReshapeWindow: true,
    })
    expect(res[0].idofRows).toHaveLength(1)
    expect(res[0].idofRows[0]).toMatchObject({ currentHours: 12 })
  })

  it('honours the shifts option (Planet Sports is DS-only)', () => {
    const nsDrift = { id: 'C', name: 'NS Store', ...noTimes, duty_ns_start: '19:00:00', duty_ns_end: '05:00:00' } // 10h NS window
    const m = new Map<string, IdofEntry[]>([['C', [nsIdof]]]) // nsIdof = 12h
    expect(collectDriftingStores([nsDrift], m)).toHaveLength(1)                    // both shifts → NS drift found
    expect(collectDriftingStores([nsDrift], m)[0]).toMatchObject({ shift: 'ns', windowStart: '19:00:00' }) // NS start, not DS
    expect(collectDriftingStores([nsDrift], m, { shifts: ['ds'] })).toHaveLength(0) // DS-only → ignored
  })

  it('ignores derived (no explicit time) shifts', () => {
    const m = new Map<string, IdofEntry[]>([['D', [dsIdof]]])
    expect(collectDriftingStores([{ id: 'D', name: 'Derived', ...noTimes }], m)).toEqual([])
  })
})

describe('driftSummary', () => {
  const win10: DutyWindowInput = { ...noTimes, duty_ds_start: '06:00:00', duty_ds_end: '16:00:00' } // 10h explicit DS
  const win12: DutyWindowInput = { ...noTimes, duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' } // 12h explicit DS

  it('flags drift when an explicit window disagrees with the IDOF hours', () => {
    expect(driftSummary(win10, [dsIdof])).toEqual({ comparable: true, anyDrift: true, inSync: false }) // 10 != 12
  })
  it('is in sync when an explicit window matches the IDOF hours', () => {
    expect(driftSummary(win12, [dsIdof])).toEqual({ comparable: true, anyDrift: false, inSync: true }) // 12 === 12
  })
  it('flags drift for a mixed-rate shift even when the window equals one rate', () => {
    const ds8 = idof({ mon_ds_count: 1, sun_ds_count: 1, hours_per_day: 8 })
    // explicit 12h window; IDOF rows at 12h AND 8h → one window can't match both
    expect(driftSummary(win12, [dsIdof, ds8])).toEqual({ comparable: true, anyDrift: true, inSync: false })
  })
  it('is not comparable when the window is derived (no explicit times)', () => {
    expect(driftSummary(noTimes, [dsIdof])).toEqual({ comparable: false, anyDrift: false, inSync: false })
  })
  it('is not comparable when an explicit window has no contributing IDOF', () => {
    expect(driftSummary(win10, [])).toEqual({ comparable: false, anyDrift: false, inSync: false })
  })
})

describe('idofRatesForShift', () => {
  it('returns one rate for a single contributing row', () => {
    expect(idofRatesForShift([dsIdof], 'ds')).toEqual([12])
  })
  it('dedupes equal rates and excludes the other shift', () => {
    const dsIdof2 = idof({ mon_ds_count: 1, sun_ds_count: 1, hours_per_day: 12 })
    expect(idofRatesForShift([dsIdof, dsIdof2, nsIdof], 'ds')).toEqual([12])
  })
  it('returns the distinct set sorted ascending for mixed rates', () => {
    const ds8 = idof({ mon_ds_count: 1, sun_ds_count: 1, hours_per_day: 8 })
    expect(idofRatesForShift([dsIdof, ds8], 'ds')).toEqual([8, 12])
  })
  it('coerces null/0 hours_per_day to 12', () => {
    const dsNull = idof({ mon_ds_count: 1, sun_ds_count: 1, hours_per_day: null as unknown as number })
    expect(idofRatesForShift([dsNull], 'ds')).toEqual([12])
  })
  it('is empty when no row contributes to the shift', () => {
    expect(idofRatesForShift([nsIdof], 'ds')).toEqual([])
  })
})
