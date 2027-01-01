// lib/timesheet/build-write.ts
//
// What a press writes. The browser sends intent only (guard, date, the choice, and what the page showed); how a day came about, whether it
// is above the order and the shift totals are worked out here from a fresh read (#719). Pure, server side. Also the one place that words
// what the database refuses.
import { isNonWorkingStatus } from '@/lib/dtr/hours'
import { HOUR_STEP, KNOWN_BY_LABELS, MAX_HOURS, MIN_HOURS, ORDER_LENGTHS, REASON_LABELS } from './config'
import { recordHours, restsOnNothing, type DayValue } from './day-state'
import { approvedOn, type StoreState } from './store-state'
import type { DayKind, How, KnownBy, OffKind, Orders, ReasonCode, Rec, Shift, StoreRead } from './types'
import { toView, type ViewDay } from './view'

export type DayChoice = 'ordered' | 'hours' | 'off' | 'keep' | 'use_new'
/** The day as the page showed it: `version` and `value` of the view's day, sent back unchanged. */
export type DayShown = { version: number | null; value: string }
/** One shift of one date as the page showed it: guards is `taken`, hours is `claimed + waiting`. */
export type ShiftShown = { guards: number; hours: number }

export type DayIntent = {
  guardId: string
  date: string
  choice: DayChoice
  /** Only where the page asks for it; else the day's own shift. */
  shift?: Shift
  /** For 'hours', and which ordered length for 'ordered' when the shift has two. */
  hours?: number
  offKind?: OffKind
  reason?: ReasonCode
  knownBy?: KnownBy
  note?: string
  shown: DayShown
}

/** One element of `p_days` / `p_day`. */
export type DayWrite = {
  guard_id: string
  work_date: string
  kind: DayKind
  shift: Shift | null
  hours: number | null
  how: How
  reason: ReasonCode | null
  known_by: KnownBy | null
  note: string | null
  over_order: boolean
  expect_version: number | null
}
/** One element of `p_over`: a shift's totals after the whole save, waiting days included. */
export type ShiftTotal = { work_date: string; shift: Shift; guards: number; hours: number }
export type RecordRow = Pick<DayWrite, 'guard_id' | 'work_date' | 'kind' | 'shift' | 'hours'> & { how: 'record' }

type Refusal = { error: string }

const SHIFTS = ['DS', 'NS'] as const
export const NOTE_MAX = 200

export const CANNOT_CHANGE = "You can't change this store."
export const STORE_CHANGED = 'Somebody changed this store while you were working. Look at it again, then save.'
export const DID_NOT_GO = 'That did not go through. Try again.'
export const OTHER_HALF = 'Waits for head office at the other store.'

/** Every `why` a write function can refuse with. */
const WHY: Record<string, string> = {
  dar_owned: "The DAR holds this store's hours. Change them there.",
  own_line: 'Nobody settles their own hours. The head SA or head office does this line.',
  checked: 'This store is checked. Open it again to change it.',
  not_on_list: "That guard is not on this store's list that day.",
  not_yet: 'That day has not come yet.',
  waiting: 'This waits for an answer. Wait for it, or take it back first.',
  over_order: 'This would put the shift above what was checked. Open the store again first.',
  moved_on: 'These days have changed since, so there is nothing to undo. Look at the store again.',
  has_days: 'This guard has saved days in these dates, so they stay on the list.',
  not_in_pool: 'That guard cannot be added to this store.',
  not_over: 'This half month is not over yet.',
  moved: "A guard's record changed after the day was saved. Settle that day first.",
  not_the_record: 'A day no longer matches the record. Open the store and set that day by hand.',
  incomplete: 'Not every day of this store is settled yet.',
  not_checked: 'Check the store before copying it.',
  compare_store: 'This store is typed by hand to compare, so it is not copied.',
}

