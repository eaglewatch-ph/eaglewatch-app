// lib/timesheet/day-state.ts
//
// What one guard's day at one store says. Pure: whether the duty is over comes in from the caller, nothing here reads a clock.
//   readDay   what the app's records say, without the saved row
//   dayState  the same with the saved row and what waits for an answer
// A blank is never off and never 0; anything in doubt is a mark that is in no total.
import { isNoonPhtAnchor } from '@/lib/datetime/pht'
import { dtrEntryHours, isNonWorkingStatus } from '@/lib/dtr/hours'
import { ORDER_LENGTHS, ROUND_MINUTES } from './config'
import type { DayKind, Elsewhere, OffKind, OpenRequest, Rec, RequestKind, SavedDay, Shift } from './types'

/** The guard lengths a shift orders, from its guards and man-hours; null when they cannot be two of the ordered lengths. */
export function orderedLengths(count: number, manhours: number): number[] | null {
  const [short, long] = ORDER_LENGTHS
  const longGuards = (manhours - short * count) / (long - short)
  if (!Number.isInteger(longGuards) || longGuards < 0 || longGuards > count) return null
  return [...(longGuards < count ? [short] : []), ...(longGuards > 0 ? [long] : [])]
}

/** What a day holds, saved or on record. */
export type DayValue = { kind: DayKind; shift: Shift | null; hours: number | null }

type By = 'record' | 'hand' | 'checked'
type DecideWhy = 'under' | 'over' | 'short_clock' | 'order_unknown' | 'no_shift' | 'no_hours' | 'two_stores'

export type DayState =
  | { mark: 'blank' | 'coming' | 'missing' | 'elsewhere' }
  /** uncounted is set by storeState: the shift is above its limit, and the day is in no total. */
  | { mark: 'count'; hours: number; shift: Shift; by: By; uncounted?: true }
  | { mark: 'off'; why: OffKind; by: By; elsewhere: boolean }
  | { mark: 'half'; side: 'no_end' | 'no_start'; shift: Shift | null }
  | { mark: 'round'; typed: number; ordered: number; shift: Shift; relief: boolean | null }
  | { mark: 'decide'; why: DecideWhy; hours: number | null; shift: Shift | null }
  | { mark: 'waiting'; kind: RequestKind }
  | { mark: 'look_again'; saved: DayValue; now: DayValue | null; elsewhereChanged: boolean }

export type DayInput = {
  date: string
  /** The guard is on the store's list that day. */
  inSpan: boolean
  dutyOver: boolean
  /** Per shift, the ordered guard lengths; null when the order is not known. */
  lengths: Record<Shift, number[] | null>
  record: Rec | null
  elsewhere: Elsewhere[]
  saved: SavedDay | null
  request: OpenRequest | null
  relief: { arrived: boolean } | null
}

type Reading = Pick<DayInput, 'dutyOver' | 'lengths' | 'relief'>

const HOUR_MS = 3_600_000
const ROUND_HOURS = ROUND_MINUTES / 60

export const recordHours = (rec: Rec): number | null => (rec.hours_rendered == null && rec.hours_worked == null ? null : dtrEntryHours(rec))

/** Start to End in hours, when both are real times; a noon stamp stands for "time not recorded". */
export function clockHours(rec: Rec | null): number | null {
  if (!rec?.time_in || !rec.time_out || isNoonPhtAnchor(rec.time_in) || isNoonPhtAnchor(rec.time_out)) return null
  return (Date.parse(rec.time_out) - Date.parse(rec.time_in)) / HOUR_MS
}

const decide = (why: DecideWhy, hours: number | null, shift: Shift | null): DayState => ({ mark: 'decide', why, hours, shift })

function readRecord(rec: Rec, { dutyOver, lengths, relief }: Reading): DayState {
  if (isNonWorkingStatus(rec.status)) return { mark: 'off', why: rec.status as OffKind, by: 'record', elsewhere: false }
  const { shift } = rec
  // Exactly one of the two times: half a sound-off, whatever the hours say (with only an End, the app writes hours with no Start).
  if (!rec.time_in !== !rec.time_out) {
    return dutyOver ? { mark: 'half', side: rec.time_out ? 'no_start' : 'no_end', shift } : { mark: 'coming' }
  }
  const hours = recordHours(rec)
  if (hours === null) return dutyOver ? decide('no_hours', null, shift) : { mark: 'coming' }
  if (!shift) return decide('no_shift', hours, null)
  const ordered = lengths[shift]
  if (!ordered) return decide('order_unknown', hours, shift)
  const clock = clockHours(rec)
  if (clock !== null && hours - clock > ROUND_HOURS) return decide('short_clock', hours, shift)
  if (ordered.includes(hours)) return { mark: 'count', hours, shift, by: 'record' }
  const below = Math.max(...ordered.filter((n) => n < hours))
  if (hours - below <= ROUND_HOURS) return { mark: 'round', typed: hours, ordered: below, shift, relief: relief?.arrived ?? null }
  return decide(hours < Math.max(...ordered) ? 'under' : 'over', hours, shift)
}

/** What the app's records say about a day: the record here and the other stores' rows. */
export function readDay(record: Rec | null, elsewhere: Elsewhere[], reading: Reading): DayState {
  if (elsewhere.some((e) => e.kind === 'worked')) {
    if (!record || isNonWorkingStatus(record.status)) return { mark: 'elsewhere' }
    return decide('two_stores', recordHours(record), record.shift)
  }
  // The record here comes before an off day at another store: that never hides work here.
  if (record) return readRecord(record, reading)
  const off = elsewhere[0]
  if (off) return { mark: 'off', why: off.kind as OffKind, by: 'record', elsewhere: true }
  return { mark: reading.dutyOver ? 'missing' : 'coming' }
}

