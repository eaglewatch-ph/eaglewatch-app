// One test per row of the board's case table: day 7 AM to 7 PM, night 7 PM to 7 AM, one guard required unless said.
// Each row is a wrong status an SA would act on (a guard chased who is not due, or a gap nobody sees).
import { describe, expect, it } from 'vitest'
import { buildShiftBoard, type BoardRow, type BoardStore, type Finding, type ShiftView } from './shift-board'

const D = '2026-10-06'
const D1 = '2026-10-07'
const D2 = '2026-10-08'
const D3 = '2026-10-09'
const PREV = '2026-10-05'

/** `local` is a PHT wall clock "HH:mm" on `date`. */
const iso = (date: string, local: string) => new Date(`${date}T${local}:00+08:00`).toISOString()

let seq = 0
type Extra = Partial<BoardRow>
const row = (type: BoardRow['type'], guard: string, shift: 'DS' | 'NS' | null, at: string, extra: Extra = {}): BoardRow => ({
  id: `r${++seq}`, guardId: guard, guardName: `Guard ${guard}`, storeId: 's1', type, shift, submittedAt: at,
  hoursRendered: null, filedOnBehalf: false, ...extra,
})
const start = (guard: string, shift: 'DS' | 'NS', at: string, extra: Extra = {}) => row('start', guard, shift, at, extra)
const end = (guard: string, shift: 'DS' | 'NS', at: string, hours = 12, extra: Extra = {}) =>
  row('end', guard, shift, at, { hoursRendered: hours, ...extra })
const dayOff = (guard: string, at: string) => row('day_off', guard, null, at)
const staff = { filedOnBehalf: true }

const store = (over: Partial<BoardStore> & { ds?: number; ns?: number } = {}): BoardStore => {
  const { ds = 1, ns = 1, ...rest } = over
  return {
    id: 's1',
    hours: { DS: { start: '07:00:00', end: '19:00:00' }, NS: { start: '19:00:00', end: '07:00:00' } },
    required: { DS: ds, NS: ns },
    prevRequired: { DS: ds, NS: ns },
    served: true,
    prevServed: true,
    ...rest,
  }
}

function look(viewed: string, now: string, rows: BoardRow[], over: Parameters<typeof store>[0] = {}) {
  const board = buildShiftBoard({ date: viewed, nowMs: Date.parse(now), stores: [store(over)], rows })
  return { ...board.stores.get('s1')!, nextChangeAt: board.nextChangeAt }
}
const kinds = (view: ShiftView) => view.findings.map((f) => f.kind)
const finding = <K extends Finding['kind']>(view: ShiftView, kind: K) =>
  view.findings.find((f): f is Extract<Finding, { kind: K }> => f.kind === kind)
const also = (view: ShiftView) => view.findings.flatMap((f) => (f.kind === 'also' ? [f.status] : []))

