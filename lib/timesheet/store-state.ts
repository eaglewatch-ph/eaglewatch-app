// lib/timesheet/store-state.ts
//
// One store's half month, worked out from the read: the days (day-state.ts), the shifts against their order, the totals, what is still
// open and the store's status. Pure: `now` comes in from the server, nothing here reads a clock.
//
// The LIMIT of a shift is the larger of the order and what office approved for that date and shift, in guards and in hours. Above it is
// always open, and hours above it are in no total.
import { createHash } from 'node:crypto'
import { addHoursToTime, expectedShiftWindows, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { phtDateOf, phtLocalToIso } from '@/lib/datetime/pht'
import { shiftWindowIfPost, storeDutyOnDate, type DutyDetachment } from '@/lib/dmc/store-duty-info'
import { dtrEntryHours, isNonWorkingStatus } from '@/lib/dtr/hours'
import type { IdofEntry } from '@/types/master-lists'
import { END_GRACE_MINUTES, ORDER_LENGTHS } from './config'
import { dayState, orderedLengths, setByHand, type DayState } from './day-state'
import { halfDates } from './half-month'
import type { OpenRequest, Orders, Period, Rec, RosterSpan, SavedDay, Shift, StoreFacts, StoreRead, StoreRow } from './types'

export type StoreStatus = 'to_settle' | 'up_to_date' | 'ready' | 'checked' | 'look_again'
export type LineGroup = Shift | 'reliever'

export type Line = { guardId: string; group: LineGroup; days: DayState[]; total: number; own: boolean; unclear: boolean }

/** `claimed`, `counted` and `waiting` are hours; `taken`, `short` and `over` are guards. */
export type ShiftState = {
  date: string
  shift: Shift
  orderedPosts: number
  /** null: no order on file and none given yet. */
  orderedHours: number | null
  /** The guard lengths ordered, shortest first; null when they are not known. */
  lengths: number[] | null
  limitPosts: number
  limitHours: number | null
  taken: number
  claimed: number
  counted: number
  waiting: number
  short: number
  over: number
  /** The shift's duty has ended, its grace included. */
  dutyOver: boolean
  /** When the "post was empty" answer shown was saved; null: there is none. */
  emptySavedAt: string | null
}

export type ItemKind =
  | 'look_again' | 'missing' | 'half' | 'round' | 'decide' | 'shift_short' | 'shift_over' | 'shift_hours' | 'no_order' | 'waiting'
  | 'own_line'

export type OpenItem = {
  kind: ItemKind
  date: string | null
  guardId: string | null
  shift: Shift | null
  greyed: boolean
  requestId: string | null
}

export type StoreCounts = { missing: number; decide: number; silentGuards: number; handDays: number; roundedDays: number; waiting: number }

export type StoreState = {
  status: StoreStatus
  /** The columns: every line's `days` follows this list. */
  dates: string[]
  lines: Line[]
  shifts: ShiftState[]
  items: OpenItem[]
  counts: StoreCounts
  /** What a check stores. */
  orders: Orders
  /** By 'guard|date': the post the day takes, and its hours that count or wait for an answer. Only days with either. */
  posts: Record<string, { shift: Shift | null; hours: number }>
}

/** A store with no served day in the half month is not listed. */
export const servedStores = (rows: StoreRow[]): StoreRow[] => rows.filter((row) => row.served)

const SHIFTS = ['DS', 'NS'] as const
const DUTY_KEY = { DS: 'ds', NS: 'ns' } as const
const HOUR_MS = 3_600_000
/** Day marks a person still has to act on. */
const UNSETTLED: ReadonlySet<DayState['mark']> = new Set(['missing', 'half', 'decide', 'look_again', 'round'])

// ---------------------------------------------------------------------------------------------------------------------------------------
// The order

type ShiftOrder = {
  posts: number
  hours: number | null
  /** The guard lengths ordered; null when they are not known. */
  lengths: number[] | null
  /** Hours from the duty date's midnight to the shift's end. */
  endH: number
  /** Not known because there is no order on file and no window somebody set. */
  noOrder: boolean
}
type DayOrder = Record<Shift, ShiftOrder>

const windows = (det: DutyDetachment, idofs: IdofEntry[], date: string) =>
  expectedShiftWindows(
    {
      duty_ds_start: det.duty_ds_start ?? null, duty_ds_end: det.duty_ds_end ?? null,
      duty_ns_start: det.duty_ns_start ?? null, duty_ns_end: det.duty_ns_end ?? null,
      shift_cutoff_time: det.shift_cutoff_time ?? null,
    },
    idofs,
    { date },
  )

function shiftOrder(facts: StoreFacts, shift: Shift, date: string): ShiftOrder {
  const idofs = facts.idofs as unknown as IdofEntry[]
  // A served date is a day the store was running, whatever its status is today.
  let det: DutyDetachment = { ...facts.store, status: 'operational' }
  const served = facts.served.includes(date)
  const key = DUTY_KEY[shift]
  const posts = served ? (storeDutyOnDate(det, idofs, date)[key]?.count ?? 0) : 0

  const noPermanent = !idofCoversStore(idofs) && shiftWindowIfPost(det, idofs, key, date)?.source === 'derived'
  const given = Number(facts.period?.no_order?.[key] ?? 0)
  if (noPermanent && given > 0) {
    // The length an SA gave stands in for the window nobody set.
    const start = addHoursToTime('00:00', windows(det, idofs, date)[key].startH)
    det = { ...det, [`duty_${key}_start`]: start, [`duty_${key}_end`]: addHoursToTime(start, given) }
  }
  const day = windows(det, idofs, date)
  const window = day[key]
  // A night that starts before the store's day does starts after midnight, on the next date. Any other window already counts its own
  // midnight in endH.
  const endH = shift === 'NS' && window.startH < day.cutoffH ? window.endH + 24 : window.endH

  if (noPermanent && given <= 0) return { posts, hours: posts ? null : 0, lengths: null, endH, noOrder: true }
  const hours = served ? (storeDutyOnDate(det, idofs, date)[key]?.manhours ?? 0) : 0
  // With no post ordered the guard's hours are not in question, the shift is: it is above the order.
  const lengths = posts === 0 ? [...ORDER_LENGTHS] : noPermanent ? [given] : orderedLengths(posts, hours)
  return { posts, hours, lengths, endH, noOrder: false }
}

/** The instant a duty of `date` counts as over: its end plus the grace for a late End. */
const dutyEndMs = (date: string, endH: number): number =>
  Date.parse(phtLocalToIso(`${date}T00:00`)!) + endH * HOUR_MS + END_GRACE_MINUTES * 60_000

/** The latest shift end of a date, of the shifts with a post when there is one. */
function latestEnd(order: DayOrder): number {
  const posted = SHIFTS.filter((s) => order[s].posts > 0)
  return Math.max(...(posted.length ? posted : SHIFTS).map((s) => order[s].endH))
}

/** Head office's approved totals for one date and shift. */
export function approvedOn(requests: OpenRequest[], date: string, shift: Shift) {
  const rows = requests.filter((q) => q.kind === 'over_order' && q.answer === 'approve' && q.work_date === date && q.shift === shift)
  return {
    any: rows.length > 0,
    guards: Math.max(0, ...rows.map((q) => q.guards ?? 0)),
    hours: Math.max(0, ...rows.map((q) => Number(q.hours ?? 0))),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The days

type Worked = { shift: Shift; hours: number }
type Cell = {
  guardId: string
  date: string
  onList: boolean
  saved: SavedDay | null
  state: DayState
  /** The shift whose post this day takes. */
  takes: Shift | null
  /** Worked hours that wait for nobody, from the record or saved. */
  claim: Worked | null
  /** Worked hours that wait for an answer. */
  waits: Worked | null
}

const dayKey = (guardId: string, date: string) => `${guardId}|${date}`

function postTaken(state: DayState, saved: SavedDay | null, record: Rec | null): Shift | null {
  switch (state.mark) {
    case 'count':
    case 'round':
    case 'half':
      return state.shift
    case 'decide':
      return state.why === 'two_stores' ? null : state.shift
    case 'look_again':
      return saved?.kind === 'worked' ? saved.shift : state.now?.kind === 'worked' ? state.now.shift : null
    case 'waiting':
      return saved?.kind === 'worked' ? saved.shift : record && !isNonWorkingStatus(record.status) ? record.shift : null
    default:
      return null
  }
}

function readCells(r: StoreRead, guardIds: string[], orders: Map<string, DayOrder>, open: OpenRequest[], nowMs: number): Cell[] {
  const { facts } = r
  const records = new Map(facts.records.map((x) => [dayKey(x.guard_id, x.work_date), x]))
  const days = new Map(facts.days.map((x) => [dayKey(x.guard_id, x.work_date), x]))

  return guardIds.flatMap((guardId) =>
    [...orders].map(([date, order]): Cell => {
      const record = records.get(dayKey(guardId, date)) ?? null
      const saved = days.get(dayKey(guardId, date)) ?? null
      const relief = facts.relief.filter((x) => x.guard_id === guardId && x.work_date === date)
      const onList = facts.roster.some((s) => s.guard_id === guardId && s.from_date <= date && date <= s.to_date)
      const shift = record ? record.shift : (r.usual_shift[guardId] ?? null)
      let state = dayState({
        date,
        inSpan: onList,
        dutyOver: nowMs >= dutyEndMs(date, shift ? order[shift].endH : latestEnd(order)),
        lengths: { DS: order.DS.lengths, NS: order.NS.lengths },
        record,
        elsewhere: facts.elsewhere.filter((e) => e.guard_id === guardId && e.work_date === date),
        saved,
        request: open.find((q) => q.guard_id === guardId && q.work_date === date) ?? null,
        relief: relief.length ? { arrived: relief.every((x) => x.arrived) } : null,
      })

      // A saved day above today's order: the order was lowered after the save, and nobody approved the hours.
      const savedShift = saved?.kind === 'worked' ? saved.shift : null
      const lengths = savedShift ? order[savedShift].lengths : null
      const aboveOrder =
        !!savedShift && !!lengths && Number(saved!.hours) > Math.max(...lengths) && !approvedOn(facts.requests, date, savedShift).any
      if (aboveOrder && state.mark === 'count') state = { mark: 'decide', why: 'over', hours: state.hours, shift: state.shift }

      const takes = postTaken(state, saved, record)
      const claim =
        state.mark === 'count'
          ? { shift: state.shift, hours: state.hours }
          : // The saved number stands until somebody changes it, also while the record says something else.
            state.mark === 'look_again' && savedShift && !aboveOrder
            ? { shift: savedShift, hours: Number(saved!.hours) }
            : null
      const waits =
        state.mark === 'waiting' && takes
          ? { shift: takes, hours: savedShift ? Number(saved!.hours) : record ? dtrEntryHours(record) : 0 }
          : null
      return { guardId, date, onList, saved, state, takes, claim, waits }
    }),
  )
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The shifts against their limit

const sum = (rows: Worked[]) => rows.reduce((n, w) => n + w.hours, 0)

function readShift(facts: StoreFacts, date: string, shift: Shift, order: ShiftOrder, cells: Cell[], nowMs: number) {
  const here = cells.filter((c) => c.date === date)
  const claims = here.flatMap((c) => (c.claim?.shift === shift ? [c.claim] : []))
  const approved = approvedOn(facts.requests, date, shift)
  const limitPosts = Math.max(order.posts, approved.guards)
  const limitHours = order.hours === null ? null : Math.max(order.hours, approved.hours)
  const claimed = sum(claims)
  // Claimed alone above the limit: nobody can say which guard is the one too many, so none of the shift's days counts.
  const uncounted = claims.length > limitPosts || (limitHours !== null && claimed > limitHours)
  const taken = here.filter((c) => c.takes === shift).length
  const dutyOver = nowMs >= dutyEndMs(date, order.endH)
  const emptyRow = facts.empty_posts.find((p) => p.work_date === date && p.shift === shift)
  const empty = emptyRow?.posts ?? 0
  const state: ShiftState = {
    date,
    shift,
    orderedPosts: order.posts,
    orderedHours: order.hours,
    lengths: order.lengths,
    limitPosts,
    limitHours,
    taken,
    claimed,
    counted: uncounted ? 0 : claimed,
    waiting: sum(here.flatMap((c) => (c.waits?.shift === shift ? [c.waits] : []))),
    short: dutyOver ? Math.max(0, order.posts - taken - empty) : 0,
    over: Math.max(0, taken - limitPosts),
    dutyOver,
    emptySavedAt: emptyRow?.saved_at ?? null,
  }
  return { state, uncounted, empty }
}
type ShiftRead = ReturnType<typeof readShift>

/** The items of one shift. A shift with an open request is waiting and is not asked a second time. */
function shiftItems({ state: s, empty }: ShiftRead, open: OpenRequest[], cells: Cell[]): ItemKind[] {
  if (open.some((q) => !q.guard_id && q.work_date === s.date && q.shift === s.shift)) return []
  const kinds: ItemKind[] = []
  const gap = s.orderedPosts - s.taken - empty
  // An "empty post" whose number no longer matches is asked again.
  if (s.dutyOver && (empty ? gap !== 0 : gap > 0)) kinds.push('shift_short')
  const hours = s.claimed + s.waiting
  if (s.over > 0 || (s.limitHours !== null && hours > s.limitHours)) kinds.push('shift_over')
  else if (s.dutyOver && s.orderedPosts > 0 && s.taken >= s.orderedPosts && s.orderedHours !== null && hours < s.orderedHours) {
    const settled = cells.some((c) => c.date === s.date && c.saved?.shift === s.shift && c.saved.reason)
    if (!settled) kinds.push('shift_hours')
  }
  return kinds
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The lines

/** A guard assigned here is on the day or night line their records say; anybody else is a reliever. */
function lineGroup(r: StoreRead, guardId: string, cells: Cell[]): LineGroup {
  if (!r.facts.roster.some((s) => s.guard_id === guardId && (s.via === 'assigned' || s.via === 'unclear'))) return 'reliever'
  if (r.usual_shift[guardId]) return r.usual_shift[guardId]
  const night = cells.filter((c) => c.takes === 'NS').length
  return night > cells.filter((c) => c.takes === 'DS').length ? 'NS' : 'DS'
}

const GROUP_ORDER: Record<LineGroup, number> = { DS: 0, NS: 1, reliever: 2 }

function readLines(r: StoreRead, cells: Cell[], shifts: ShiftRead[]): Line[] {
  const guardIds = [...new Set(cells.map((c) => c.guardId))]
  const uncounted = new Set(shifts.filter((s) => s.uncounted).map((s) => `${s.state.date}|${s.state.shift}`))
  const lines = guardIds.map((guardId): Line => {
    const own = cells.filter((c) => c.guardId === guardId)
    const counted = (c: Cell) => !!c.claim && !uncounted.has(`${c.date}|${c.claim.shift}`)
    return {
      guardId,
      group: lineGroup(r, guardId, own),
      days: own.map((c) => (c.state.mark === 'count' && !counted(c) ? { ...c.state, uncounted: true as const } : c.state)),
      total: sum(own.flatMap((c) => (counted(c) ? [c.claim!] : []))),
      own: r.own_guard_ids.includes(guardId),
      unclear: r.facts.roster.some((s) => s.guard_id === guardId && s.via === 'unclear'),
    }
  })
  const name = (l: Line) => r.names[l.guardId] ?? ''
  return lines.sort(
    (a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group] || name(a).localeCompare(name(b)) || a.guardId.localeCompare(b.guardId),
  )
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// What is open

const item = (kind: ItemKind, over: Partial<OpenItem> = {}): OpenItem => ({
  kind, date: null, guardId: null, shift: null, greyed: false, requestId: null, ...over,
})

function dayItem(c: Cell, order: DayOrder): OpenItem | null {
  const at = { date: c.date, guardId: c.guardId }
  switch (c.state.mark) {
    case 'missing':
    case 'look_again':
      return item(c.state.mark, { ...at, shift: c.takes })
    case 'half':
      return item('half', { ...at, shift: c.state.shift })
    case 'decide':
      // With no order on file the store is asked once (no_order), not once per day.
      if (c.state.why === 'order_unknown' && c.state.shift && order[c.state.shift].noOrder && order[c.state.shift].posts > 0) return null
      return item('decide', { ...at, shift: c.state.shift })
    default:
      return null
  }
}

/** Does an open request already stand for this waiting day? */
const covers = (q: OpenRequest, c: Cell): boolean =>
  (q.guard_id === c.guardId && (q.work_date === null || q.work_date === c.date)) ||
  (q.kind === 'over_order' && q.work_date === c.date && q.shift === c.takes)

/** In pressing order: the missing order, then date by date (days, then shifts), the rounded days, what waits, the viewer's own line. */
function readItems(
  hereWaits: NonNullable<StoreRead['here_waits']>,
  orders: Map<string, DayOrder>,
  lines: Line[],
  cells: Cell[],
  shifts: ShiftRead[],
  open: OpenRequest[],
): OpenItem[] {
  const items: OpenItem[] = []
  if ([...orders.values()].some((o) => SHIFTS.some((s) => o[s].noOrder && o[s].posts > 0))) items.push(item('no_order'))

  // Nobody settles their own hours: the viewer's own line is one item, not one per day.
  const ownIds = new Set(lines.filter((l) => l.own).map((l) => l.guardId))
  const lineOrder = new Map(lines.map((l, i) => [l.guardId, i]))
  const inLineOrder = [...cells].sort((a, b) => lineOrder.get(a.guardId)! - lineOrder.get(b.guardId)!)
  for (const [date, order] of orders) {
    const here = inLineOrder.filter((c) => c.date === date)
    for (const c of here) {
      const found = ownIds.has(c.guardId) ? null : dayItem(c, order)
      if (found) items.push(found)
    }
    const greyed = here.some((c) => UNSETTLED.has(c.state.mark))
    for (const s of shifts.filter((x) => x.state.date === date)) {
      items.push(...shiftItems(s, open, cells).map((kind) => item(kind, { date, shift: s.state.shift, greyed })))
    }
  }

  if (cells.some((c) => c.state.mark === 'round' && !ownIds.has(c.guardId))) items.push(item('round'))

  items.push(...open.map((q) => item('waiting', { date: q.work_date, guardId: q.guard_id, shift: q.shift, requestId: q.id })))
  items.push(
    ...cells
      .filter((c) => c.state.mark === 'waiting' && !open.some((q) => covers(q, c)))
      .map((c) => item('waiting', { date: c.date, guardId: c.guardId, shift: c.takes })),
  )

  // The other half of this day waits at another store: the database takes no check here until it is answered.
  for (const w of hereWaits) {
    if (!items.some((i) => i.kind === 'waiting' && i.guardId === w.guard_id && i.date === w.work_date)) {
      items.push(item('waiting', { date: w.work_date, guardId: w.guard_id }))
    }
  }

  // Open while a day of the line was not saved by somebody else, or a day of it has to be looked at or decided again.
  for (const guardId of ownIds) {
    const open = (c: Cell) =>
      (c.onList && !c.saved && c.state.mark !== 'coming') || c.state.mark === 'look_again' || c.state.mark === 'decide'
    if (cells.some((c) => c.guardId === guardId && open(c))) items.push(item('own_line', { guardId }))
  }
  return items
}

function readCounts(facts: StoreFacts, lines: Line[], items: OpenItem[]): StoreCounts {
  const marks = lines.flatMap((l) => l.days.map((d) => d.mark))
  const onLines = new Set(lines.map((l) => l.guardId))
  return {
    missing: marks.filter((m) => m === 'missing').length,
    decide: marks.filter((m) => m === 'decide' || m === 'half' || m === 'look_again').length,
    silentGuards: facts.silent.filter((s) => !s.sounded_now && onLines.has(s.guard_id)).length,
    handDays: facts.days.filter(setByHand).length,
    roundedDays: facts.days.filter((d) => d.how === 'rounded').length,
    waiting: items.filter((i) => i.kind === 'waiting').length,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The status

const spanKeys = (roster: RosterSpan[]) => roster.map((s) => `${s.guard_id}|${s.from_date}|${s.to_date}`).sort().join()

/** The order or the list is no longer what the check kept. A covering SA's read holds neither, and nothing is compared. */
function changedSinceCheck(period: Period, orders: Orders, roster: RosterSpan[]): boolean {
  const { checked_orders: was, checked_roster: list } = period
  if (list && spanKeys(list) !== spanKeys(roster)) return true
  if (!was) return false
  return Object.entries(orders).some(([date, now]) =>
    (['ds', 'ns'] as const).some((k) => {
      const then = was[date]?.[k] ?? { n: 0, h: 0 }
      return Number(then.n) !== now[k].n || (then.h === null ? null : Number(then.h)) !== now[k].h
    }),
  )
}

/** The half month is over, and so is the last duty of its last day. */
function halfOver(facts: StoreFacts, shifts: ShiftRead[], orders: Map<string, DayOrder>, now: string, nowMs: number): boolean {
  if (phtDateOf(now) <= facts.half_end) return false
  return shifts
    .filter(({ state: s }) => s.date === facts.half_end && (s.limitPosts > 0 || s.taken > 0))
    .every(({ state: s }) => nowMs >= dutyEndMs(s.date, orders.get(s.date)![s.shift].endH))
}

export function storeState(r: StoreRead, now: string): StoreState {
  const { facts } = r
  const nowMs = Date.parse(now)
  const dates = halfDates(facts.half_start)
  const orders = new Map(
    dates.map((date): [string, DayOrder] => [date, { DS: shiftOrder(facts, 'DS', date), NS: shiftOrder(facts, 'NS', date) }]),
  )
  const open = facts.requests.filter((q) => q.status !== 'answered')

  const guardIds = [...new Set([...facts.roster, ...facts.records, ...facts.days].map((x) => x.guard_id))]
  const cells = readCells(r, guardIds, orders, open, nowMs)
  const shifts = dates
    .flatMap((date) => SHIFTS.map((shift) => readShift(facts, date, shift, orders.get(date)![shift], cells, nowMs)))
    .filter(
      ({ state: s, empty }) =>
        s.orderedPosts || s.orderedHours || s.limitPosts || s.taken || s.claimed || s.waiting || empty ||
        open.some((q) => !q.guard_id && q.work_date === s.date && q.shift === s.shift),
    )
  const lines = readLines(r, cells, shifts)
  const items = readItems(r.here_waits ?? [], orders, lines, cells, shifts, open)
  const orderRows: Orders = Object.fromEntries(
    [...orders].map(([date, o]) => [date, { ds: { n: o.DS.posts, h: o.DS.hours }, ns: { n: o.NS.posts, h: o.NS.hours } }]),
  )

  const settled = !items.length
  let status: StoreStatus
  if (facts.period?.status === 'checked') {
    // The check writes a row for every day on a line, so a missing one means something changed.
    const unsaved = cells.some((c) => c.onList && !c.saved)
    status = !settled || unsaved || changedSinceCheck(facts.period, orderRows, facts.roster) ? 'look_again' : 'checked'
  } else if (!settled) {
    status = 'to_settle'
  } else {
    status = halfOver(facts, shifts, orders, now, nowMs) ? 'ready' : 'up_to_date'
  }

  return {
    status, dates, lines, shifts: shifts.map((s) => s.state), items,
    counts: readCounts(facts, lines, items), orders: orderRows,
    posts: Object.fromEntries(
      cells.flatMap((c) => {
        const hours = (c.claim ?? c.waits)?.hours ?? 0
        return c.takes || hours ? [[dayKey(c.guardId, c.date), { shift: c.takes, hours }] as const] : []
      }),
    ),
  }
}

/**
 * What the screen showed: the lines in order, each with its guard and dates, every day's value with how it came about, and each shift's
 * order and limit. Another guard with the same hours is another print.
 */
export function printOf(s: StoreState): string {
  const lines = s.lines.map((l) => [l.guardId, l.days.map((day, i) => [s.dates[i], day])])
  const shifts = s.shifts
    .filter((x) => x.orderedPosts || x.orderedHours || x.limitPosts || x.limitHours)
    .map((x) => [x.date, x.shift, x.orderedPosts, x.orderedHours, x.limitPosts, x.limitHours])
  return createHash('md5').update(JSON.stringify([lines, shifts])).digest('hex')
}
