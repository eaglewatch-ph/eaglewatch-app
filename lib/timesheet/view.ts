// lib/timesheet/view.ts
//
// What the browser gets of one store: an allowlist, built field by field from the read and the worked-out state (never "the read minus
// something"). No order rows, nothing a check kept, no stamp, no other store. Client files import the TYPES only: the print needs
// node:crypto through store-state.
import type { DmcCellSoundoffIds } from '@/lib/dmc/cell-types'
import { isNoonPhtAnchor } from '@/lib/datetime/pht'
import { isNonWorkingStatus } from '@/lib/dtr/hours'
import { changedSinceCopy } from './copy'
import { clockHours, recordHours, restsOnNothing, setByHand, shownValue, type DayState, type DayValue } from './day-state'
import { printOf, type Line, type OpenItem, type ShiftState, type StoreCounts, type StoreState, type StoreStatus } from './store-state'
import type {
  DayKind, DayNeed, HistoryRow, How, KnownBy, Numeric, OffKind, OpenRequest, ReasonCode, RequestKind, Shift, StoreLevel, StoreRead,
} from './types'

/** A day as the browser gets it. A waiting day also carries the hours that wait: saved, or on record at this store. */
export type ViewDay = DayState & {
  held?: number
  /** The saved row's version, null when nobody saved the day; and what the day says (`shownValue`). A covering SA gets neither. */
  version?: number | null
  value?: string
  /** Worked hours here would rest on nothing (`restsOnNothing`): the page asks how the guard is known to have worked. */
  unbacked?: true
  /** A waiting day: what its saved row waits for, and on which shift. */
  waitsFor?: { needs: DayNeed[]; shift: Shift | null }
  /** The day's other half waits for head office at another store: the waiting mark, and no button. */
  waitsElsewhere?: true
}
export type ViewLine = Omit<Line, 'days'> & { days: ViewDay[] }

export type ViewRequest = {
  id: string
  kind: RequestKind
  date: string | null
  shift: Shift | null
  guardId: string | null
  status: 'open' | 'held'
  reason: ReasonCode | null
  note: string | null
  askedAt: string
  by: 'head_sa' | 'office' | null
  mayAnswer: boolean
  takeBack: boolean
  /** Two stores only. `id` and `store` are null where the viewer may not be told which: then only that there is one. */
  other?: { id: string | null; store: string | null; hours: number | null }
  /** Two stores only: this store asked, so 'here' means this store. */
  asked?: boolean
  /** Two stores only: no worked claim is left outside the asking store, so the question can be closed ('gone'). Null: this read cannot tell. */
  claimGone?: boolean | null
  /** Two stores only: the store on screen has a worked claim of its own on the guard that date. */
  claimedHere?: boolean
}

/** A day of the rounded list: what was typed against what is ordered, and the relief (`arrived` null: no report). */
export type RoundedDay = {
  guardId: string
  date: string
  shift: Shift
  typed: number
  ordered: number
  reason: string | null
  arrived: boolean | null
}
/** A saved day that says something else than the DMC's record; `dmc` null: nothing there. */
export type Difference = { guardId: string; date: string; page: DayValue; dmc: DayValue | null }

/** What the view names beside the read, loaded by the caller: people and stores by id, and the compare switch. */
export type ViewNames = { people?: Record<string, string>; stores?: Record<string, string>; compare?: boolean }

type Shared = {
  id: string
  halfStart: string
  /** The columns: every line's `days` follows this list. */
  dates: string[]
  lines: ViewLine[]
  names: Record<string, string>
  period: { status: 'open' | 'checked'; by: string | null; at: string | null } | null
}

/** A store the viewer only covers: the lines of the covered dates, names and period. */
export type CoveredView = Shared & { level: 'cover'; canWrite: false }

export type FullView = Shared & {
  level: Exclude<StoreLevel, 'cover'>
  canWrite: boolean
  /** The store's client: the guard picker offers that client's guards. */
  clientId: string
  /** The shift lengths saved for a store with no order on file, this half month. */
  noOrder: { ds: number | null; ns: number | null }
  print: string
  status: StoreStatus
  shifts: ShiftState[]
  items: OpenItem[]
  counts: StoreCounts
  ownGuards: string[]
  usualShift: Record<string, Shift>
  offers: { guardId: string | null; name: string; slot: number }[]
  /** Added by hand to this store this half month; `id` is what taking off sends. */
  added: { id: string; guardId: string; from: string; to: string }[]
  silent: { guardId: string; before: [boolean, boolean]; soundedNow: boolean }[]
  requests: ViewRequest[]
  rounded: RoundedDay[]
  differences: Difference[]
  /** The saved days that were set by hand (`setByHand`), on the lines shown. No note. */
  byHand: ByHandDay[]
  /** Typed into the sheet by hand to compare: no Copy. */
  compare: boolean
  copied: { by: string | null; at: string; changed: boolean } | null
}

