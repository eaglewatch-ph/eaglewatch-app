// lib/timesheet/view.ts
//
// What the browser gets of one store: an allowlist, built field by field from the read and the worked-out state (never "the read minus
// something"). No order rows, nothing a check kept, no stamp, no other store. Client files import the TYPES only: the print needs
// node:crypto through store-state.
import { printOf, type Line, type OpenItem, type ShiftState, type StoreCounts, type StoreState, type StoreStatus } from './store-state'
import type { ReasonCode, RequestKind, Shift, StoreLevel, StoreRead } from './types'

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
}

type Shared = {
  id: string
  halfStart: string
  /** The columns: every line's `days` follows this list. */
  dates: string[]
  lines: Line[]
  names: Record<string, string>
  period: { status: 'open' | 'checked'; by: string | null; at: string | null } | null
}

/** A store the viewer only covers: the lines of the covered dates, names and period. */
export type CoveredView = Shared & { level: 'cover'; canWrite: false }

export type FullView = Shared & {
  level: Exclude<StoreLevel, 'cover'>
  canWrite: boolean
  print: string
  status: StoreStatus
  shifts: ShiftState[]
  items: OpenItem[]
  counts: StoreCounts
  ownGuards: string[]
  usualShift: Record<string, Shift>
  offers: { guardId: string | null; name: string; slot: number }[]
  silent: { guardId: string; before: [boolean, boolean]; soundedNow: boolean }[]
  requests: ViewRequest[]
}

export type StoreView = CoveredView | FullView

const lineOf = (line: Line, keep: number[]): Line => ({
  guardId: line.guardId,
  group: line.group,
  days: keep.map((i) => line.days[i]),
  total: line.total,
  own: line.own,
  unclear: line.unclear,
})

/** The names of these guards and no others. */
const namesOf = (read: StoreRead, guardIds: (string | null)[]): Record<string, string> =>
  Object.fromEntries(guardIds.flatMap((id) => (id && read.names[id] !== undefined ? [[id, read.names[id]] as const] : [])))

export function toView(read: StoreRead, state: StoreState): StoreView {
  const { facts, level } = read
  const period = facts.period
    ? { status: facts.period.status, by: facts.period.checked_by, at: facts.period.checked_at }
    : null
  const shared = { id: read.detachment_id, halfStart: facts.half_start, period }

  if (level === 'cover') {
    const keep = state.dates.flatMap((date, i) => (facts.served.includes(date) ? [i] : []))
    const lines = state.lines.map((l) => lineOf(l, keep)).filter((l) => l.days.some((d) => d.mark !== 'blank'))
    return {
      ...shared, level, canWrite: false, dates: keep.map((i) => state.dates[i]), lines,
      names: namesOf(read, lines.map((l) => l.guardId)),
    }
  }

  const keep = state.dates.map((_, i) => i)
  const lines = state.lines.map((l) => lineOf(l, keep))
  const onLines = new Set(lines.map((l) => l.guardId))
  const offers = read.offers.map((o) => ({ guardId: o.guard_id, name: o.name, slot: o.slot }))
  const requests = facts.requests.flatMap((q): ViewRequest[] => {
    if (q.status === 'answered') return []
    const answer = read.answers[q.id]
    return [{
      id: q.id, kind: q.kind, date: q.work_date, shift: q.shift, guardId: q.guard_id, status: q.status, reason: q.reason, note: q.note,
      askedAt: q.asked_at, by: answer?.by ?? null, mayAnswer: !!answer?.may, takeBack: !!answer?.take_back,
    }]
  })
  const offered = offers.flatMap((o) => (o.guardId ? [o.guardId] : []))

  return {
    ...shared,
    level,
    canWrite: read.can_write,
    print: printOf(state),
    status: state.status,
    dates: [...state.dates],
    lines,
    shifts: state.shifts,
    items: state.items,
    counts: state.counts,
    names: namesOf(read, [...onLines, ...state.items.map((i) => i.guardId), ...requests.map((q) => q.guardId)]),
    ownGuards: read.own_guard_ids.filter((id) => onLines.has(id)),
    usualShift: Object.fromEntries(Object.entries(read.usual_shift).filter(([id]) => onLines.has(id) || offered.includes(id))),
    offers,
    silent: facts.silent
      .filter((s) => onLines.has(s.guard_id))
      .map((s) => ({ guardId: s.guard_id, before: s.before, soundedNow: s.sounded_now })),
    requests,
  }
}

/** The same store narrowed to one date, for the One day view. */
export function onDate(view: StoreView, date: string): StoreView {
  const at = view.dates.indexOf(date)
  const keep = at < 0 ? [] : [at]
  const narrowed = { ...view, dates: keep.map((i) => view.dates[i]), lines: view.lines.map((l) => lineOf(l, keep)) }
  if (narrowed.level === 'cover') return narrowed
  return {
    ...narrowed,
    shifts: narrowed.shifts.filter((s) => s.date === date),
    items: narrowed.items.filter((i) => i.date === null || i.date === date),
  }
}
