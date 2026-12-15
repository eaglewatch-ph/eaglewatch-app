import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { storeShiftTimes, storeDutyOnDate, type DutyDetachment } from '@/lib/dmc/store-duty-info'
import { formatShiftTimes } from '@/lib/dmc/shift-times-label'

// Synthetic McDonald's-style store. 2026-10-05 is a Monday.
const DATE = '2026-10-05'
const det: DutyDetachment = {
  id: 'det-1', status: 'operational', start_date: null, ds_count: 0, ns_count: 0,
  duty_ds_start: '07:00:00', duty_ds_end: '19:00:00', duty_ns_start: '19:00:00', duty_ns_end: '07:00:00', shift_cutoff_time: '07:00:00',
}
const idof = (over: Record<string, unknown> = {}) => {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  return {
    id: 'i', detachment_id: 'det-1', request_type: 'increase', post_type: 'permanent', start_date: '2026-01-01', end_date: null,
    hours_per_day: 12,
    ...Object.fromEntries(days.flatMap((d) => [[`${d}_ds_count`, 0], [`${d}_ns_count`, 0]])),
    ...over,
  } as unknown as IdofEntry
}
const allDays = (ds: number, ns: number) => {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  return Object.fromEntries(days.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]]))
}

describe('store shift label', () => {
  it('shows a window only for a shift with a post: an NS-only store gets no phantom Day Shift (expectedShiftWindows fabricates one)', () => {
    const times = storeShiftTimes(det, [idof(allDays(0, 1))], DATE)
    expect(times).toEqual({ ds: null, ns: '7PM-7AM' })
    expect(formatShiftTimes(times)).toBe('NS 7PM-7AM')
  })

  it('a store with both shifts reads "DS 7AM-7PM · NS 7PM-7AM"; none -> no label', () => {
    expect(formatShiftTimes(storeShiftTimes(det, [idof(allDays(1, 1))], DATE))).toBe('DS 7AM-7PM · NS 7PM-7AM')
    expect(formatShiftTimes(storeShiftTimes(det, [], DATE))).toBeNull()
  })
})

describe('authorised manhours', () => {
  it('counts through the IDOF ledger: 2 DS x 12h + 1 NS x 12h = 36 manhours', () => {
    const d = storeDutyOnDate(det, [idof(allDays(2, 1))], DATE)
    expect(d.manhoursText).toBe('2 DS × 12h + 1 NS × 12h = 36 manhours')
    expect(d.ds).toMatchObject({ range: '7AM-7PM', count: 2 })
  })

  it('a store with no permanent IDOF uses its saved count (never a raw column read on a covered store): 1 DS only', () => {
    const d = storeDutyOnDate({ ...det, ds_count: 1, ns_count: 0 }, [], DATE)
    expect(d.manhoursText).toBe('1 DS × 12h = 12 manhours')
    expect(d.ns).toBeNull()
  })

  it('a store a permanent IDOF decides ignores its stale saved count', () => {
    const d = storeDutyOnDate({ ...det, ds_count: 5, ns_count: 5 }, [idof(allDays(1, 0))], DATE)
    expect(d.manhoursText).toBe('1 DS × 12h = 12 manhours')
  })

  it('uses the ledger line\'s own hours, not the window: a 10h post under a 12h window is 10 manhours, never 12', () => {
    const d = storeDutyOnDate(det, [idof({ ...allDays(1, 0), hours_per_day: 10 })], DATE)
    expect(d.manhoursTotal).toBe(10)
    expect(d.manhoursText).toBe('1 DS (10h) = 10 manhours')
  })

  it('two DS posts at different rates are summed per line, not multiplied by one window length', () => {
    const d = storeDutyOnDate(det, [idof({ id: 'a', ...allDays(1, 0), hours_per_day: 12 }), idof({ id: 'b', ...allDays(1, 0), hours_per_day: 8 })], DATE)
    expect(d.manhoursTotal).toBe(20)
    expect(d.manhoursText).toBe('2 DS (20h) = 20 manhours')
  })

  it('weights a temporary reduction by its own hours: two 8h posts, one 8h temporary decrease under a 12h window = 8 manhours (not 16 - 12)', () => {
    const d = storeDutyOnDate(det, [
      idof({ id: 'a', ...allDays(1, 0), hours_per_day: 8 }), idof({ id: 'b', ...allDays(1, 0), hours_per_day: 8 }),
      idof({ id: 't', post_type: 'temporary', request_type: 'decrease', ...allDays(1, 0), hours_per_day: 8 }),
    ], DATE)
    expect(d.manhoursTotal).toBe(8)
    expect(d.ds).toMatchObject({ count: 1 })
  })

  it('a zero net headcount keeps its ledger hours: a 12h increase and an 8h decrease = 4 manhours, no duty row', () => {
    const d = storeDutyOnDate(det, [
      idof({ id: 'a', ...allDays(1, 0), hours_per_day: 12 }),
      idof({ id: 'b', request_type: 'decrease', ...allDays(1, 0), hours_per_day: 8 }),
    ], DATE)
    expect(d.ds).toBeNull()
    expect(d.manhoursTotal).toBe(4)
    expect(d.manhoursText).toBe('0 DS (4h) = 4 manhours')
  })

  it('a saved-count store prices its temporary line at the line\'s own hours: 1 saved DS under a 12h window + an 8h temporary DS = 20 manhours (not 2 x 12)', () => {
    const d = storeDutyOnDate({ ...det, ds_count: 1, ns_count: 0 }, [
      idof({ id: 't', post_type: 'temporary', ...allDays(1, 0), hours_per_day: 8 }),
    ], DATE)
    expect(d.manhoursTotal).toBe(20)
    expect(d.ds).toMatchObject({ count: 2, manhours: 20 })
  })

  it('a saved-count store: an 8h temporary decrease takes 8h off the 12h baseline, and never drops below 0', () => {
    const idofs = [idof({ id: 't', post_type: 'temporary', request_type: 'decrease', ...allDays(1, 0), hours_per_day: 8 })]
    expect(storeDutyOnDate({ ...det, ds_count: 2, ns_count: 0 }, idofs, DATE).manhoursTotal).toBe(16)
    expect(storeDutyOnDate({ ...det, ds_count: 1, ns_count: 0 }, idofs, DATE).manhoursTotal).toBe(4)
  })
})