export type StoreView = CoveredView | FullView

export type ByHandDay = { guardId: string; date: string; kind: DayKind; hours: number | null; how: How; knownBy: KnownBy | null }

const numberOf = (n: Numeric | null | undefined): number | null => (n == null ? null : Number(n))

const lineOf = (line: ViewLine, keep: number[]): ViewLine => ({
  guardId: line.guardId,
  group: line.group,
  days: keep.map((i) => line.days[i]),
  total: line.total,
  own: line.own,
  unclear: line.unclear,
})

function held(read: StoreRead, guardId: string, date: string): number | null {
  const saved = read.facts.days.find((d) => d.guard_id === guardId && d.work_date === date)
  if (saved) return saved.kind === 'worked' ? Number(saved.hours) : null
  const record = read.facts.records.find((r) => r.guard_id === guardId && r.work_date === date)
  return record && !isNonWorkingStatus(record.status) ? recordHours(record) : null
}

const withHeld = (read: StoreRead, dates: string[], line: Line): ViewLine => ({
  ...line,
  days: line.days.map((day, i) => {
    const hours = day.mark === 'waiting' ? held(read, line.guardId, dates[i]) : null
    return hours === null ? day : { ...day, held: hours }
  }),
})

/**
 * For the days of a viewer who may write: what a press sends back as `shown`, whether worked hours would rest on nothing, what a waiting
 * saved day waits for, and the days that wait at another store.
 */
function shownDays(read: StoreRead, dates: string[], line: ViewLine): ViewLine {
  const mine = <T extends { guard_id: string }>(rows: T[]) => rows.filter((r) => r.guard_id === line.guardId)
  const saved = new Map(mine(read.facts.days).map((d) => [d.work_date, d]))
  const records = new Map(mine(read.facts.records).map((r) => [r.work_date, r]))
  const elsewhere = mine(read.facts.elsewhere)
  const waits = new Set(read.here_waits?.filter((w) => w.guard_id === line.guardId).map((w) => w.work_date))
  return {
    ...line,
    days: line.days.map((day, i) => {
      const row = saved.get(dates[i])
      return {
        ...day,
        version: row?.version ?? null,
        value: shownValue(day),
        ...(restsOnNothing(records.get(dates[i]), row, elsewhere.filter((e) => e.work_date === dates[i])) ? { unbacked: true as const } : {}),
        ...(day.mark === 'waiting' && row?.needs.length ? { waitsFor: { needs: row.needs, shift: row.shift } } : {}),
        ...(waits.has(dates[i]) ? { waitsElsewhere: true as const } : {}),
      }
    }),
  }
}

/** The days a press can accept the ordered hours for: never the viewer's own, nor one that waits. */
function roundedDays(read: StoreRead, dates: string[], lines: ViewLine[]): RoundedDay[] {
  return lines.flatMap((line) => (line.own ? [] : line.days.flatMap((day, i): RoundedDay[] => {
    if (day.mark !== 'round' || day.waitsElsewhere) return []
    const reasons = read.facts.relief
      .filter((r) => r.guard_id === line.guardId && r.work_date === dates[i])
      .flatMap((r) => (r.reason ? [r.reason] : []))
    return [{
      guardId: line.guardId, date: dates[i], shift: day.shift, typed: day.typed, ordered: day.ordered,
      reason: reasons.join('; ') || null, arrived: day.relief,
    }]
  })))
}

