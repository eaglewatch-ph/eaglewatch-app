import { describe, expect, it } from 'vitest'
import { dayState, orderedLengths } from '../day-state'
import type { Elsewhere, Rec, SavedDay } from '../types'

type Input = Parameters<typeof dayState>[0]

const at = (time: string) => `2026-12-01T${time}+08:00`

/** A clean 12-hour day duty: 7 to 7 on the clock and on the record. */
const rec = (over: Partial<Rec> = {}): Rec => ({
  guard_id: 'g1', work_date: '2026-12-01', status: 'present', hours_rendered: 12, hours_worked: 12, shift: 'DS',
  time_in: at('07:00:00'), time_out: at('19:00:00'), source: 'soundoff', edited: false, ...over,
})
const hours = (n: number) => rec({ hours_rendered: n, hours_worked: n, time_in: null, time_out: null })
/** Only an End: the app writes hours with no Start. */
const endOnly = (n: number) => rec({ hours_rendered: n, hours_worked: n, time_in: null })

const other = (over: Partial<Elsewhere> = {}): Elsewhere => ({
  guard_id: 'g1', work_date: '2026-12-01', kind: 'worked', from: 'record', hours: 12, detachment_id: 'b', client_has_page: true, ...over,
})

const saved = (over: Partial<SavedDay> = {}): SavedDay => ({
  guard_id: 'g1', work_date: '2026-12-01', kind: 'worked', shift: 'DS', hours: 12, how: 'record', reason: null, known_by: null, note: null,
  needs: [], version: 1, saved_by: 'u1', saved_at: at('20:00:00'), seen_record: rec(), seen_elsewhere: [], moved: false,
  elsewhere_changed: false, ...over,
})

const day = (over: Partial<Input> = {}) =>
  dayState({
    date: '2026-12-01', inSpan: true, dutyOver: true, lengths: { DS: [12], NS: [12] }, record: null, elsewhere: [], saved: null,
    request: null, relief: null, ...over,
  })

const count = (n: number, by: 'record' | 'hand' | 'checked' = 'record') => ({ mark: 'count', hours: n, shift: 'DS', by })
const decide = (why: string, n: number | null) => ({ mark: 'decide', why, hours: n, shift: 'DS' })
const roundTo = (typed: number, ordered: number) => ({ mark: 'round', typed, ordered, shift: 'DS', relief: null })
const value = (kind: string, n: number | null = null, shift: string | null = null) => ({ kind, shift, hours: n })

describe('one day read from the app records', () => {
  const ten = { DS: [10], NS: [10] }
  const mixed = { DS: [10, 12], NS: [10, 12] }

  it.each<[string, Partial<Input>, object]>([
    ['the ordered hours not counted', { record: rec() }, count(12)],
    ['half an hour over counted without asking', { record: hours(12.5) }, roundTo(12.5, 12)],
    ['an hour over rounded away', { record: hours(13) }, decide('over', 13)],
    ['a short day counted as full', { record: hours(11.5) }, decide('under', 11.5)],
    ['12.5 rounded on a 10-hour post', { record: hours(12.5), lengths: ten }, decide('over', 12.5)],
    ['10.5 not rounded to the 10-hour length of a mixed shift', { record: hours(10.5), lengths: mixed }, roundTo(10.5, 10)],
    ['12 refused on a shift that orders 10 and 12', { record: hours(12), lengths: mixed }, count(12)],
    ['10 refused on a shift that orders 10 and 12', { record: hours(10), lengths: mixed }, count(10)],
    ['12 counted over a clock of 9 hours', { record: rec({ time_out: at('16:00:00') }) }, decide('short_clock', 12)],
    ['a clock only 30 minutes short raising a warning', { record: rec({ time_out: at('18:30:00') }) }, count(12)],
    ['an End sent three hours late raising a warning', { record: rec({ time_out: at('22:00:00') }) }, count(12)],
    ['a duty still running shown as half a sound-off', { record: rec({ time_out: null }), dutyOver: false }, { mark: 'coming' }],
    ['a missing End counted from its hours', { record: rec({ time_out: null }) }, { mark: 'half', side: 'no_end', shift: 'DS' }],
    ['the hours the app writes with only an End counted', { record: rec({ time_in: null }) }, { mark: 'half', side: 'no_start', shift: 'DS' }],
    ['two empty hour fields read as 0', { record: rec({ hours_rendered: null, hours_worked: null }) }, decide('no_hours', null)],
    ['hours sent as text not counted', { record: rec({ hours_rendered: '12.00', hours_worked: '12.00' }) }, count(12)],
    ['stale hours on a day off counted', { record: rec({ status: 'day_off' }) },
      { mark: 'off', why: 'day_off', by: 'record', elsewhere: false }],
    ['a record with no shift counted', { record: rec({ shift: null }) }, { mark: 'decide', why: 'no_shift', hours: 12, shift: null }],
    ['the noon stamp of a backfill read as a clock of zero',
      { record: rec({ time_in: at('12:00:00'), time_out: at('12:00:00') }) }, count(12)],
    ['a guard gone before the date shown as missing', { inSpan: false }, { mark: 'blank' }],
    ['a day off saved at another store shown as missing', { elsewhere: [other({ kind: 'day_off', hours: null })] },
      { mark: 'off', why: 'day_off', by: 'record', elsewhere: true }],
    ['two stores in one day counted here', { record: rec(), elsewhere: [other({ from: 'saved' })] }, decide('two_stores', 12)],
  ])('does not let %s', (_mistake, input, expected) => {
    expect(day(input)).toEqual(expected)
  })
})

