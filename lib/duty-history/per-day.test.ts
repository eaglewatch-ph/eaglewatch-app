import { describe, it, expect } from 'vitest'
import { buildPerDay, unfiledDaysOff, type DtrDayRow } from './per-day'
import type { LeaveMovement } from '@/lib/movements/leave-window'

// The Duty History heatmap's leave overlay. The window rule itself is tested
// in lib/movements/leave-window.test.ts — these cases are about which DATES
// this module decides to ask about, which is where the tab's bug was: it only
// ever asked about dates that already had a dtr_entries row, and 97.4% of real
// leave guard-days have none.

const YEAR_START = '2026-01-01'
const YEAR_END = '2026-12-31'

/** Every duty date at a site that has been filing all along. */
const filing = (...dates: string[]) => new Map<string, string | null>(dates.map((d) => [d, '2025-01-01']))

function build(over: {
  dtrRows?: DtrDayRow[]
  leaveMovements?: LeaveMovement[]
  dutyDates?: string[]
  filingStarts?: Map<string, string | null>
  firstIso?: string
  throughIso?: string
}) {
  return buildPerDay({
    dtrRows: over.dtrRows ?? [],
    leaveMovements: over.leaveMovements ?? [],
    dutyDates: over.dutyDates ?? [],
    filingStarts: over.filingStarts ?? filing(...(over.dutyDates ?? [])),
    firstIso: over.firstIso ?? YEAR_START,
    throughIso: over.throughIso ?? YEAR_END,
  })
}

const present = (work_date: string): DtrDayRow => ({ work_date, status: 'present', is_undertime: false })

describe('buildPerDay — the DTR rows on their own', () => {
  it('maps a plain present row to on_time', () => {
    expect(build({ dtrRows: [present('2026-03-02')] })).toEqual([
      { date: '2026-03-02', status: 'on_time' },
    ])
  })

  it('maps is_undertime to undertime, and day_off to day_off', () => {
    const rows: DtrDayRow[] = [
      { work_date: '2026-03-02', status: 'present', is_undertime: true },
      { work_date: '2026-03-03', status: 'day_off', is_undertime: false },
    ]
    expect(build({ dtrRows: rows }).map((d) => d.status)).toEqual(['undertime', 'day_off'])
  })

  it('maps an absent row to absent, not to on_time', () => {
    // THE REGRESSION: `absent` had no arm, so it fell through the chain to
    // `on_time` and painted the cell green — a guard marked absent read as a
    // normal day of duty. Reachable from the DMC edit modal, and written by
    // upsert_dtr_from_dar for AWOL / SUSP / UI / RTB.
    expect(build({ dtrRows: [{ work_date: '2026-03-02', status: 'absent', is_undertime: false }] })).toEqual([
      { date: '2026-03-02', status: 'absent' },
    ])
  })

  it('keeps absent even when the row also carries is_undertime', () => {
    // Status outranks the flag: no duty was rendered, so there is no undertime.
    expect(build({ dtrRows: [{ work_date: '2026-03-02', status: 'absent', is_undertime: true }] })[0]!.status)
      .toBe('absent')
  })

  it('emits nothing at all when the guard has no rows and no leave', () => {
    expect(build({})).toEqual([])
  })
})

