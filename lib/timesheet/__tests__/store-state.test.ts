import { describe, expect, it } from 'vitest'
import { printOf, storeState } from '../store-state'
import { halfDates } from '../half-month'
import type { DutyIdof, OpenRequest, Rec, RosterSpan, SavedDay, Shift, StoreFacts, StoreRead } from '../types'

const HALF = halfDates('2026-12-01')
const D = '2026-12-01'
const LATER = '2026-12-20T00:00:00+08:00'

/** One permanent order line: `ds` day and `ns` night guards of `hours` each, every day of the week. */
function idof(ds: number, ns: number, hours = 12, start = '2026-01-01'): DutyIdof {
  const week = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  return {
    post_type: 'permanent', request_type: 'increase', start_date: start, end_date: null, hours_per_day: hours,
    ...Object.fromEntries(week.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])),
  } as DutyIdof
}

function rec(guard: string, date = D, hours = 12, shift: Shift = 'DS'): Rec {
  const [from, to] = shift === 'DS' ? ['07:00', '19:00'] : ['19:00', '23:59']
  return {
    guard_id: guard, work_date: date, status: 'present', hours_rendered: hours, hours_worked: hours, shift,
    time_in: `${date}T${from}:00+08:00`, time_out: shift === 'DS' ? `${date}T${to}:00+08:00` : null, source: 'soundoff', edited: false,
  }
}
/** A night duty that ends the next morning. */
function night(guard: string, date: string): Rec {
  const out = date === '2026-12-15' ? '2026-12-16' : HALF[HALF.indexOf(date) + 1]
  return { ...rec(guard, date, 12, 'NS'), time_out: `${out}T07:00:00+08:00` }
}

function saved(record: Rec, over: Partial<SavedDay> = {}): SavedDay {
  return {
    guard_id: record.guard_id, work_date: record.work_date, kind: 'worked', shift: record.shift, hours: record.hours_rendered, how: 'record',
    reason: null, known_by: null, note: null, needs: [], version: 1, saved_by: 'u1', saved_at: LATER, seen_record: record,
    seen_elsewhere: [], moved: false, elsewhere_changed: false, ...over,
  }
}
const changed = (record: Rec, hours: number) => saved(record, { hours, how: 'changed', reason: 'left_early' })

const request = (over: Partial<OpenRequest>): OpenRequest => ({
  id: 'q1', detachment_id: 's1', half_start: D, kind: 'over_order', guard_id: null, work_date: D, shift: 'DS', other_detachment_id: null,
  status: 'open', with_days: false, reason: null, note: null, asked_by: 'u1', asked_at: LATER, answer: null, answered_by: null,
  answered_at: null, guards: null, hours: null, ...over,
})
const approved = (guards: number, hours: number) => request({ status: 'answered', answer: 'approve', guards, hours })

const spans = (guards: string[], dates: string[]): RosterSpan[] =>
  guards.map((guard_id) => ({ guard_id, from_date: dates[0], to_date: dates[dates.length - 1], via: 'assigned' }))

/** A store served on `served` only (default: 1 December), with every guard of a record or saved day on the list those days. */
function read(facts: Partial<StoreFacts> = {}): StoreRead {
  const served = facts.served ?? [D]
  const guards = [...new Set([...(facts.records ?? []), ...(facts.days ?? [])].map((r) => r.guard_id))]
  return {
    detachment_id: 's1', level: 'sa', can_write: true, stamp: 'x', names: {}, own_guard_ids: [], usual_shift: {}, offers: [], answers: {},
    facts: {
      detachment_id: 's1', half_start: D, half_end: '2026-12-15',
      store: {
        id: 's1', status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
        duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
      },
      idofs: [idof(1, 0)], served, roster: spans(guards, served), records: [], elsewhere: [], relief: [], days: [], empty_posts: [],
      requests: [], period: null, silent: [], ...facts,
    },
  }
}

const state = (facts: Partial<StoreFacts> = {}, now = LATER) => storeState(read(facts), now)
const shiftOf = (facts: Partial<StoreFacts>, shift: Shift = 'DS', date = D) =>
  state(facts).shifts.find((s) => s.date === date && s.shift === shift)
const kinds = (facts: Partial<StoreFacts>) => state(facts).items.map((i) => i.kind)
const totals = (facts: Partial<StoreFacts>) => state(facts).lines.map((l) => l.total)