describe('one saved day', () => {
  const lookAgain = (was: object, now: object | null, elsewhereChanged = false) => ({ mark: 'look_again', saved: was, now, elsewhereChanged })
  const twelve = value('worked', 12, 'DS')
  const elsewhereSaved = (over: Partial<SavedDay> = {}) =>
    saved({ kind: 'other_store', shift: null, hours: null, how: 'kept', seen_record: null, seen_elsewhere: [other({ hours: 9.5 })], ...over })

  it.each<[string, Partial<Input>, object]>([
    ['a rebuilt record raise Look again', { record: rec(), saved: saved() }, count(12, 'checked')],
    ['a late End that says the same raise Look again',
      { record: rec(), saved: saved({ how: 'filled', seen_record: rec({ time_out: null }), moved: true }) }, count(12, 'hand')],
    ['a later 10 stay hidden under a saved 12', { record: hours(10), saved: saved({ moved: true }) },
      lookAgain(twelve, value('worked', 10, 'DS'))],
    ['a record at another store go unnoticed over hours filled by hand',
      { elsewhere: [other()], saved: saved({ how: 'filled', seen_record: null, moved: true, elsewhere_changed: true }) },
      lookAgain(twelve, value('other_store'), true)],
    ['changed hours on a record with no Start go unnoticed',
      { record: endOnly(8), saved: saved({ how: 'kept', seen_record: endOnly(12), moved: true }) }, lookAgain(twelve, null)],
    ['a record with no Start and the same hours raise Look again',
      { record: endOnly(12), saved: saved({ how: 'kept', seen_record: endOnly(12), moved: true }) }, count(12, 'checked')],
    ['a deleted record go unnoticed', { saved: saved({ moved: true }) }, lookAgain(twelve, null)],
    ['a clock corrected to 9 hours go unnoticed', { record: rec({ time_out: at('16:00:00') }), saved: saved({ moved: true }) },
      lookAgain(twelve, twelve)],
    ['one minute of difference undo hours changed with a reason',
      { record: rec({ time_out: at('19:01:00') }), saved: saved({ hours: 10, how: 'changed', reason: 'left_early', moved: true }) },
      count(10, 'hand')],
    ['a short clock already accepted be asked again',
      { record: rec({ time_out: at('16:00:00') }),
        saved: saved({ how: 'kept', seen_record: rec({ time_out: at('16:00:00') }), moved: true }) },
      count(12, 'checked')],
    ['a day off saved here survive hours worked at another store',
      { elsewhere: [other()],
        saved: saved({ kind: 'day_off', shift: null, hours: null, seen_record: null, moved: true, elsewhere_changed: true }) },
      lookAgain(value('day_off'), value('other_store'), true)],
    ['changed hours at the other store go unnoticed',
      { elsewhere: [other({ hours: 10.5 })], saved: elsewhereSaved({ moved: true, elsewhere_changed: true }) },
      lookAgain(value('other_store'), value('other_store'), true)],
    ['a check at the other store raise Look again here',
      { elsewhere: [other({ hours: 9.5, from: 'saved' })], saved: elsewhereSaved({ moved: true }) }, { mark: 'elsewhere' }],
  ])('does not let %s', (_mistake, input, expected) => {
    expect(day(input)).toEqual(expected)
  })

  it('does not let a day off saved at another store hide hours worked here', () => {
    expect(day({ record: rec(), elsewhere: [other({ kind: 'day_off', from: 'saved', hours: null })] })).toEqual(count(12))
  })

  it('does not treat a guard nobody claims as off', () => {
    // A saved "worked elsewhere" at the other store gives this store no row at all.
    expect(day({})).toEqual({ mark: 'missing' })
  })
})

describe('a saved day that was set by hand', () => {
  // Keep writes 'kept' over whatever the day held, so how it was saved no longer says where the value came from.
  const kept = { how: 'kept' } as const
  const off = { kind: 'day_off', shift: null, hours: null } as const

  it.each<[string, Partial<SavedDay>, 'hand' | 'checked']>([
    ['a filled 12 kept after a typed 10 landed drop out', { ...kept, seen_record: hours(10) }, 'hand'],
    ['a clean record day that is kept be counted', kept, 'checked'],
    ['hours kept with no record to rest on drop out', { ...kept, seen_record: null }, 'hand'],
    ['a day off kept with no record here be counted', { ...kept, ...off, seen_record: null }, 'checked'],
  ])('does not let %s', (_mistake, over, by) => {
    expect(day({ saved: saved(over) })).toMatchObject({ by })
  })
})

describe('ordered lengths', () => {
  it.each<[number, number, number[] | null]>([
    [2, 24, [12]],
    [2, 22, [10, 12]],
    [2, 20, [10]],
    [2, 23, null],
    [1, 8, null],
  ])('does not invent guard lengths for %i guards and %i manhours', (count_, manhours, lengths) => {
    expect(orderedLengths(count_, manhours)).toEqual(lengths)
  })
})