describe('shift board', () => {
  it('row 1: a night nobody has filed for is due at 7 PM, not missing, at 3:20 PM', () => {
    const { night } = look(D, iso(D, '15:20'), [], { ds: 0 })
    expect(night.status).toBe('due')
    expect(night.at).toBe(iso(D, '19:00'))
    expect(night.needsAction).toBe(false)
  })

  it('row 2: at 1 AM last night is on duty and running; tonight is due later', () => {
    const { lastNight, night } = look(D, iso(D, '01:00'), [start('A', 'NS', iso(PREV, '18:50'))])
    expect(lastNight).toMatchObject({ status: 'on_duty', running: true })
    expect(night).toMatchObject({ status: 'due', running: false })
  })

  it('row 3: last night is judged by its own required count, not today\'s', () => {
    const { lastNight } = look(D, iso(D, '01:00'), [start('A', 'NS', iso(PREV, '19:00'))], {
      ns: 1, prevRequired: { DS: 1, NS: 2 },
    })
    expect(lastNight).toMatchObject({ status: 'partial_on_duty', have: 1, required: 2, needsAction: true })
  })

  it('row 4: two half duties where two are needed leave one at the end, with each guard\'s own mark', () => {
    const { day } = look(D, iso(D, '20:00'), [
      start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '13:00'), 6),
      start('B', 'DS', iso(D, '13:00')), end('B', 'DS', iso(D, '19:00'), 6),
    ], { ds: 2 })
    expect(day).toMatchObject({ status: 'short_at_end', atEnd: 1, required: 2 })
    expect(finding(day, 'left_early')).toMatchObject({ guard: 'Guard A', minutes: 360 })
    expect(finding(day, 'started_late')).toMatchObject({ guard: 'Guard B', minutes: 360 })
  })

  it('row 5: one of two leaving at 1 PM reads short now, short at the end tonight, and filed two days later', () => {
    const rows = [
      start('A', 'DS', iso(D, '07:00')), start('B', 'DS', iso(D, '07:00')),
      end('B', 'DS', iso(D, '13:00'), 6),
    ]
    const whole = [...rows, end('A', 'DS', iso(D, '19:00'))]
    expect(look(D, iso(D, '15:00'), rows, { ds: 2 }).day).toMatchObject({ status: 'partial_on_duty', have: 1 })
    expect(look(D, iso(D, '20:00'), whole, { ds: 2 }).day.status).toBe('short_at_end')
    const later = look(D, iso(D2, '12:00'), whole, { ds: 2 }).day
    expect(later.status).toBe('completed')
    expect(later.duties.map((d) => d.end?.at)).toEqual([iso(D, '19:00'), iso(D, '13:00')])
  })

  it('row 6: a hand-over with an overlap is completed', () => {
    const { day } = look(D, iso(D1, '12:00'), [
      start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '13:20'), 6),
      start('B', 'DS', iso(D, '13:00')), end('B', 'DS', iso(D, '19:00'), 6),
    ])
    expect(day.status).toBe('completed')
  })

  it('row 7: a gap reads ended early while it lasts and completed once the reliever stayed', () => {
    const first = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '13:00'), 6)]
    expect(look(D, iso(D, '13:20'), first).day.status).toBe('ended_early')
    const whole = [...first, start('B', 'DS', iso(D, '13:40')), end('B', 'DS', iso(D, '19:00'), 6)]
    expect(look(D, iso(D1, '12:00'), whole).day.status).toBe('completed')
  })

  it('row 8: a shortage is not hidden by the open duty\'s filing status', () => {
    const { day } = look(D, iso(D, '19:30'), [start('A', 'DS', iso(D, '07:00'))], { ds: 2 })
    expect(day).toMatchObject({ status: 'short_reported', reported: 1, required: 2 })
    expect(also(day)).toEqual(['end_pending'])
  })

  it('row 9: an open duty is on duty, then End pending for two hours, then No End', () => {
    const rows = [start('A', 'DS', iso(D, '07:00'))]
    expect(look(D, iso(D, '18:59'), rows).day.status).toBe('on_duty')
    expect(look(D, iso(D, '20:30'), rows).day.status).toBe('end_pending')
    expect(look(D, iso(D, '21:01'), rows).day.status).toBe('no_end')
  })

  it('row 10: an End pressed the next evening never makes the day guard cover the night', () => {
    const rows = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D1, '19:02'), 12)]
    const later = look(D, iso(D2, '12:00'), rows)
    expect(later.day.status).toBe('completed')
    expect(finding(later.day, 'end_as_filed')).toMatchObject({ at: iso(D1, '19:02'), hours: 12 })
    expect(later.night.status).toBe('no_start')
    const yesterday = look(D, iso(D1, '20:00'), rows)
    expect(finding(yesterday.day, 'end_filed_late')).toMatchObject({ at: iso(D1, '19:02'), hours: 12 })
    expect(kinds(yesterday.day)).not.toContain('left_early')
    expect(yesterday.night.status).toBe('no_start')
  })

  it('row 11: a 24-hour duty covers the night', () => {
    const rows = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D1, '07:05'), 24)]
    const { day, night } = look(D, iso(D2, '12:00'), rows)
    expect(day.status).toBe('completed')
    expect(night).toMatchObject({ status: 'covered_by_day', needsAction: false })
    // Seen the next day, while the hours are still judged: the End came on time for 24 hours, so it is not "filed late".
    const nextDay = look(D, iso(D1, '12:00'), rows)
    expect(nextDay.day.status).toBe('completed')
    expect(kinds(nextDay.day)).not.toContain('end_filed_late')
    expect(nextDay.night.status).toBe('covered_by_day')
  })

  it('row 12: the same guard\'s day and night duties are two duties', () => {
    const { day, night } = look(D, iso(D1, '12:00'), [
      start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '18:55')),
      start('A', 'NS', iso(D, '19:00')), end('A', 'NS', iso(D1, '07:00')),
    ], { ns: 2 })
    expect(day.status).toBe('completed')
    expect(night).toMatchObject({ status: 'short_reported', reported: 1, required: 2 })
  })

  it('row 13: a staff noon Start and End are one finished duty; a staff Start alone needs staff to file the End', () => {
    const noon = iso(D, '12:00')
    const both = look(D, iso(D1, '12:00'), [start('A', 'DS', noon, staff), end('A', 'DS', noon, 12, staff)]).day
    expect(both.status).toBe('completed')
    expect(both.duties).toHaveLength(1)
    expect(both.duties[0].start).toMatchObject({ at: null, byStaff: true })
    expect(finding(both, 'time_unknown')).toMatchObject({ hours: 12 })
    const alone = look(D, iso(D1, '12:00'), [start('A', 'DS', noon, staff)]).day
    expect(alone.status).toBe('no_end')
    expect(kinds(alone)).toContain('staff_must_end')
  })

  it('row 13: a staff End filed for a noon-stamped Start lands a minute later and is still time not known, never ended early', () => {
    const rows = [start('A', 'DS', iso(D, '12:00'), staff), end('A', 'DS', iso(D, '12:01'), 12, staff)]
    const running = look(D, iso(D, '15:00'), rows).day
    expect(running.status).toBe('ended_time_unknown')
    expect(running.duties[0].end).toMatchObject({ at: null, byStaff: true, claimedHours: 12 })
    const over = look(D, iso(D, '20:00'), rows).day
    expect(over.status).toBe('completed')
    expect(kinds(over)).not.toContain('left_early')
  })

  it('row 14: a staff noon End does not close a night Start; a real End later does', () => {
    const rows = [start('A', 'NS', iso(D, '19:00')), end('A', 'NS', iso(D, '12:00'), 12, staff)]
    const open = look(D, iso(D1, '10:00'), rows).night
    expect(open.status).toBe('no_end')
    expect(finding(open, 'staff_end_unmatched')).toMatchObject({ hours: 12 })
    const closed = look(D, iso(D1, '12:00'), [...rows, end('A', 'NS', iso(D1, '07:00'))]).night
    expect(closed.status).toBe('completed')
    expect(kinds(closed)).not.toContain('staff_end_unmatched')
  })

  it('row 15: a staff noon End during the day shift is time not known, never ended early', () => {
    const rows = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '12:00'), 12, staff)]
    expect(look(D, iso(D, '15:00'), rows).day.status).toBe('ended_time_unknown')
    expect(look(D, iso(D1, '12:00'), rows).day.status).toBe('completed')
  })

  it('row 16: an End with no Start is Start missing, not No Start', () => {
    const { day } = look(D, iso(D1, '12:00'), [end('A', 'DS', iso(D, '19:00'))])
    expect(day).toMatchObject({ status: 'start_missing', reported: 1, needsAction: true })
  })

  it('row 17: a day-off with nobody there needs a reliever', () => {
    const rows = [dayOff('A', iso(D, '06:00'))]
    expect(look(D, iso(D, '15:00'), rows).day.status).toBe('reliever_needed')
    expect(look(D, iso(D1, '12:00'), rows).day.status).toBe('no_reliever')
  })

  it('row 18: a date older than yesterday makes no time claim against today\'s hours', () => {
    const { day } = look(D, iso(D2, '12:00'), [start('A', 'DS', iso(D, '09:00')), end('A', 'DS', iso(D, '13:00'), 4)])
    expect(day.status).toBe('completed')
    expect(kinds(day)).toEqual(['claims'])
  })

  it('row 19: a night Start where no night post exists still shows', () => {
    const { night } = look(D, iso(D, '20:00'), [start('A', 'NS', iso(D, '19:00'))], {
      ns: 0, hours: { DS: { start: '07:00', end: '19:00' }, NS: null },
    })
    expect(night.status).toBe('reported_no_post')
    expect(night.duties).toHaveLength(1)
  })

  it('row 20: a store closed today still shows last night\'s guard on duty', () => {
    const { lastNight, day, night } = look(D, iso(D, '01:00'), [start('A', 'NS', iso(PREV, '19:00'))], { served: false })
    expect(lastNight).toMatchObject({ status: 'on_duty', running: true })
    expect(day.status).toBe('closed')
    expect(night.status).toBe('closed')
  })

  it('row 21: an End filed three days later still closes its Start', () => {
    const rows = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D3, '08:00'))]
    const { day } = look(D, iso('2026-10-12', '12:00'), rows)
    expect(day.status).toBe('completed')
    expect(day.duties[0]).toMatchObject({ startId: rows[0].id, endId: rows[1].id })
  })

  it('row 22: tomorrow\'s Start and day-off are not on the page', () => {
    const { day, night } = look(D, iso(D2, '12:00'), [start('A', 'DS', iso(D1, '07:00')), dayOff('B', iso(D1, '07:00'))])
    expect(day.duties).toEqual([])
    expect(night.duties).toEqual([])
    expect(day.dayOffNames).toEqual([])
  })

  it('row 23: a guard who left in the last hour is Ended, with no alert', () => {
    const rows = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '18:15'), 11)]
    expect(look(D, iso(D, '18:45'), rows).day).toMatchObject({ status: 'ended_near', at: iso(D, '18:15'), needsAction: false })
    expect(look(D, iso(D1, '12:00'), rows).day.status).toBe('completed')
  })

  it('row 24: a day guard who stayed an hour does not cover the night, and the line says until when', () => {
    const { night } = look(D, iso(D1, '12:00'), [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '20:00'), 13)])
    expect(night.status).toBe('no_start')
    expect(finding(night, 'day_guard_until')).toMatchObject({ at: iso(D, '20:00') })
  })

  it('row 25: a Start never closed here reads No End at this store', () => {
    const { day } = look(D, iso(D1, '12:00'), [start('A', 'DS', iso(D, '07:00'))])
    expect(day.status).toBe('no_end')
    expect(kinds(day)).toContain('no_end_here')
  })

  it('row 26: the board asks to be refreshed when Due becomes No Start', () => {
    const open = look(D, iso(D, '19:10'), [], { ds: 0 })
    expect(open.night.status).toBe('due')
    expect(open.nextChangeAt).toBe(Date.parse(iso(D, '19:15')))
    expect(look(D, iso(D, '19:16'), [], { ds: 0 }).night.status).toBe('no_start')
  })

  it('row 27: a night Start filed after midnight belongs to the night before', () => {
    const rows = [start('A', 'NS', iso(D1, '00:15'))]
    const early = look(D1, iso(D1, '01:00'), rows)
    expect(early.lastNight).toMatchObject({ status: 'on_duty' })
    expect(early.night.status).toBe('due')
    expect(look(D, iso(D3, '12:00'), rows).night.duties).toHaveLength(1)
    expect(look(D1, iso(D3, '12:00'), rows).night.duties).toEqual([])
  })

  it('row 28: fewer claimed hours are shown, never turned into leaving early', () => {
    const { day } = look(D, iso(D, '20:00'), [start('A', 'DS', iso(D, '06:55')), end('A', 'DS', iso(D, '19:03'), 8)])
    expect(day.status).toBe('completed')
    expect(kinds(day)).toEqual(['claims'])
  })

  it('row 29: a staff-filed End closes exactly the guard\'s Start and shows as about', () => {
    const rows = [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D, '19:00'), 12, staff)]
    const { day } = look(D, iso(D, '21:05'), rows)
    expect(day.status).toBe('completed')
    expect(day.duties[0]).toMatchObject({
      startId: rows[0].id, endId: rows[1].id, end: { at: iso(D, '19:00'), about: true, byStaff: true },
    })
  })

  it('row 30: short of one with a day-off names who is off', () => {
    const { day } = look(D, iso(D, '15:00'), [start('A', 'DS', iso(D, '07:00')), dayOff('B', iso(D, '06:00'))], { ds: 2 })
    expect(day).toMatchObject({ status: 'partial_on_duty', have: 1, required: 2 })
    expect(finding(day, 'day_off')).toMatchObject({ names: ['Guard B'] })
  })
})

