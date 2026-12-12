// lib/post-inspections/coverage.ts
// Shared post-inspection coverage helpers (extracted from process-findings.ts
// so the PR6 automation cron can reuse them). Pure; no I/O.
import { minutesOfDay, coveredPostIds } from './settings'
import { inspectionDateForShift, phtMinuteOfDay } from './rounds'
import type {
  InspectionAssignment, InspectionQuadrantPost, InspectionRoundWindow, InspectionShift, PoolPost,
} from './types'

const DAY = 24 * 60

/** Covered (non-supervisory) post ids per shift, from a detachment's active
 *  assignments. Same semantics as settings.ts:coveredPostIds. */
export function coveredByShift(
  assignments: InspectionAssignment[], posts: PoolPost[], membership: InspectionQuadrantPost[],
): Map<InspectionShift, Set<string>> {
  const map = new Map<InspectionShift, Set<string>>()
  for (const a of assignments) {
    const set = map.get(a.shift) ?? new Set<string>()
    for (const id of coveredPostIds(
      { coversAll: a.covers_all, quadrantIds: a.quadrant_ids, shift: a.shift }, posts, membership,
    )) if (id !== a.supervisory_post_id) set.add(id)
    map.set(a.shift, set)
  }
  return map
}

/** Normalize a raw PHT minute onto the shift timeline (NS pivots at noon, so
 *  06:00 -> 1080 and the whole NS runs 0..1080 without wrapping). */
export function normToShiftTimeline(minute: number, shift: InspectionShift): number {
  return shift === 'NS' ? (minute + DAY - 12 * 60) % DAY : minute
}

/** The shift's final round-window end, normalized onto the SAME single-pivot
 *  timeline deriveBackfillFinding uses (NS pivots at noon: 06:00 -> 1080). */
export function shiftEndMinuteFor(windows: InspectionRoundWindow[], shift: InspectionShift): number {
  const ws = windows.filter((w) => w.shift === shift)
  return ws.length === 0
    ? normToShiftTimeline(shift === 'DS' ? 18 * 60 : 6 * 60, shift)
    : Math.max(...ws.map((w) => normToShiftTimeline(minutesOfDay(w.end_time), shift)))
}

/** The shift's first round-window start on the same noon-pivot timeline as
 *  shiftEndMinuteFor (nominal fallback DS 06:00 / NS 18:00 -> 360). */
export function shiftStartMinuteFor(windows: InspectionRoundWindow[], shift: InspectionShift): number {
  const ws = windows.filter((w) => w.shift === shift)
  return ws.length === 0
    ? normToShiftTimeline(shift === 'DS' ? 6 * 60 : 18 * 60, shift)
    : Math.min(...ws.map((w) => normToShiftTimeline(minutesOfDay(w.start_time), shift)))
}

/** The clock + round windows a compliance report needs to tell which
 *  (day x shift) cells are DUE yet. One request instant (getRequestNow) and the
 *  detachment's inspection_round_windows (empty = nominal DS 06-18 / NS 18-06). */
export type DueClock = { nowMs: number; windows: InspectionRoundWindow[] }

/**
 * Is a compliance cell (day x shift) due — i.e. has that shift ENDED, so a
 * short/zero count is a real result rather than a shift still in progress?
 *
 *  - Each shift's "current" cell is the one inspectionDateForShift names for
 *    now: DS = today's PHT date; NS = today's date from noon PHT, YESTERDAY's
 *    before noon (that night shift is still running or just ended this morning).
 *  - Cells for earlier days are due; later days are not.
 *  - The current cell is due only once now has passed the shift's last
 *    round-window end (shiftEndMinuteFor). No grace period: the report shows a
 *    shift as soon as it ends (the dashboard anomaly adds its own grace).
 *
 * So today's NS is not due all day until 06:00 tomorrow, and yesterday's NS
 * is not due until it ends at (nominally) 06:00 today.
 */
export function isCellDue(
  cell: { day: string; shift: InspectionShift },
  nowMs: number,
  windows: InspectionRoundWindow[],
): boolean {
  const current = inspectionDateForShift(cell.shift, nowMs)
  if (cell.day < current) return true
  if (cell.day > current) return false
  return normToShiftTimeline(phtMinuteOfDay(nowMs), cell.shift) >= shiftEndMinuteFor(windows, cell.shift)
}

/**
 * Display state of a compliance cell:
 *  - 'due'         the shift has ended (isCellDue): counted everywhere.
 *  - 'in-progress' not due yet but the shift has STARTED (or already has
 *                  filings): show the live count neutrally, never banded, and
 *                  keep it out of tiles / scorecards / CSV / zero-day counts.
 *  - 'pending'     not started and nothing filed: shown as "—".
 */
export type CellState = 'due' | 'in-progress' | 'pending'

export function cellState(
  cell: { day: string; shift: InspectionShift; filed: number },
  nowMs: number,
  windows: InspectionRoundWindow[],
): CellState {
  if (isCellDue(cell, nowMs, windows)) return 'due'
  if (cell.filed > 0) return 'in-progress'
  // Not due, so day >= current: only the current cell can have started.
  const started = cell.day === inspectionDateForShift(cell.shift, nowMs)
    && normToShiftTimeline(phtMinuteOfDay(nowMs), cell.shift) >= shiftStartMinuteFor(windows, cell.shift)
  return started ? 'in-progress' : 'pending'
}

/** Per-assignment covered post ids for one shift (each assignment gets its OWN
 *  set — coveredByShift returns the per-shift union, which is not enough for the
 *  missed-round deriver, which reasons per assignment). */
export type AssignmentCoverage = {
  assignmentId: string
  supervisoryPostId: string
  shift: InspectionShift
  roundsPerShift: number
  areaLabel: string
  coveredPostIds: Set<string>
}

export function assignmentCoverage(
  assignments: InspectionAssignment[], posts: PoolPost[], membership: InspectionQuadrantPost[],
  areaLabelFor: (a: InspectionAssignment) => string,
): AssignmentCoverage[] {
  return assignments.map((a) => {
    const set = new Set<string>()
    for (const id of coveredPostIds(
      { coversAll: a.covers_all, quadrantIds: a.quadrant_ids, shift: a.shift }, posts, membership,
    )) if (id !== a.supervisory_post_id) set.add(id)
    return {
      assignmentId: a.id, supervisoryPostId: a.supervisory_post_id, shift: a.shift,
      roundsPerShift: a.rounds_per_shift, areaLabel: areaLabelFor(a), coveredPostIds: set,
    }
  })
}