function differences(read: StoreRead, onLines: Set<string>): Difference[] {
  const records = new Map(read.facts.records.map((r) => [`${r.guard_id}|${r.work_date}`, r]))
  return read.facts.days.flatMap((d): Difference[] => {
    if (!onLines.has(d.guard_id)) return []
    const record = records.get(`${d.guard_id}|${d.work_date}`)
    const page: DayValue = { kind: d.kind, shift: d.shift, hours: d.hours === null ? null : Number(d.hours) }
    const dmc: DayValue | null = !record ? null
      : isNonWorkingStatus(record.status) ? { kind: record.status as OffKind, shift: null, hours: null }
      : { kind: 'worked', shift: record.shift, hours: recordHours(record) }
    // "Other store" counts nothing here, and neither does a day the DMC does not have.
    const same = dmc ? dmc.kind === page.kind && dmc.shift === page.shift && dmc.hours === page.hours : page.kind === 'other_store'
    return same ? [] : [{ guardId: d.guard_id, date: d.work_date, page, dmc }]
  })
}

const byHand = (read: StoreRead, onLines: Set<string>): ByHandDay[] =>
  read.facts.days.filter((d) => onLines.has(d.guard_id) && setByHand(d)).map((d) => ({
    guardId: d.guard_id, date: d.work_date, kind: d.kind, hours: d.hours === null ? null : Number(d.hours), how: d.how,
    knownBy: d.known_by,
  }))

/** The other side of a two-store question, as far as the read let the viewer see it. */
function twoStores(read: StoreRead, q: OpenRequest, names: ViewNames): Pick<ViewRequest, 'other' | 'asked' | 'claimGone' | 'claimedHere'> {
  const { facts } = read
  const asked = q.detachment_id === read.detachment_id
  const otherId = asked ? q.other_detachment_id : q.detachment_id
  // Named, with its id and hours, only when the caller looked the name up, which it does only for an id the read left visible.
  const store = otherId ? (names.stores?.[otherId] ?? null) : null
  const id = store === null ? null : otherId
  const here = (r: { guard_id: string; work_date: string }) => r.guard_id === q.guard_id && r.work_date === q.work_date
  const claims = facts.elsewhere.filter((e) => here(e) && e.kind === 'worked')
  const hours = id ? claims.find((e) => e.detachment_id === id)?.hours : null
  // From the store that asked, any other store's worked row is the claim. From the other one, its own day is it.
  const own = facts.days.find(here)
  const claimedHere = own ? own.kind === 'worked' : facts.records.find(here)?.status === 'present'
  // The read looks at other stores only for guards on this store's list: off it, no claim shown does not mean none.
  const listed = facts.roster.some((s) => s.guard_id === q.guard_id)
  return {
    other: { id, store, hours: hours == null ? null : Number(hours) },
    asked,
    claimedHere,
    claimGone: asked
      ? (listed ? !claims.length : null)
      : !q.detachment_id || claimedHere || claims.some((e) => e.detachment_id !== q.detachment_id) ? false : listed ? true : null,
  }
}

/** The names of these guards and no others. */
const namesOf = (read: StoreRead, guardIds: (string | null)[]): Record<string, string> =>
  Object.fromEntries(guardIds.flatMap((id) => (id && read.names[id] !== undefined ? [[id, read.names[id]] as const] : [])))