/** The store as the database holds it right after a check: the period keeps the orders and the list of that moment. */
function checked(facts: Partial<StoreFacts>): Partial<StoreFacts> {
  const r = read(facts)
  return {
    ...r.facts,
    period: {
      status: 'checked', checked_by: 'u1', checked_at: LATER, checked_orders: storeState(r, LATER).orders, checked_roster: r.facts.roster,
    },
  }
}

/** 2 day posts of 22 hours: one of 12 and one of 10. */
const mixed = [idof(1, 0, 12), idof(1, 0, 10)]
const g1 = rec('g1')
const g2 = rec('g2')

describe('one store: posts and shifts', () => {
  it('does not let three day guards pass for two day and one night', () => {
    const s = state({ idofs: [idof(2, 1)], records: [g1, g2, rec('g3')] })
    expect(s.shifts.map((x) => [x.shift, x.over, x.short])).toEqual([['DS', 1, 0], ['NS', 0, 1]])
    expect(s.items.map((i) => [i.kind, i.shift])).toEqual([['shift_over', 'DS'], ['shift_short', 'NS']])
    expect(s.status).toBe('to_settle')
  })

  it('does not call a store with a "?" settled', () => {
    const s = state({ records: [g1], roster: spans(['g1', 'g2'], [D]) })
    expect(s.items.map((i) => [i.kind, i.guardId])).toEqual([['missing', 'g2']])
    expect(s.status).toBe('to_settle')
  })

  it('does not offer a second guard for a post with half a sound-off', () => {
    expect(shiftOf({ records: [{ ...g1, time_out: null }] })?.short).toBe(0)
  })

  it('does not apply a later order to the days before it', () => {
    const facts = { idofs: [idof(1, 0), idof(1, 0, 12, '2026-12-09')], served: ['2026-12-08', '2026-12-09'] }
    expect(state(facts).shifts.map((x) => [x.date, x.orderedPosts])).toEqual([['2026-12-08', 1], ['2026-12-09', 2]])
  })

  it('does not judge the night shift by the day order', () => {
    const tenHourNight = { ...rec('g2', D, 10, 'NS'), time_out: '2026-12-02T05:00:00+08:00' }
    const s = state({ idofs: [idof(1, 0, 12), idof(0, 1, 10)], records: [g1, tenHourNight] })
    expect(s.shifts.map((x) => [x.shift, x.orderedHours, x.counted])).toEqual([['DS', 12, 12], ['NS', 10, 10]])
    expect(s.items).toEqual([])
  })

  it('does not ask only once when a second post turns out empty', () => {
    const empty = { work_date: D, shift: 'DS' as const, posts: 1, reason: 'no_reliever' as const, note: null, saved_by: 'u1', saved_at: LATER, version: 1 }
    const facts = { idofs: [idof(2, 0)], empty_posts: [empty] }
    expect(shiftOf(facts)?.short).toBe(1)
    expect(kinds(facts)).toEqual(['shift_short'])
  })
})

