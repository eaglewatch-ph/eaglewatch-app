// lib/soundoff/divergence.ts
//
// Pure: finds `dtr_entries` cells whose `status` DISAGREES with what the
// guard's underlying `guard_soundoffs` say happened that day — a data-quality
// signal, not a write path (nothing here mutates anything).
//
// This must stay in sync with the two other encodings of the same
// sound-off → duty-state precedence:
//   • lib/soundoff/duty-state.ts (`anchoredWorkDatePHT`, `pickDutyWinner`) —
//     the shared TS reducer this module reuses directly for "did the guard
//     actually work this PHT date".
//   • The SQL trigger `apply_soundoff_to_dtr` / `soundoff_work_date()`
//     (migrations 20260702150000 / 20260702160000 / 20260702170000) — the DB
//     side that derives `dtr_entries` from `guard_soundoffs` in the first
//     place. A `dtr_entries.status = 'day_off'` cell only exists because the
//     trigger saw no worked sound-off for that guard/date at write time; a
//     "divergence" here means something changed AFTER that write (a later
//     soundoff landed, or the cell predates a trigger fix) — not that the
//     trigger itself is wrong.
//
// Precedence recap (see duty-state.ts for the full write-up): a worked
// sound-off (a 'start', or an 'end' anchored to that PHT date) always beats a
// 'day_off' for the same date. A 'day_off' only "sticks" when nothing worked
// that day.

import { phtDateOf } from '@/lib/datetime/pht'
import { anchoredWorkDatePHT } from './duty-state'

export type DivergenceKind = 'worked_but_dayoff_cell' | 'dayoff_but_present_cell'

/**
 * Format a `work_date` (YYYY-MM-DD) for display in PHT. Anchored to noon UTC so
 * the calendar day is stable in either zone (lint:tz-safe). Shared by the drill
 * page and the anomaly rule so the two don't drift. `withYear` for the fuller
 * drill-table label; the compact anomaly subtext omits it.
 */
export function formatWorkDatePht(workDate: string, withYear = false): string {
  return new Date(workDate + 'T12:00:00Z').toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    ...(withYear ? { year: 'numeric' } : {}),
    month: 'short',
    day: 'numeric',
  })
}

export type DivergenceCellInput = {
  id: string
  guard_id: string
  work_date: string
  status: string
  time_in: string | null
  time_out: string | null
  hours_worked: number | null
  source: string | null
  manually_edited_at: string | null
  detachment_id: string | null
}

export type DivergenceSoundoffInput = { guard_id: string; type: string; submitted_at: string }

export type DayoffDivergence = { cell: DivergenceCellInput; kind: DivergenceKind }

/**
 * Compare `dtr_entries` cells against the guard's sound-off history and
 * return the ones whose status disagrees.
 *
 * `cells` — candidate dtr_entries rows (any statuses; only 'day_off' and
 * 'present' are ever flagged — see below).
 * `soundoffsAsc` — ALL of the involved guards' start/end/day_off sound-offs,
 * ascending by submitted_at (required so `anchoredWorkDatePHT`'s end-closes-
 * open-start scan sees the full history, not just the window under review).
 *
 * Two divergence kinds:
 *   - 'worked_but_dayoff_cell': the DTR cell says day_off, but the guard has
 *     a worked sound-off (start, or end anchored to that date) anchored to
 *     that same PHT date. Payroll would short the guard a day's pay.
 *   - 'dayoff_but_present_cell': the DTR cell says present (typically a
 *     DAR-sourced cell — DAR encoding doesn't consult guard_soundoffs), but
 *     the guard filed a day_off sound-off that date AND never worked it
 *     (no start/end anchors to it). The guard asked for rest and something
 *     else marked them present anyway.
 *
 * Cells with any other status ('absent' / 'leave') are never
 * flagged — those are deliberate, protected states, not soundoff-derived.
 * Cells with `manually_edited_at` set are authoritative — an admin/SA already
 * looked at this cell and fixed it on purpose; skip both directions.
 */
export function findDayoffDivergences(
  cells: DivergenceCellInput[],
  soundoffsAsc: DivergenceSoundoffInput[],
): DayoffDivergence[] {
  // Group each guard's sound-offs (input already ascending by submitted_at).
  const byGuard = new Map<string, DivergenceSoundoffInput[]>()
  for (const so of soundoffsAsc) {
    const arr = byGuard.get(so.guard_id)
    if (arr) arr.push(so)
    else byGuard.set(so.guard_id, [so])
  }

  // Per guard: the set of PHT dates they actually worked (start or
  // end-anchored), and the set of PHT dates they filed a day_off for.
  const workedDatesByGuard = new Map<string, Set<string>>()
  const dayoffDatesByGuard = new Map<string, Set<string>>()

  for (const [guardId, rows] of byGuard) {
    const workedDates = new Set<string>()
    const dayoffDates = new Set<string>()
    for (const so of rows) {
      if (so.type === 'start' || so.type === 'end') {
        // Pass the guard's FULL ascending list so an 'end' can find the open
        // 'start' it closes, even when that start is on a previous PHT date
        // (an NS shift ending this morning).
        workedDates.add(anchoredWorkDatePHT(so, rows))
      } else if (so.type === 'day_off') {
        dayoffDates.add(phtDateOf(so.submitted_at))
      }
    }
    workedDatesByGuard.set(guardId, workedDates)
    dayoffDatesByGuard.set(guardId, dayoffDates)
  }

  const out: DayoffDivergence[] = []
  for (const cell of cells) {
    if (cell.manually_edited_at) continue // authoritative — never a conflict

    const workedDates = workedDatesByGuard.get(cell.guard_id) ?? new Set<string>()
    const dayoffDates = dayoffDatesByGuard.get(cell.guard_id) ?? new Set<string>()

    if (cell.status === 'day_off') {
      if (workedDates.has(cell.work_date)) {
        out.push({ cell, kind: 'worked_but_dayoff_cell' })
      }
    } else if (cell.status === 'present') {
      if (!workedDates.has(cell.work_date) && dayoffDates.has(cell.work_date)) {
        out.push({ cell, kind: 'dayoff_but_present_cell' })
      }
    }
    // Any other status ('absent' / 'leave') is never divergent.
  }
  return out
}
