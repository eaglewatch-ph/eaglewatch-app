// lib/experience/subreason-worklist.ts
// Pure math for the sub-reason capture worklist (Experience D5 follow-on):
// recent exits with NO recorded sub-reason, split by whether a movement row
// exists to record it against. Recording happens on the movement detail page
// (the sync trigger propagates onto the episode), so an exit with no linked
// movement — the bulk of pre-2026-08 history, closed by imports/reseeds —
// has nowhere to record and is reported as such instead of pretending to be
// actionable.
import { daysBetween } from './intervals'

/** Raw episode row the worklist query selects (subset of the episodes table). */
export type SubReasonWorklistEpisode = {
  id: string
  employee_id: string
  end_date: string | null
  exit_reason: string | null
  detachment_id: string | null
  exit_movement_id: string | null
}

export type SubReasonWorklistRow = {
  episodeId: string
  employeeId: string
  name: string
  code: string | null
  exitDate: string
  reason: string
  detachment: string
  /** Movement to record against, or null (nothing to record on). */
  movementId: string | null
  daysSinceExit: number
}

export type SubReasonWorklist = {
  /** Movement on file — "open it and record" rows, freshest exit first
   *  (interviews decay fast; a last-week exit is worth a call, a 10-month-old
   *  one usually isn't). */
  recordable: SubReasonWorklistRow[]
  /** No movement on file — kept for the CSV/count, not the action table. */
  unlinked: SubReasonWorklistRow[]
}

type NameFn = (id: string) => string
type CodeFn = (id: string) => string | null
type DetFn = (id: string | null) => string

export function buildSubReasonWorklist(
  episodes: SubReasonWorklistEpisode[], today: string, name: NameFn, code: CodeFn, det: DetFn,
): SubReasonWorklist {
  const recordable: SubReasonWorklistRow[] = []
  const unlinked: SubReasonWorklistRow[] = []
  for (const e of episodes) {
    // Query-side filters should prevent these, but a null date/reason row
    // must degrade to "skipped", not a NaN days-since or a blank reason cell.
    if (e.end_date == null || e.exit_reason == null) continue
    const row: SubReasonWorklistRow = {
      episodeId: e.id,
      employeeId: e.employee_id,
      name: name(e.employee_id),
      code: code(e.employee_id),
      exitDate: e.end_date,
      reason: e.exit_reason,
      detachment: det(e.detachment_id),
      movementId: e.exit_movement_id,
      daysSinceExit: Math.max(0, daysBetween(e.end_date, today)),
    }
    ;(e.exit_movement_id ? recordable : unlinked).push(row)
  }
  const byFreshest = (a: SubReasonWorklistRow, b: SubReasonWorklistRow) =>
    (a.exitDate < b.exitDate ? 1 : a.exitDate > b.exitDate ? -1 : a.episodeId < b.episodeId ? -1 : 1)
  recordable.sort(byFreshest)
  unlinked.sort(byFreshest)
  return { recordable, unlinked }
}