describe('buildPerDay — the leave overlay', () => {
  const leave: LeaveMovement = { effective_date: '2026-03-10', expected_return: '2026-03-15' }

  it('manufactures a leave day for every gap the window covers', () => {
    // THE REGRESSION: no dtr rows at all, which is the shape 97.4% of real
    // leave guard-days have. Before the fix this returned [].
    const out = build({ leaveMovements: [leave] })
    expect(out).toEqual([
      { date: '2026-03-10', status: 'leave' },
      { date: '2026-03-11', status: 'leave' },
      { date: '2026-03-12', status: 'leave' },
      { date: '2026-03-13', status: 'leave' },
      { date: '2026-03-14', status: 'leave' },
    ])
  })

  it('is half-open: covers effective_date, excludes expected_return', () => {
    const dates = build({ leaveMovements: [leave] }).map((d) => d.date)
    expect(dates).toContain('2026-03-10')
    expect(dates).not.toContain('2026-03-15')
  })

  it('retags a day_off row inside the window as leave, matching the matview', () => {
    // v_dtr_consecutive_streaks excludes a day_off row falling inside a leave
    // window from off-streaks — it reads as leave there, so it must here too.
    const rows: DtrDayRow[] = [{ work_date: '2026-03-11', status: 'day_off', is_undertime: false }]
    const out = build({ dtrRows: rows, leaveMovements: [leave] })
    expect(out.find((d) => d.date === '2026-03-11')).toEqual({ date: '2026-03-11', status: 'leave' })
    // and it is not double-counted as both a dtr row and a manufactured day
    expect(out.filter((d) => d.date === '2026-03-11')).toHaveLength(1)
  })

  it('retags an absent row inside the window as leave, and the absence does not end it', () => {
    // Only a `present` row closes a leave window (leaveWindowEnd takes the
    // first duty day), so an absence filed mid-leave is a filing artefact —
    // the acknowledged leave is the truth, and the days after it stay leave.
    const rows: DtrDayRow[] = [{ work_date: '2026-03-11', status: 'absent', is_undertime: false }]
    const out = build({ dtrRows: rows, leaveMovements: [leave] })
    expect(out.find((d) => d.date === '2026-03-11')).toEqual({ date: '2026-03-11', status: 'leave' })
    expect(out.map((d) => d.status)).toEqual(['leave', 'leave', 'leave', 'leave', 'leave'])
  })

  it('leaves an absent row OUTSIDE the window as absent', () => {
    const rows: DtrDayRow[] = [{ work_date: '2026-03-20', status: 'absent', is_undertime: false }]
    const out = build({ dtrRows: rows, leaveMovements: [leave] })
    expect(out.find((d) => d.date === '2026-03-20')).toEqual({ date: '2026-03-20', status: 'absent' })
  })

  it('never hides a day the guard actually worked', () => {
    // Filing duty is what closes an open-ended window, so a present row can
    // never be swallowed by the overlay.
    const openLeave: LeaveMovement = { effective_date: '2026-03-10', expected_return: null }
    const out = build({
      dtrRows: [present('2026-03-12')],
      leaveMovements: [openLeave],
      dutyDates: ['2026-03-12'],
    })
    expect(out).toEqual([
      { date: '2026-03-10', status: 'leave' },
      { date: '2026-03-11', status: 'leave' },
      { date: '2026-03-12', status: 'on_time' },
    ])
  })

  it('stops an open-ended leave at throughIso instead of painting the year', () => {
    // An open-ended leave with no duty day since has a null window end. The
    // caller passes min(end of year, today); without it the overlay would run
    // to 2026-12-31.
    const openLeave: LeaveMovement = { effective_date: '2026-03-10', expected_return: null }
    const out = build({ leaveMovements: [openLeave], throughIso: '2026-03-13' })
    expect(out.map((d) => d.date)).toEqual([
      '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13',
    ])
  })

  it('clips a leave that started in a previous year to the year being viewed', () => {
    const spanning: LeaveMovement = { effective_date: '2025-12-28', expected_return: '2026-01-04' }
    const out = build({ leaveMovements: [spanning] })
    expect(out.map((d) => d.date)).toEqual([
      '2026-01-01', '2026-01-02', '2026-01-03',
    ])
  })

  it('crosses a month boundary without dropping a day', () => {
    const acrossMonths: LeaveMovement = { effective_date: '2026-01-30', expected_return: '2026-02-02' }
    expect(build({ leaveMovements: [acrossMonths] }).map((d) => d.date)).toEqual([
      '2026-01-30', '2026-01-31', '2026-02-01',
    ])
  })

  it('returns days in ascending date order with the overlay merged in', () => {
    const out = build({
      dtrRows: [present('2026-03-08'), present('2026-03-20')],
      leaveMovements: [leave],
      dutyDates: ['2026-03-08', '2026-03-20'],
    })
    const dates = out.map((d) => d.date)
    expect(dates).toEqual([...dates].sort())
    expect(dates[0]).toBe('2026-03-08')
    expect(dates[dates.length - 1]).toBe('2026-03-20')
  })

  it('produces no leave days when the guard has no acknowledged leave', () => {
    expect(build({ dtrRows: [present('2026-03-11')] }).every((d) => d.status !== 'leave')).toBe(true)
  })

  // Failure caught: the blank day of a transfer to a site that was not filing yet painted as a day off.
  it('makes an unfiled day off only once the site of the next duty is filing', () => {
    const dutyDates = ['2026-12-08', '2026-12-10']
    const unfiled = (start: string) =>
      build({ dtrRows: dutyDates.map(present), dutyDates, filingStarts: new Map([['2026-12-10', start]]) })
        .filter((d) => d.status === 'unfiled_off')
        .map((d) => d.date)
    expect(unfiled('2026-12-10')).toEqual([])
    expect(unfiled('2026-01-01')).toEqual(['2026-12-09'])
  })
})

