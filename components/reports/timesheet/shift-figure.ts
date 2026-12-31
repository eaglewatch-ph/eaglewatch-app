// One date and shift against the order, for the two bottom rows of the grid and the phone's list. A day still to come shows nothing:
// a blank is never 0.
import type { ShiftState } from '@/lib/timesheet/store-state'
import type { FullView, ShiftNotes, ShiftNumbers, ViewRequest } from '@/lib/timesheet/view'

const guards = (n: number) => `${n} ${n === 1 ? 'guard' : 'guards'}`

/**
 * `hours`: on record or saved and waiting for nobody. `flag`: the shortage or excess as a number. `waits`: who answers, one per request
 * of the shift that names no guard.
 */
export function shiftFigure(view: ShiftNotes, s: ShiftNumbers): { hours: number | null; flag: string | null; waits: ViewRequest['by'][] } {
  const same = (x: { date: string | null; shift: string | null }) => x.date === s.date && x.shift === s.shift
  const hours = s.claimed + s.waiting
  const above = s.limitHours === null ? 0 : hours - s.limitHours
  const asked = view.items.some((i) => same(i) && (i.kind === 'shift_short' || i.kind === 'shift_hours'))
  let flag: string | null = null
  if (above > 0) flag = `${above} over`
  else if (s.over > 0) flag = `${guards(s.over)} over`
  else if (s.short > 0 || asked) {
    const short = s.orderedHours === null ? 0 : s.orderedHours - hours
    flag = short > 0 ? `${short} short` : s.short > 0 ? `${guards(s.short)} short` : null
  }
  const waits = view.requests.filter((q) => !q.guardId && same(q)).map((q) => q.by)
  return { hours: s.claimed > 0 ? s.claimed : null, flag, waits }
}

/** The order of one shift over the dates shown, in words; null when no post is ordered. */
export function orderWords(view: FullView, shift: ShiftState['shift']): string | null {
  const orders = view.dates.map((date) => {
    const s = view.shifts.find((x) => x.date === date && x.shift === shift)
    return s?.orderedPosts ? `${guards(s.orderedPosts)}, ${s.orderedHours === null ? 'hours not known' : `${s.orderedHours} hours`}` : ''
  })
  const kinds = [...new Set(orders)]
  if (kinds.length > 1) return 'differs by date'
  return kinds[0] || null
}