describe('shift board: a side read that failed', () => {
  it('says the End could not be checked, never No End or Start missing', () => {
    const board = buildShiftBoard({
      date: D, nowMs: Date.parse(iso(D3, '12:00')), stores: [store()],
      rows: [start('A', 'DS', iso(D, '07:00')), end('B', 'NS', iso(D, '19:30'))],
      unchecked: { starts: new Set(['A']), ends: new Set(['B']) },
    })
    const { day, night } = board.stores.get('s1')!
    expect(day.status).toBe('end_unchecked')
    expect(night.status).toBe('end_unchecked')
  })
})

describe('shift board: a night covered by the day guard', () => {
  const allDay = (guard: string) => [start(guard, 'DS', iso(D, '07:00')), end(guard, 'DS', iso(D1, '07:05'), 24)]

  it('one 24-hour guard does not cover two night posts', () => {
    const one = look(D, iso(D1, '12:00'), allDay('A'), { ns: 2 }).night
    expect(one).toMatchObject({ status: 'short_reported', needsAction: true, reported: 0, coveredByDay: 1, required: 2 })
    expect(kinds(one)).toContain('day_guard_until')
    const two = look(D, iso(D1, '12:00'), [...allDay('A'), ...allDay('B')], { ds: 2, ns: 2 }).night
    expect(two).toMatchObject({ status: 'covered_by_day', needsAction: false, coveredByDay: 2 })
  })

  it('with no day hours saved, an End filed the next evening is not cover', () => {
    const { night } = look(D, iso(D1, '20:00'), [start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D1, '19:02'), 12)], {
      hours: { DS: null, NS: { start: '19:00', end: '07:00' } },
    })
    expect(night.status).toBe('no_start')
    expect(kinds(night)).not.toContain('day_guard_until')
  })

  const nightB = (endAt = '07:02', hours = 12) => [start('B', 'NS', iso(D, '18:50')), end('B', 'NS', iso(D1, endAt), hours)]

  it('a day guard who stayed fills the post the night guard does not', () => {
    const rows = [...allDay('A'), ...nightB()]
    // The next day with the window judged, then days later with no time claim.
    for (const now of [iso(D1, '12:00'), iso(D3, '12:00')]) {
      const { night } = look(D, now, rows, { ns: 2 })
      expect(night).toMatchObject({ status: 'completed', needsAction: false, reported: 1, coveredByDay: 1 })
      expect(finding(night, 'day_guard_posts')).toMatchObject({ posts: 1 })
      expect(also(night)).toEqual([])
    }
    expect(look(D, iso(D1, '12:00'), rows, { ns: 3 }).night)
      .toMatchObject({ status: 'short_reported', needsAction: true, reported: 1, coveredByDay: 1 })
  })

  it('a night the day guard fills does not list the day off as a gap, whatever else needs action', () => {
    const { night } = look(D, iso(D1, '12:00'), [...allDay('A'), start('B', 'NS', iso(D, '18:50')), dayOff('C', iso(D, '06:00'))], { ns: 2 })
    expect(night).toMatchObject({ status: 'no_end', reported: 1, coveredByDay: 1, dayOffNames: ['Guard C'] })
    expect(kinds(night)).not.toContain('day_off')
  })

  it('a day guard who also filed for the night is not counted twice', () => {
    // The night Start comes after the day End: one filed inside the day duty would take that End as its own.
    const rows = [
      start('A', 'DS', iso(D, '07:00')), end('A', 'DS', iso(D1, '06:05'), 24),
      start('A', 'NS', iso(D1, '06:10')), end('A', 'NS', iso(D1, '07:05')),
    ]
    for (const now of [iso(D1, '12:00'), iso(D3, '12:00')]) {
      expect(look(D, now, rows, { ns: 2 }).night).toMatchObject({ status: 'short_reported', reported: 1, coveredByDay: 0 })
    }
  })

  it('a day guard who stayed fills the post of a night guard who left early', () => {
    const rows = [...allDay('A'), ...nightB('04:00', 9)]
    expect(look(D, iso(D1, '12:00'), rows, { ns: 2 }).night).toMatchObject({ status: 'short_at_end', atEnd: 0, coveredByDay: 1 })
    const { night } = look(D, iso(D1, '12:00'), rows)
    expect(night).toMatchObject({ status: 'completed', needsAction: false, coveredByDay: 1 })
    expect(kinds(night)).toContain('left_early')
  })
})