const savedValue = (s: SavedDay): DayValue => ({ kind: s.kind, shift: s.shift, hours: s.hours === null ? null : Number(s.hours) })

/** A reading as a value; null when the record is gone or not complete. */
function valueOf(state: DayState): DayValue | null {
  switch (state.mark) {
    case 'count': return { kind: 'worked', shift: state.shift, hours: state.hours }
    case 'round': return { kind: 'worked', shift: state.shift, hours: state.typed }
    case 'decide': return state.hours === null ? null : { kind: 'worked', shift: state.shift, hours: state.hours }
    case 'off': return { kind: state.why, shift: null, hours: null }
    case 'elsewhere': return { kind: 'other_store', shift: null, hours: null }
    default: return null
  }
}

/** Mark, why, hours and shift of a reading. A half reading carries no hours of its own: the record's count. */
const readingKey = (s: DayState, rec: Rec | null): string =>
  JSON.stringify([
    s.mark,
    'why' in s ? s.why : 'side' in s ? s.side : null,
    'hours' in s ? s.hours : 'typed' in s ? s.typed : s.mark === 'half' && rec ? recordHours(rec) : null,
    'shift' in s ? s.shift : null,
  ])

const sameValue = (a: DayValue | null, b: DayValue): boolean => a !== null && a.kind === b.kind && a.shift === b.shift && a.hours === b.hours

/** The mark that a saved day no longer matches the records, else null. */
function lookAgain(i: DayInput, saved: SavedDay): DayState | null {
  if (!saved.moved && !saved.elsewhere_changed) return null
  const now = readDay(i.record, i.elsewhere, i)
  if (!saved.elsewhere_changed) {
    // Both readings use today's order, so a changed order is not a changed record.
    const then = readDay(saved.seen_record, saved.seen_elsewhere, i)
    const clockThen = clockHours(saved.seen_record)
    const clockNow = clockHours(i.record)
    const shortened = clockThen !== null && clockNow !== null && clockThen - clockNow > ROUND_HOURS
    if (readingKey(now, i.record) === readingKey(then, saved.seen_record) && !shortened) return null
    const clean = now.mark === 'count' || now.mark === 'off' || now.mark === 'elsewhere'
    if (clean && sameValue(valueOf(now), savedValue(saved))) return null
  }
  return { mark: 'look_again', saved: savedValue(saved), now: valueOf(now), elsewhereChanged: saved.elsewhere_changed }
}

/**
 * Was a saved day set by hand? Keep holds a value wherever it came from, so a kept day is by hand while it differs from the record seen at
 * the save; with no record seen, only kept worked hours are.
 */
export function setByHand(saved: SavedDay): boolean {
  if (saved.how !== 'kept') return saved.how === 'changed' || saved.how === 'filled'
  const rec = saved.seen_record
  if (!rec) return saved.kind === 'worked'
  const seen: DayValue = isNonWorkingStatus(rec.status)
    ? { kind: rec.status as OffKind, shift: null, hours: null }
    : { kind: 'worked', shift: rec.shift, hours: recordHours(rec) }
  return !sameValue(seen, savedValue(saved))
}

/** The saved row's own value. */
function savedState(saved: SavedDay): DayState {
  const by: By = setByHand(saved) ? 'hand' : 'checked'
  if (saved.kind === 'worked') return { mark: 'count', hours: Number(saved.hours), shift: saved.shift as Shift, by }
  if (saved.kind === 'other_store') return { mark: 'elsewhere' }
  return { mark: 'off', why: saved.kind, by, elsewhere: false }
}

/**
 * Would worked hours on this day rest on nothing: no record here, no saved worked day, no worked claim at another store? Then somebody has to
 * say how the guard is known to have worked (the database's own "fill").
 */
export const restsOnNothing = (record: Rec | undefined | null, saved: SavedDay | undefined | null, elsewhere: Elsewhere[]): boolean =>
  !record && saved?.kind !== 'worked' && !elsewhere.some((e) => e.kind === 'worked')

/**
 * What a day says, as one string. The page sends it back with the saved version, and the server compares it with its own fresh read, so it
 * holds everything a press would act on. `held` is the hours that wait (view.ts).
 */
export function shownValue(day: DayState & { held?: number }): string {
  switch (day.mark) {
    case 'count': return `count ${day.shift} ${day.hours}`
    case 'off': return `off ${day.why}`
    case 'half': return `half ${day.side} ${day.shift}`
    case 'round': return `round ${day.shift} ${day.typed} ${day.ordered} ${day.relief}`
    case 'decide': return `decide ${day.why} ${day.shift} ${day.hours}`
    case 'waiting': return `waiting ${day.kind} ${day.held ?? ''}`
    case 'look_again': return `look_again ${JSON.stringify([day.saved, day.now, day.elsewhereChanged])}`
    default: return day.mark
  }
}

export function dayState(i: DayInput): DayState {
  const waitingFor = i.request && i.request.status !== 'answered' ? i.request.kind : i.saved?.needs[0]
  if (waitingFor) return { mark: 'waiting', kind: waitingFor }
  if (i.saved) return lookAgain(i, i.saved) ?? savedState(i.saved)
  if (!i.inSpan) return { mark: 'blank' }
  return readDay(i.record, i.elsewhere, i)
}