/** The sentence for a reply of a write function that is not `ok`. */
export function replyText(reply: { status: string; why?: string }): string {
  if (reply.status === 'changed') return STORE_CHANGED
  if (reply.status === 'two_stores') return 'This guard is on record at another store that day. Send it to the head SA.'
  return (reply.why && WHY[reply.why]) || DID_NOT_GO
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// What the page showed against what is there now

/** A day's value in the words the page uses. */
function dayWords(day: ViewDay): string {
  switch (day.mark) {
    case 'count': return String(day.hours)
    case 'round': return String(day.typed)
    case 'decide': return day.hours === null ? 'no hours' : String(day.hours)
    case 'off': return day.why === 'leave' ? 'on leave' : day.why === 'absent' ? 'absent' : 'day off'
    case 'half': return day.side === 'no_end' ? 'No End' : 'No Start'
    case 'elsewhere': return 'other store'
    case 'waiting': return 'it waits for an answer'
    case 'look_again': return day.now?.hours != null ? String(day.now.hours) : 'look again'
    default: return 'nothing on record'
  }
}

/** null: the day still says what the page showed. */
export function changedSince(day: ViewDay, shown: DayShown | undefined): string | null {
  if (shown && day.value === shown.value && day.version === shown.version) return null
  return `This day changed since you opened it. It now says ${dayWords(day)}.`
}

/** The view's day of one guard and date, or null where the viewer has none that takes a press. */
export function viewDay(read: StoreRead, state: StoreState, guardId: string, date: string): ViewDay | null {
  const view = toView(read, state)
  if (view.level === 'cover') return null
  const day = view.lines.find((l) => l.guardId === guardId)?.days[view.dates.indexOf(date)]
  return day && day.mark !== 'blank' ? day : null
}

/** Two decimals: hours are added up from numbers the database holds with two. */
const round = (n: number) => Math.round(n * 100) / 100

export function shiftShown(state: StoreState, date: string, shift: Shift): ShiftShown {
  const row = state.shifts.find((s) => s.date === date && s.shift === shift)
  return { guards: row?.taken ?? 0, hours: round((row?.claimed ?? 0) + (row?.waiting ?? 0)) }
}

export const sameShift = (a: ShiftShown, b: ShiftShown | undefined): boolean =>
  !!b && a.guards === b.guards && round(a.hours) === round(b.hours)

// ---------------------------------------------------------------------------------------------------------------------------------------
// The days of one press

const NOT_COMPLETE = "The guard's record is not complete yet. Pick the hours."

/** The time record as a value; null with half a sound-off, no hours or no shift. */
function recordValue(rec: Rec): DayValue | null {
  if (isNonWorkingStatus(rec.status)) return { kind: rec.status as OffKind, shift: null, hours: null }
  const hours = recordHours(rec)
  if (!rec.time_in !== !rec.time_out || hours === null || !rec.shift) return null
  return { kind: 'worked', shift: rec.shift, hours }
}

const sameValue = (a: DayValue | null, b: DayValue) => !!a && a.kind === b.kind && a.shift === b.shift && a.hours === b.hours
const OFF = (kind: OffKind | 'other_store'): DayValue => ({ kind, shift: null, hours: null })

type Draft = {
  intent: DayIntent
  value: DayValue
  how: How
  reason: ReasonCode | null
  knownBy: KnownBy | null
  note: string | null
  /** The saved row's worked hours on record as counting, for "Keep on an approved 12.5". */
  counted: { shift: Shift; hours: number } | null
  version: number | null
}

function draftDay(state: StoreState, read: StoreRead, view: ReturnType<typeof toView>, i: DayIntent): Draft | Refusal {
  const { facts } = read
  const day = view.lines.find((l) => l.guardId === i.guardId)?.days[view.dates.indexOf(i.date)]
  if (!day || day.mark === 'blank') return { error: WHY.not_on_list }
  const here = (row: { guard_id: string; work_date: string }) => row.guard_id === i.guardId && row.work_date === i.date
  if (read.here_waits?.some(here)) return { error: OTHER_HALF }
  const changed = changedSince(day, i.shown)
  if (changed) return { error: changed }
  if (day.mark === 'waiting') return { error: WHY.waiting }

  const record = facts.records.find(here) ?? null
  const saved = facts.days.find(here) ?? null
  const elsewhere = facts.elsewhere.filter(here)
  const claimedElsewhere = elsewhere.some((e) => e.kind === 'worked')
  const savedValue: DayValue | null = saved
    ? { kind: saved.kind, shift: saved.shift, hours: saved.hours === null ? null : Number(saved.hours) }
    : null
  /** What the other stores say, where this store says nothing itself. */
  const fromElsewhere = claimedElsewhere ? OFF('other_store') : elsewhere.length ? OFF(elsewhere[0].kind as OffKind) : null

  let value: DayValue
  if (i.choice === 'off') {
    value = OFF(i.offKind ?? 'day_off')
  } else if (i.choice === 'keep') {
    const held = savedValue ?? (record ? recordValue(record) : fromElsewhere)
    if (!held) return { error: record ? NOT_COMPLETE : 'There is nothing to keep on this day.' }
    value = held
  } else if (i.choice === 'use_new') {
    const live = record ? recordValue(record) : claimedElsewhere ? OFF('other_store') : null
    if (!live) return { error: record ? NOT_COMPLETE : "The guard's record is gone. Keep what you saved, or pick the hours." }
    value = live
  } else {
    const short = state.shifts.filter((s) => s.date === i.date && s.orderedPosts > s.taken)
    const shift =
      i.shift ?? savedValue?.shift ?? record?.shift ?? read.usual_shift[i.guardId] ?? (short.length === 1 ? short[0].shift : null)
    if (!shift) return { error: 'Pick the shift.' }
    let hours = i.hours
    if (i.choice === 'ordered') {
      const row = state.shifts.find((s) => s.date === i.date && s.shift === shift)
      const lengths = row ? row.lengths : [...ORDER_LENGTHS]
      hours ??= day.mark === 'round' ? day.ordered : lengths?.length === 1 ? lengths[0] : undefined
      if (hours !== undefined && lengths && !lengths.includes(hours)) return { error: 'Pick one of the ordered hours.' }
    }
    if (hours === undefined) return { error: 'Pick the hours.' }
    value = { kind: 'worked', shift, hours }
  }
  if (value.kind === 'worked') {
    const hours = value.hours!
    if (!(hours >= MIN_HOURS && hours <= MAX_HOURS && Number.isInteger(hours / HOUR_STEP))) {
      return { error: `Pick hours from ${MIN_HOURS} to ${MAX_HOURS}, in half hours.` }
    }
  }

  // `kept` only for the value that is held: saved, else the record (else what the other stores say).
  const held = savedValue ?? (record ? recordValue(record) : fromElsewhere)
  const how: How =
    i.choice === 'use_new' ? 'new_record'
    : !record && !saved && !elsewhere.length ? 'filled'
    : sameValue(held, value) ? 'kept'
    : day.mark === 'round' && value.hours === day.ordered && value.shift === day.shift ? 'rounded'
    : 'changed'
  // A day that stays as it is keeps why, how it was known and the note.
  const kept = how === 'kept' ? saved : null
  // Hours saved with no record behind them keep how they were known while they stay hours, and the note that "other" needs.
  const byHand = !record && saved?.kind === 'worked' && value.kind === 'worked' ? saved : null
  const knownBy = i.knownBy ?? kept?.known_by ?? byHand?.known_by ?? null
  const reason = i.reason ?? kept?.reason ?? null
  const note = i.note?.trim() || kept?.note || (!i.knownBy && byHand?.known_by === 'other' ? byHand.note : null)
  if (value.kind === 'worked' && !knownBy && restsOnNothing(record, saved, elsewhere)) return { error: 'Say how you know this guard worked.' }
  if ((reason === 'other' || knownBy === 'other') && !note) return { error: 'Write it down in the note.' }

  const counted = saved?.kind === 'worked' && saved.shift && !saved.needs.length ? { shift: saved.shift, hours: Number(saved.hours) } : null
  return { intent: i, value, how, reason, knownBy, note, counted, version: saved?.version ?? null }
}

/** "Both posts are taken that day." */
const taken = (posts: number): string =>
  posts === 0 ? 'No post is ordered on that shift.'
  : posts === 1 ? 'The post is taken that day.'
  : posts === 2 ? 'Both posts are taken that day.'
  : `All ${posts} posts are taken that day.`

export function buildDays(
  state: StoreState,
  read: StoreRead,
  intent: DayIntent[],
): { days: DayWrite[]; over: ShiftTotal[] } | Refusal {
  const view = toView(read, state)
  if (view.level === 'cover') return { error: CANNOT_CHANGE }
  const drafts: Draft[] = []
  for (const i of intent) {
    const draft = draftDay(state, read, view, i)
    if ('error' in draft) return draft
    // A shift sent up with no guard named takes no save, on any of its days.
    const shifts = [
      draft.value.shift,
      read.facts.days.find((d) => d.guard_id === i.guardId && d.work_date === i.date)?.shift,
      read.facts.records.find((r) => r.guard_id === i.guardId && r.work_date === i.date)?.shift,
    ]
    const sentUp = read.facts.requests.some(
      (q) => q.status !== 'answered' && q.kind === 'sent_up' && !q.guard_id && q.work_date === i.date && shifts.includes(q.shift),
    )
    if (sentUp) return { error: WHY.waiting }
    drafts.push(draft)
  }

  const oldOf = (d: Draft) => state.posts[`${d.intent.guardId}|${d.intent.date}`] ?? { shift: null, hours: 0 }

  /** One shift before the press, after it, and its limit. */
  function shiftAfter(date: string, shift: Shift) {
    const row = state.shifts.find((s) => s.date === date && s.shift === shift)
    const before = shiftShown(state, date, shift)
    const after = { ...before }
    for (const d of drafts) {
      if (d.intent.date !== date) continue
      const old = oldOf(d)
      if (old.shift === shift) {
        after.guards -= 1
        after.hours -= old.hours
      }
      if (d.value.shift === shift) {
        after.guards += 1
        after.hours += d.value.hours!
      }
    }
    after.hours = round(after.hours)
    // A shift with no row has nothing ordered and nothing on it.
    return {
      before,
      after,
      orderedPosts: row?.orderedPosts ?? 0,
      limitPosts: row?.limitPosts ?? 0,
      limitHours: row ? row.limitHours : 0,
      lengths: row ? row.lengths : [...ORDER_LENGTHS],
      dutyOver: !!row?.dutyOver,
    }
  }

  const days: DayWrite[] = []
  const over = new Map<string, ShiftTotal>()
  for (const d of drafts) {
    const { guardId, date } = d.intent
    const { kind, shift, hours } = d.value
    let overOrder = false

    if (kind === 'worked') {
      const s = shiftAfter(date, shift!)
      if (d.how === 'filled' && s.after.guards > s.limitPosts) {
        const next = view.level === 'sa' ? 'Send it to the head SA if this guard worked too.' : 'If this guard worked too, the order must go up first.'
        return { error: `${taken(s.limitPosts)} ${next}` }
      }
      const withinLimit = s.after.guards <= s.limitPosts && (s.limitHours === null || s.after.hours <= s.limitHours)
      const approved =
        d.counted?.shift === shift && d.counted!.hours >= hours! && approvedOn(read.facts.requests, date, shift!).any && withinLimit
      const longGuard = !!s.lengths && hours! > Math.max(...s.lengths) && !approved
      // Only a day that adds to the shift: lowering one of three guards must not send that day to office.
      const old = oldOf(d)
      const raises = old.shift !== shift || hours! > old.hours
      const above =
        (s.after.guards > s.limitPosts && s.after.guards > s.before.guards) ||
        (s.limitHours !== null && s.after.hours > s.limitHours && s.after.hours > s.before.hours)
      overOrder = longGuard || (raises && above)
      if (!d.reason && (overOrder || !(s.lengths ?? [...ORDER_LENGTHS]).includes(hours!))) {
        return {
          error: overOrder ? 'Pick a reason. These hours go to head office.' : 'Pick a reason. These are not the ordered hours.',
        }
      }
      if (overOrder) over.set(`${date}|${shift}`, { work_date: date, shift: shift!, ...s.after })
    } else if (d.how === 'filled') {
      const short = SHIFTS.some((k) => {
        const s = shiftAfter(date, k)
        const empty = read.facts.empty_posts.find((p) => p.work_date === date && p.shift === k)?.posts ?? 0
        // As on the page: a shift is not short before its duty is over.
        return s.dutyOver && s.orderedPosts - s.after.guards - empty > 0
      })
      if (short) return { error: 'A shift is short that day. Fill it, or say the post was empty, before marking anyone off.' }
    }

    days.push({
      guard_id: guardId, work_date: date, kind, shift, hours, how: d.how, reason: d.reason, known_by: d.knownBy, note: d.note,
      over_order: overOrder, expect_version: d.version,
    })
  }
  return { days, over: [...over.values()] }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The check

/**
 * What a check writes: a `record` row for every day on a line nobody saved, and what is ordered. SQL cannot see a rounded, half or
 * short-clock day, so this is the one place that stops such a day from being checked.
 */
export function buildCheck(state: StoreState, read: StoreRead): { days: RecordRow[]; orders: Orders } | Refusal {
  const notReady = { error: 'This store is not ready to check.' }
  if (state.status !== 'ready') return read.here_waits?.length ? { error: OTHER_HALF } : notReady
  const saved = new Set(read.facts.days.map((d) => `${d.guard_id}|${d.work_date}`))
  const days: RecordRow[] = []
  for (const line of state.lines) {
    for (const [i, day] of line.days.entries()) {
      const date = state.dates[i]
      if (day.mark === 'blank' || saved.has(`${line.guardId}|${date}`)) continue
      const value =
        day.mark === 'count' ? { kind: 'worked' as const, shift: day.shift, hours: day.hours }
        : day.mark === 'off' ? OFF(day.why)
        : day.mark === 'elsewhere' ? OFF('other_store')
        : null
      if (!value) return notReady
      days.push({ guard_id: line.guardId, work_date: date, ...value, how: 'record' })
    }
  }
  return { days, orders: state.orders }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// What the browser's arguments may be

export const isShift = (v: unknown): v is Shift => v === 'DS' || v === 'NS'
export const isReason = (v: unknown): v is ReasonCode => typeof v === 'string' && Object.hasOwn(REASON_LABELS, v)
export const isKnownBy = (v: unknown): v is KnownBy => typeof v === 'string' && Object.hasOwn(KNOWN_BY_LABELS, v)
export const isNote = (v: unknown): v is string | null | undefined => v == null || (typeof v === 'string' && v.length <= NOTE_MAX)