describe('shift board: late in whole minutes, as the DMC', () => {
  const startedAt = (time: string) => look(D, iso(D, '15:00'), [start('A', 'DS', new Date(`${D}T${time}+08:00`).toISOString())]).day

  it('15 minutes and 30 seconds is not late; 16 minutes is', () => {
    expect(kinds(startedAt('07:15:30'))).not.toContain('started_late')
    expect(finding(startedAt('07:16:00'), 'started_late')).toMatchObject({ minutes: 16 })
  })
})

describe('shift board: a day off after last night', () => {
  it("this morning's End of last night's duty does not cancel today's day off", () => {
    const { night } = look(D, iso(D, '19:20'), [
      start('A', 'NS', iso(PREV, '19:00')), end('A', 'NS', iso(D, '07:00')), dayOff('A', iso(D, '08:00')),
    ], { ds: 0 })
    expect(night.status).toBe('reliever_needed')
    expect(finding(night, 'day_off')).toMatchObject({ names: ['Guard A'] })
  })
})

describe('shift board: a Start or an End at a store outside the list', () => {
  const away = (type: 'start' | 'end', at: string) => ({ id: `away-${type}`, guardId: 'A', type, submittedAt: at })
  const dayAt = (now: string, rows: BoardRow[], elsewhere: ReturnType<typeof away>[]) =>
    buildShiftBoard({ date: D, nowMs: Date.parse(now), stores: [store()], rows, elsewhere }).stores.get('s1')!.day

  it('an End filed there closes the Start here: never on duty or No End, leaving time not known', () => {
    const rows = [start('A', 'DS', iso(D, '07:00'))]
    const elsewhere = [away('end', iso(D, '13:07'))]
    expect(dayAt(iso(D, '15:00'), rows, elsewhere)).toMatchObject({ status: 'ended_time_unknown', have: 0 })
    const later = dayAt(iso(D1, '12:00'), rows, elsewhere)
    expect(later.status).toBe('completed')
    expect(later.findings).toEqual([{ kind: 'ended_other_store', guard: 'Guard A' }])
    expect(JSON.stringify(later)).not.toContain('away-')
    expect(JSON.stringify(later)).not.toContain(iso(D, '13:07'))
  })

  it('an End here that closes a Start there is not Start missing, and is nobody reporting here', () => {
    const day = dayAt(iso(D1, '12:00'), [end('A', 'DS', iso(D, '19:00'))], [away('start', iso(D, '06:53'))])
    expect(day).toMatchObject({ status: 'no_start', reported: 0, duties: [] })
    expect(day.findings).toEqual([{ kind: 'closes_other_store', guard: 'Guard A' }])
    expect(JSON.stringify(day)).not.toContain('away-')
    expect(JSON.stringify(day)).not.toContain(iso(D, '06:53'))
  })
})
