// Groups a DMC page's sound-offs into (guard, work date) cells.
//
// The cell a sound-off belongs to is its DTR WORK date, not the PHT date it was submitted: a night guard's End sounded
// off at 06:05 the next morning belongs to the shift's day. The rule is the database's `soundoff_work_date` (a Start /
// day_off is its own PHT date; an End takes the PHT date of the latest live Start strictly before it that no live End
// already closed, else its own date). guard_soundoffs carries no work_date column, so we reuse the existing TS mirror
// (`anchorAt`, pinned against the SQL by supabase/tests/soundoff_work_date_ties.test.sql) rather than re-derive it.
//
// The rows must include the Start an End closes: load them with `soundoffFetchWindow`, which reaches a day before the
// period (a first-day End's Start can precede it) and two days after it (an End, filed up to 48 h after a last-day Start,
// lands that late). An End filed later still (a forgotten duty closed days late) comes from `loadLateClosingEnds`.
// The pages show only some detachments, but a guard's Start / End pairing runs across ALL of their detachments (the SQL
// rule has no detachment term). So the work date is resolved over `anchorRows` - the guard's sound-offs at every
// detachment in the window, from `loadSoundoffAnchorRows` - and only the DISPLAYED `rows` are placed in cells. Anchor
// rows are used to compute dates and are never returned or rendered.

import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { anchorAt, parseMicros, type StartEndRow } from '@/lib/soundoff/edit-lock'

export type DmcSoundoffLike = {
  id: string
  guard_id: string
  detachment_id: string | null
  type: 'start' | 'end' | 'day_off'
  submitted_at: string
}

/** An all-sites anchor row (loadSoundoffAnchorRows): what the work-date pairing needs, with no site. */
export type DmcAnchorRow = Omit<DmcSoundoffLike, 'detachment_id'>

export type SoundoffSlot<T> = { start: T | null; end: T | null; day_off: T | null }

/** submitted_at bounds for a period's sound-off read: a day before the period to two days after it (a Start late on
 *  the last day + up to 48 h). */
export function soundoffFetchWindow(periodStart: string, periodEnd: string): { fromTs: string; toTs: string } {
  return {
    fromTs: `${addDaysPHT(periodStart, -1)}T00:00:00+08:00`,
    toTs: `${addDaysPHT(periodEnd, 2)}T23:59:59+08:00`,
  }
}

/** The columns the work-date rule reads (`type` widened to string so a grid's own row type fits). */
export type WorkDateSoundoff = Pick<DmcSoundoffLike, 'id' | 'guard_id' | 'submitted_at'> & {
  detachment_id: string | null
  type: string
}

/** A row that only feeds the work-date rule: the site is optional (the all-sites anchor read carries none). */
export type WorkDateAnchor = Omit<WorkDateSoundoff, 'detachment_id'> & { detachment_id?: string | null }

/** id -> DTR work date for each of `rows`. The date is resolved per guard over `anchorRows` plus `rows` (deduped by
 *  id), so an End at one detachment pairs with a Start at another; anchor rows only feed the rule and get no entry.
 *  The one resolver behind groupSoundoffsByGuardDate and the per-store grid slots (lib/dmc/soundoff-slots.ts). */
export function soundoffWorkDates(
  rows: WorkDateSoundoff[],
  anchorRows: readonly WorkDateAnchor[] = [],
): Map<string, string> {
  const anchorsByGuard = new Map<string, WorkDateAnchor[]>()
  for (const s of anchorRows) {
    const list = anchorsByGuard.get(s.guard_id)
    if (list) list.push(s)
    else anchorsByGuard.set(s.guard_id, [s])
  }
  const byGuard = new Map<string, WorkDateSoundoff[]>()
  for (const s of rows) {
    const list = byGuard.get(s.guard_id)
    if (list) list.push(s)
    else byGuard.set(s.guard_id, [s])
  }
  const dates = new Map<string, string>()
  for (const [guardId, list] of byGuard) {
    const context = anchorsByGuard.get(guardId) ?? []
    const known = new Set(context.map((s) => s.id))
    const all: Array<WorkDateAnchor | WorkDateSoundoff> = [...context, ...list.filter((s) => !known.has(s.id))]
    const anchorList: StartEndRow[] = all.map((s) => ({
      id: s.id, type: s.type, submitted_at: s.submitted_at, detachment_id: s.detachment_id ?? null,
    }))
    const indexById = new Map(anchorList.map((r, i) => [r.id, i]))
    for (const s of list) {
      dates.set(s.id, s.type === 'end' ? anchorAt(anchorList, indexById.get(s.id)!).workDate : phtDateOf(s.submitted_at))
    }
  }
  return dates
}

/** Map keyed `${guardId}|${workDate}` -> that cell's Start / End / Day-off sound-offs.
 *  `rows` are the displayed sound-offs. `anchorRows` (optional) is the same guards' sound-offs at ALL detachments in
 *  the window; the work date is resolved over those (plus `rows`, deduped by id) but only `rows` land in cells. */
export function groupSoundoffsByGuardDate<T extends DmcSoundoffLike>(
  rows: T[],
  anchorRows: readonly DmcAnchorRow[] = [],
): Map<string, SoundoffSlot<T>> {
  const workDates = soundoffWorkDates(rows, anchorRows)
  const map = new Map<string, SoundoffSlot<T>>()
  for (const s of rows) {
    const key = `${s.guard_id}|${workDates.get(s.id)!}`
    const slot = map.get(key) ?? { start: null, end: null, day_off: null }
    if (s.type === 'start') slot.start = s
    else if (s.type === 'end') slot.end = s
    else if (s.type === 'day_off') slot.day_off = s
    map.set(key, slot)
  }
  return map
}

/** The admin DMC page's unfinished duties: guards whose last Start in `rows` (one detachment's) dated inside the period
 *  has no End after it, up to the guard's next Start. An End at that Start's own instant (a staff backfill stamped both at
 *  noon) closes it too, unless the work-date rule gives that End to an earlier date's Start. The End and next Start may sit
 *  at any detachment (`anchorRows`). Read both over `soundoffFetchWindow`, so a last-day night shift keeps its
 *  next-morning End; an End filed after that window joins `anchorRows` from `loadLateClosingEnds`. */
export function countUnfinishedDuties(
  rows: DmcAnchorRow[],
  anchorRows: readonly DmcAnchorRow[],
  periodStart: string,
  periodEnd: string,
): number {
  const lastStart = new Map<string, number>()
  for (const r of rows) {
    const us = parseMicros(r.submitted_at)
    if (us === null || r.type !== 'start') continue
    const date = phtDateOf(r.submitted_at)
    if (date < periodStart || date > periodEnd) continue
    lastStart.set(r.guard_id, Math.max(us, lastStart.get(r.guard_id) ?? -Infinity))
  }
  const all = [...new Map([...rows, ...anchorRows].map((r) => [r.id, r])).values()].flatMap((r) => {
    const us = parseMicros(r.submitted_at)
    return us === null ? [] : [{ ...r, us, detachment_id: null }]
  })
  const workDates = soundoffWorkDates(all)
  let count = 0
  for (const [guardId, startUs] of lastStart) {
    const mine = all.filter((r) => r.guard_id === guardId)
    const nextStartUs = Math.min(...mine.filter((r) => r.type === 'start' && r.us > startUs).map((r) => r.us))
    const closed = mine.some((r) => r.type === 'end' && r.us <= nextStartUs &&
      (r.us > startUs || (r.us === startUs && workDates.get(r.id) === phtDateOf(r.submitted_at))))
    if (!closed) count++
  }
  return count
}