describe('unfiledDaysOff', () => {
  const none = () => false

  // Failure caught: a long break painted as a string of days off, or a 6-day gap dropped.
  it('names the blank days of a 6-day gap and nothing in a 7-day one', () => {
    expect(unfiledDaysOff(['2026-03-01', '2026-03-08'], new Set(['2026-03-01', '2026-03-08']), none, filing('2026-03-08')))
      .toEqual(['2026-03-02', '2026-03-03', '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07'])
    expect(unfiledDaysOff(['2026-03-01', '2026-03-09'], new Set(['2026-03-01', '2026-03-09']), none, filing('2026-03-09'))).toEqual([])
  })

  // Failure caught: a day with a row the viewer cannot see (another site, any status), or a leave day, called an unfiled day off.
  it('leaves out any date that has a dtr row or is on leave', () => {
    const rows = new Set(['2026-03-01', '2026-03-02', '2026-03-05'])
    expect(unfiledDaysOff(['2026-03-01', '2026-03-05'], rows, (d) => d === '2026-03-03', filing('2026-03-05'))).toEqual(['2026-03-04'])
  })

  // Failure caught: the days since the last duty (or before the first) shown as days off.
  it('never reaches before the first duty or past the last one', () => {
    expect(unfiledDaysOff(['2026-03-10'], new Set(['2026-03-10']), none, filing('2026-03-10'))).toEqual([])
    expect(unfiledDaysOff([], new Set(), none, filing())).toEqual([])
  })

  // Failure caught: a guard moved to a site that was not filing yet given a day off (the SQL answers `unknown` there).
  it('leaves out a blank day before the filing start of the next duty site, or when it has none', () => {
    const duties = ['2026-12-08', '2026-12-10']
    const listed = (start: string | null) =>
      unfiledDaysOff(duties, new Set(duties), none, new Map([['2026-12-08', null], ['2026-12-10', start]]))
    expect(listed('2026-12-10')).toEqual([])
    expect(listed(null)).toEqual([])
    expect(listed('2026-12-09')).toEqual(['2026-12-09'])
  })

  // Failure caught: the whole gap kept or dropped as one when the site started filing part-way through it.
  it('keeps only the days of a gap on or after the filing start', () => {
    const duties = ['2026-12-01', '2026-12-06']
    expect(unfiledDaysOff(duties, new Set(duties), none, new Map([['2026-12-06', '2026-12-04']])))
      .toEqual(['2026-12-04', '2026-12-05'])
  })
})
