// lib/post-inspections/missed-round.ts
// PURE. Given a detachment's active assignment coverage, its shift round
// windows, and the shift's filed submissions, decide which assignments are
// BEHIND on rounds (count-based, cadence-aware). No I/O.
//
// A round window is "closed" once its end_time has passed at `nowMs`, compared
// on the same single-pivot NS-noon-normalized timeline rounds.ts/coverage.ts
// use (so NS midnight-crossing works). An assignment is skipped entirely
// unless its supervisory post has a submitted DAR for the shift/effDate —
// otherwise nobody was on duty, so nobody missed a round (see
// `darFiledAssignmentIds` below). For an assignment that clears the gate:
//   expectedByNow = min(#closed windows, rounds_per_shift)
//   filedRounds   = # distinct non-null round_no among the assignment's covered
//                   non-voided submissions this shift/day
// behind when filedRounds < expectedByNow. dedupe_key is keyed to the milestone
// (expectedByNow) so each shortfall fires once, never double-nudges.
import { phtMinuteOfDay } from './rounds'
import { minutesOfDay } from './settings'
import { normToShiftTimeline } from './coverage'
import type { AssignmentCoverage } from './coverage'
import type { InspectionRoundWindow, InspectionShift } from './types'

/** Count round windows for `shift` whose end has passed at nowMinute (normalized). */
export function closedWindowCount(
  windows: InspectionRoundWindow[], shift: InspectionShift, nowMinuteNorm: number,
): number {
  return windows
    .filter((w) => w.shift === shift)
    .filter((w) => nowMinuteNorm >= normToShiftTimeline(minutesOfDay(w.end_time), shift))
    .length
}

export type MissedRoundSubmission = { post_id: string; round_no: number | null }

export type MissedRoundInput = {
  detId: string
  shift: InspectionShift
  windows: InspectionRoundWindow[]
  assignments: AssignmentCoverage[]
  submissions: MissedRoundSubmission[]  // NON-VOIDED, already filtered to this shift + effDate
  effDate: string
  nowMs: number
  /**
   * Assignments whose supervisory post has a SUBMITTED DAR for this shift and
   * effDate. An assignment absent from this set is skipped entirely: nobody was
   * on duty, so nobody missed a round.
   *
   * Without this gate the sweep blamed supervisors at sites that had never
   * filed a DAR at all — 1,258 false findings on ANE between 2026-07-07 and
   * 2026-09-02. It also disagreed with the compliance matrix, which has
   * refused to blame a no-DAR cell since PR4 (migration 20260707130000).
   */
  darFiledAssignmentIds: Set<string>
}

export type MissedRound = {
  detId: string
  assignmentId: string
  supervisoryPostId: string
  shift: InspectionShift
  effDate: string
  areaLabel: string
  expectedByNow: number
  filedRounds: number
  behindBy: number
  dedupeKey: string
  title: string
}

export function deriveMissedRounds(input: MissedRoundInput): MissedRound[] {
  const { detId, shift, windows, assignments, submissions, effDate, nowMs, darFiledAssignmentIds } = input
  const nowNorm = normToShiftTimeline(phtMinuteOfDay(nowMs), shift)
  const closed = closedWindowCount(windows, shift, nowNorm)
  if (closed === 0) return []

  const out: MissedRound[] = []
  for (const a of assignments) {
    if (a.shift !== shift) continue
    // No submitted DAR on the supervisory post ⇒ nobody was on duty to do the
    // rounds. Silent, not "behind". Mirrors the compliance matrix's no-DAR cell.
    if (!darFiledAssignmentIds.has(a.assignmentId)) continue
    const expectedByNow = Math.min(closed, a.roundsPerShift)
    if (expectedByNow <= 0) continue
    const rounds = new Set<number>()
    for (const s of submissions) {
      if (s.round_no == null) continue
      if (a.coveredPostIds.has(s.post_id)) rounds.add(s.round_no)
    }
    const filedRounds = rounds.size
    if (filedRounds >= expectedByNow) continue
    const behindBy = expectedByNow - filedRounds
    out.push({
      detId, assignmentId: a.assignmentId, supervisoryPostId: a.supervisoryPostId,
      shift, effDate, areaLabel: a.areaLabel, expectedByNow, filedRounds, behindBy,
      dedupeKey: `missed:${detId}:${a.assignmentId}:${shift}:${effDate}:${expectedByNow}`,
      title: `${a.areaLabel} behind on inspection rounds — ${filedRounds} of ${expectedByNow} expected filed (${shift})`,
    })
  }
  return out
}