export function toView(read: StoreRead, state: StoreState, names: ViewNames = {}): StoreView {
  const { facts, level } = read
  const nameOf = (id: string | null | undefined) => (id && level !== 'cover' ? (names.people?.[id] ?? null) : null)
  const period = facts.period
    ? { status: facts.period.status, by: nameOf(facts.period.checked_by), at: facts.period.checked_at }
    : null
  const shared = { id: read.detachment_id, halfStart: facts.half_start, period }

  if (level === 'cover') {
    const keep = state.dates.flatMap((date, i) => (facts.served.includes(date) ? [i] : []))
    const lines = state.lines.map((l) => lineOf(withHeld(read, state.dates, l), keep)).filter((l) => l.days.some((d) => d.mark !== 'blank'))
    return {
      ...shared, level, canWrite: false, dates: keep.map((i) => state.dates[i]), lines,
      names: namesOf(read, lines.map((l) => l.guardId)),
    }
  }

  const keep = state.dates.map((_, i) => i)
  const lines = state.lines.map((l) => shownDays(read, state.dates, lineOf(withHeld(read, state.dates, l), keep)))
  const onLines = new Set(lines.map((l) => l.guardId))
  const offers = read.offers.map((o) => ({ guardId: o.guard_id, name: o.name, slot: o.slot }))
  const requests = facts.requests.flatMap((q): ViewRequest[] => {
    if (q.status === 'answered') return []
    const answer = read.answers[q.id]
    return [{
      id: q.id, kind: q.kind, date: q.work_date, shift: q.shift, guardId: q.guard_id, status: q.status, reason: q.reason, note: q.note,
      askedAt: q.asked_at, by: answer?.by ?? null, mayAnswer: !!answer?.may, takeBack: !!answer?.take_back,
      ...(q.kind === 'two_stores' ? twoStores(read, q, names) : {}),
    }]
  })
  const added = (read.added ?? []).map((a) => ({ id: a.id, guardId: a.guard_id, from: a.from_date, to: a.to_date }))
  const offered = offers.flatMap((o) => (o.guardId ? [o.guardId] : []))

  return {
    ...shared,
    level,
    canWrite: read.can_write,
    clientId: facts.store.client_id,
    noOrder: { ds: numberOf(facts.period?.no_order?.ds), ns: numberOf(facts.period?.no_order?.ns) },
    print: printOf(state),
    status: state.status,
    dates: [...state.dates],
    lines,
    shifts: state.shifts,
    items: state.items,
    counts: state.counts,
    names: namesOf(read, [...onLines, ...added.map((a) => a.guardId), ...state.items.map((i) => i.guardId), ...requests.map((q) => q.guardId)]),
    ownGuards: read.own_guard_ids.filter((id) => onLines.has(id)),
    usualShift: Object.fromEntries(Object.entries(read.usual_shift).filter(([id]) => onLines.has(id) || offered.includes(id))),
    offers,
    added,
    silent: facts.silent
      .filter((s) => onLines.has(s.guard_id))
      .map((s) => ({ guardId: s.guard_id, before: s.before, soundedNow: s.sounded_now })),
    requests,
    rounded: roundedDays(read, state.dates, lines),
    differences: differences(read, onLines),
    byHand: byHand(read, onLines),
    compare: !!names.compare,
    copied: facts.period?.copied_at
      ? {
          by: nameOf(facts.period.copied_by),
          at: facts.period.copied_at,
          changed: changedSinceCopy(state, facts.period.copied_print ?? ''),
        }
      : null,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// One date of a store, for the One day view. Its own allowlist: what that view and the opened day use, and nothing of the half month.

export type ShiftNumbers = Pick<
  ShiftState,
  'date' | 'shift' | 'orderedHours' | 'limitHours' | 'claimed' | 'waiting' | 'short' | 'over'
>
/** What beside the numbers says how a shift stands: its open items, and the requests that name no guard. */
export type ShiftNotes = {
  items: Pick<OpenItem, 'kind' | 'date' | 'shift'>[]
  requests: Pick<ViewRequest, 'guardId' | 'date' | 'shift' | 'by'>[]
}

export type OneDayLine = { guardId: string; day: ViewDay; unclear: boolean }

type OneDayShared = { id: string; date: string; lines: OneDayLine[]; names: Record<string, string> }

export type OneDayStore =
  | (OneDayShared & { level: 'cover' })
  | (OneDayShared & ShiftNotes & { level: Exclude<StoreLevel, 'cover'>; shifts: ShiftNumbers[] })

const SHIFT_ITEMS: ReadonlySet<OpenItem['kind']> = new Set(['shift_short', 'shift_over', 'shift_hours'])

/** null: the store's view does not hold the date (a covering SA who does not cover it). */
export function toOneDay(view: StoreView, date: string): OneDayStore | null {
  const at = view.dates.indexOf(date)
  if (at < 0) return null
  const lines = view.lines
    .map((l): OneDayLine => ({ guardId: l.guardId, day: l.days[at], unclear: l.unclear }))
    .filter((l) => l.day.mark !== 'blank')
  const names = Object.fromEntries(lines.flatMap((l) => (l.guardId in view.names ? [[l.guardId, view.names[l.guardId]]] : [])))
  const shared = { id: view.id, date, lines, names }
  if (view.level === 'cover') return { ...shared, level: view.level }
  return {
    ...shared,
    level: view.level,
    shifts: view.shifts
      .filter((s) => s.date === date)
      .map((s) => ({
        date: s.date, shift: s.shift, orderedHours: s.orderedHours, limitHours: s.limitHours, claimed: s.claimed, waiting: s.waiting,
        short: s.short, over: s.over,
      })),
    items: view.items
      .filter((i) => i.date === date && SHIFT_ITEMS.has(i.kind))
      .map((i) => ({ kind: i.kind, date: i.date, shift: i.shift })),
    requests: view.requests
      .filter((q) => q.date === date && !q.guardId)
      .map((q) => ({ guardId: q.guardId, date: q.date, shift: q.shift, by: q.by })),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// One opened day. Built field by field like the store, and only for a guard and date the store's view already shows.

/** A time on the record. `not_recorded`: the noon stamp that stands for a time the office filled in without one. */
export type RecordTime = string | 'not_recorded' | null

export type DayDetail = {
  record: { status: string; hours: number | null; clock: number | null; start: RecordTime; end: RecordTime } | null
  /** The order of the day's shift, or of both when the shift is not known. Empty for a covering SA. */
  orders: { shift: Shift; posts: number; hours: number | null }[]
  relief: { arrived: boolean; reason: string | null } | null
  set: { how: How; at: string; by: string | null; reason: ReasonCode | null; knownBy: KnownBy | null; note: string | null } | null
  /** One per row another store has for the day. `store` is null where the viewer may not be told which store. */
  elsewhere: { kind: 'worked' | OffKind; store: string | null }[]
}

export type DayHistory = {
  at: string
  by: string | null
  action: string
  kind: DayKind | null
  hours: number | null
  shift: Shift | null
  reason: ReasonCode | null
  knownBy: KnownBy | null
  note: string | null
}

/**
 * What opening a day answers. `soundoffIds`: the sound-offs filed at this store; the card loads them itself. `day`, `requests` and
 * `unclear` are of the same read as the detail: the store on screen may be older.
 */
export type DayReply = {
  soundoffIds: DmcCellSoundoffIds
  detail: DayDetail
  history: DayHistory[]
  day: ViewDay
  /** The open requests of this guard and date; none for a covering SA. */
  requests: ViewRequest[]
  unclear: boolean
}

const timeOf = (at: string | null): RecordTime => (!at ? null : isNoonPhtAnchor(at) ? 'not_recorded' : at)

/** `names.stores`: by id, the names of the other stores the read left visible. `names.setBy`: who saved the day. */
export function toDayDetail(
  read: StoreRead,
  state: StoreState,
  guardId: string,
  date: string,
  names: { stores: Record<string, string>; setBy: string | null },
): DayDetail {
  const { facts } = read
  const here = <T extends { guard_id: string; work_date: string }>(rows: T[]) =>
    rows.filter((r) => r.guard_id === guardId && r.work_date === date)
  const [record] = here(facts.records)
  const [saved] = here(facts.days)
  const relief = here(facts.relief)
  const off = !!record && isNonWorkingStatus(record.status)
  const clock = record ? clockHours(record) : null

  const shift = (saved?.kind === 'worked' ? saved.shift : record?.shift) ?? read.usual_shift[guardId] ?? null
  const orders = (['DS', 'NS'] as const)
    .filter((s) => read.level !== 'cover' && (!shift || s === shift))
    .flatMap((s) => {
      const row = state.shifts.find((x) => x.date === date && x.shift === s)
      if (row) return [{ shift: s, posts: row.orderedPosts, hours: row.orderedHours }]
      // A shift with nothing ordered and nothing on it has no row in the state.
      return shift ? [{ shift: s, posts: 0, hours: 0 }] : []
    })

  return {
    record: record
      ? {
          status: record.status,
          hours: off ? null : recordHours(record),
          clock: clock === null ? null : Math.round(clock * 100) / 100,
          start: timeOf(record.time_in),
          end: timeOf(record.time_out),
        }
      : null,
    orders,
    relief: relief.length
      ? { arrived: relief.every((r) => r.arrived), reason: relief.flatMap((r) => (r.reason ? [r.reason] : [])).join('; ') || null }
      : null,
    set: saved
      ? { how: saved.how, at: saved.saved_at, by: names.setBy, reason: saved.reason, knownBy: saved.known_by, note: saved.note }
      : null,
    elsewhere: here(facts.elsewhere).map((e) => ({
      kind: e.kind,
      store: e.detachment_id ? (names.stores[e.detachment_id] ?? null) : null,
    })),
  }
}

export const toDayHistory = (rows: HistoryRow[]): DayHistory[] =>
  rows.map((r) => ({
    at: r.at,
    by: r.who,
    action: r.action,
    kind: r.kind,
    hours: r.hours === null ? null : Number(r.hours),
    shift: r.shift,
    reason: r.reason,
    knownBy: r.known_by,
    note: r.note,
  }))