describe('one store: the limit of a shift', () => {
  it('does not let two guards of 12 pass an order of 22 hours', () => {
    expect(kinds({ idofs: mixed, records: [g1, g2] })).toEqual(['shift_over'])
  })

  it('does not let a reason on one guard hide another guard\'s extra hours', () => {
    const facts = { idofs: mixed, records: [g1, g2], days: [changed(g1, 11)] }
    expect(kinds(facts)).toEqual(['shift_over'])
  })

  it('does not stretch an approval beyond what was approved', () => {
    const facts = (hours: number) => ({ idofs: mixed, records: [g1, g2], days: [changed(g1, hours - 12)], requests: [approved(2, 23)] })
    expect(kinds(facts(23))).toEqual([])
    expect(kinds(facts(24))).toEqual(['shift_over'])
  })

  it('does not ask again about fewer hours already settled with a reason', () => {
    expect(kinds({ idofs: mixed, records: [g1, rec('g2', D, 10)], days: [changed(g1, 10)] })).toEqual([])
  })

  it('does not count hours above the order in any total', () => {
    const above = { idofs: mixed, records: [g1, g2] }
    expect(totals(above)).toEqual([0, 0])
    expect(shiftOf(above)).toMatchObject({ claimed: 24, counted: 0, orderedHours: 22 })
    expect(state(above).lines[0].days[0]).toMatchObject({ mark: 'count', uncounted: true })

    const lowered = { ...above, days: [changed(g1, 10)] }
    expect(totals(lowered)).toEqual([10, 12])
    expect(shiftOf(lowered)?.counted).toBe(22)

    const allowed = { ...above, requests: [approved(2, 24)] }
    expect(totals(allowed)).toEqual([12, 12])
    expect(shiftOf(allowed)?.counted).toBe(24)
  })

  it('does not count a third guard\'s shift because one of them was lowered', () => {
    const facts = { idofs: [idof(2, 0)], records: [g1, g2, rec('g3')], days: [changed(g1, 10)] }
    expect(kinds(facts)).toEqual(['shift_over'])
    expect(totals(facts)).toEqual([0, 0, 0])
  })

  it('does not take a clean day out of the total because another one waits', () => {
    const half = rec('g2', D, 12.5)
    const facts = {
      idofs: [idof(2, 0)], records: [g1, half], days: [saved(half, { how: 'kept', reason: 'relief_late', needs: ['over_order'] })],
      requests: [request({ with_days: true })],
    }
    expect(totals(facts)).toEqual([12, 0])
    expect(shiftOf(facts)).toMatchObject({ counted: 12, waiting: 12.5 })
    expect(kinds(facts)).toEqual(['waiting'])
  })

  it('does not count a saved 12 on a post that now orders 10', () => {
    const empty = { work_date: D, shift: 'DS' as const, posts: 1, reason: 'no_reliever' as const, note: null, saved_by: 'u1', saved_at: LATER, version: 1 }
    const facts = { idofs: [idof(2, 0, 10)], records: [g1], days: [saved(g1)], empty_posts: [empty] }
    expect(state(facts).lines[0].days[0]).toMatchObject({ mark: 'decide', why: 'over', hours: 12 })
    expect(totals(facts)).toEqual([0])
    expect(kinds(facts)).toEqual(['decide'])
  })

  it('does not treat hours at a store that closed later as above an order of nothing', () => {
    const r = read({ idofs: [], records: [g1] })
    r.facts.store = { ...r.facts.store, status: 'terminated', ds_count: 1, duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' }
    const s = storeState(r, LATER)
    expect(s.lines[0].total).toBe(12)
    expect(s.items).toEqual([])
  })
})

describe('one store: when it is ready', () => {
  const day = HALF.map((d) => rec('g1', d))
  const both = { idofs: [idof(1, 1)], served: HALF, records: [...day, ...HALF.map((d) => night('g2', d))] }
  /** Cut-off at 6: the night duty of the 15th ends at 06:00 on the 16th. */
  const readAt = (facts: Partial<StoreFacts>, now: string) => {
    const r = read(facts)
    r.facts.store = { ...r.facts.store, shift_cutoff_time: '06:00' }
    return storeState(r, now)
  }

  it('does not let a half month be checked before its last night duty is over', () => {
    expect(readAt(both, '2026-12-15T23:00:00+08:00').status).toBe('up_to_date')
    expect(readAt(both, '2026-12-16T06:00:00+08:00').status).toBe('up_to_date')
    expect(readAt(both, '2026-12-16T08:00:00+08:00').status).toBe('ready')
  })

  it.each<[string, string, string]>([
    ['14:00', '00:00', '2026-12-02T02:00:00+08:00'],
    ['00:00', '08:00', '2026-12-02T10:00:00+08:00'],
    ['19:00', '07:00', '2026-12-02T09:00:00+08:00'],
  ])('does not misplace the end of a %s to %s night', (start, end, over) => {
    const r = read({ idofs: [idof(0, 1, 10)], roster: spans(['g1'], [D]) })
    r.facts.store = { ...r.facts.store, duty_ns_start: start, duty_ns_end: end }
    const mark = (ms: number) => storeState(r, new Date(ms).toISOString()).lines[0].days[0].mark
    expect([mark(Date.parse(over) - 60_000), mark(Date.parse(over))]).toEqual(['coming', 'missing'])
  })

  it('does not let a half month that still runs be checked', () => {
    const facts = { served: HALF, records: day }
    expect(readAt(facts, '2026-12-15T23:00:00+08:00').status).toBe('up_to_date')
    expect(readAt(facts, '2026-12-16T00:00:00+08:00').status).toBe('ready')
  })

  it('does not hide days with nothing on record behind an empty store', () => {
    const s = state({ served: HALF, roster: spans(['g1'], HALF) })
    expect(s.lines[0].days.map((d) => d.mark)).toEqual(HALF.map(() => 'missing'))
    expect(s.items.filter((i) => i.kind === 'missing')).toHaveLength(15)
  })

  it('does not ask about a missing order once per day', () => {
    const dates = HALF.slice(0, 3)
    const r = read({ idofs: [], served: dates, records: dates.map((d) => rec('g1', d)) })
    r.facts.store = { ...r.facts.store, ds_count: 1 }
    expect(storeState(r, LATER).items.map((i) => i.kind)).toEqual(['no_order'])
    r.facts.period = { status: 'open', checked_by: null, checked_at: null, no_order: { ds: 12, ns: null } }
    expect(storeState(r, LATER).items).toEqual([])
  })
})

describe('one store: after the check', () => {
  const clean = { records: [g1], days: [saved(g1)] }
  const two = { idofs: [idof(2, 0)], records: [g1, g2], days: [saved(g1), saved(g2)] }

  it('does not keep Copy open while "This guard worked here" waits', () => {
    const facts = checked(clean)
    expect(state(facts).status).toBe('checked')
    const asked = request({ kind: 'two_stores', guard_id: 'g1', shift: null, other_detachment_id: 's2' })
    expect(state({ ...facts, requests: [asked] }).status).toBe('look_again')
  })

  it('does not stay checked when an answer moves a guard to another store', () => {
    const facts = checked(two)
    const there = { guard_id: 'g2', work_date: D, kind: 'worked' as const, from: 'saved' as const, hours: 12, detachment_id: 's2', client_has_page: true }
    const moved = saved(g2, { kind: 'other_store', shift: null, hours: null, how: 'kept', seen_elsewhere: [there] })
    const after = { ...facts, days: [saved(g1), moved], elsewhere: [there] }
    expect(state(after).status).toBe('look_again')
    expect(shiftOf(after)?.short).toBe(1)
  })

  it('does not stay checked when the order changes', () => {
    const facts = checked(clean)
    expect(state({ ...facts, idofs: [idof(1, 0), idof(1, 0)] }).status).toBe('look_again')
  })

  it('does not stay checked when a guard is transferred in', () => {
    const facts = checked(clean)
    expect(state({ ...facts, roster: spans(['g1', 'g9'], [D]) }).status).toBe('look_again')
  })

  it('does not read as checked while a day has no saved row', () => {
    const facts = checked(clean)
    expect(state({ ...facts, days: [] }).status).toBe('look_again')
  })

  it('does not stay checked for a viewer whose own saved day no longer matches the record', () => {
    const facts = { ...checked(clean), records: [rec('g1', D, 10)], days: [saved(g1, { moved: true })] }
    const s = storeState({ ...read(facts), own_guard_ids: ['g1'] }, LATER)
    expect([s.status, s.items.map((i) => i.kind)]).toEqual(['look_again', ['own_line']])
  })
})

describe('one store: days set by hand', () => {
  it('does not lose a filled day from the count once it is kept', () => {
    const typed = rec('g1', D, 10)
    const keptOverTyped = saved(g1, { how: 'kept', seen_record: typed })
    const keptAsRecorded = saved(g2, { how: 'kept' })
    expect(state({ records: [typed, g2], days: [keptOverTyped, keptAsRecorded] }).counts.handDays).toBe(1)
  })
})

describe('the print of a store', () => {
  const print = (facts: Partial<StoreFacts>) => printOf(state(facts))
  const clean = { records: [g1], days: [saved(g1)] }

  it('does not take another guard with the same hours for the same store', () => {
    expect(print({ records: [rec('h1')] })).not.toBe(print({ records: [g1] }))
  })

  it('does not report a rebuilt record as a change, and reports every real one', () => {
    expect(print(structuredClone(clean))).toBe(print(clean))
    expect(print({ records: [rec('g1', D, 10)] })).not.toBe(print({ records: [g1] }))
    expect(print({ records: [g1], days: [saved(g1, { how: 'kept' })] })).not.toBe(print({ records: [g1] }))
    expect(print({ ...clean, idofs: [idof(1, 0), idof(1, 0)] })).not.toBe(print(clean))
  })
})
