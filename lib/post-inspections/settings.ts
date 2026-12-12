// lib/post-inspections/settings.ts
//
// Pure settings math for Post Inspections (no server deps — client-safe).

import type { InspectionQuadrantPost, InspectionShift, PoolPost } from './types'

/** A post is inspectable on a shift when its pool shift_filter matches
 *  (BOTH / null = both shifts, same semantics as the DAR roster). */
export function postMatchesShift(
  shiftFilter: PoolPost['shift_filter'],
  shift: InspectionShift,
): boolean {
  return shiftFilter === null || shiftFilter === 'BOTH' || shiftFilter === shift
}

type CoverageInput = {
  coversAll: boolean
  quadrantIds: string[]
  shift: InspectionShift
}

/** Post ids covered by an assignment. Quadrant membership defines the
 *  inspectable universe: covers_all = union of ALL quadrants (posts left
 *  unassigned — e.g. supervisory posts — are never counted). */
export function coveredPostIds(
  input: CoverageInput,
  posts: PoolPost[],
  membership: InspectionQuadrantPost[],
): string[] {
  const wanted = input.coversAll ? null : new Set(input.quadrantIds)
  const memberIds = new Set(
    membership
      .filter((m) => wanted === null || wanted.has(m.quadrant_id))
      .map((m) => m.post_id),
  )
  return posts
    .filter((p) => p.is_active && memberIds.has(p.id) && postMatchesShift(p.shift_filter, input.shift))
    .map((p) => p.id)
}

type SuggestionInput = CoverageInput & {
  supervisoryPostId: string
  roundsPerShift: number
}

/** Suggested required checks = covered posts (excluding the supervisory post
 *  itself) × rounds. A suggestion only — the admin can override (spec: ANE
 *  DC files 16, not posts×rounds). */
export function suggestedRequiredChecks(
  input: SuggestionInput,
  posts: PoolPost[],
  membership: InspectionQuadrantPost[],
): number {
  const covered = coveredPostIds(input, posts, membership)
    .filter((id) => id !== input.supervisoryPostId)
  return covered.length * Math.max(0, input.roundsPerShift)
}

type WindowInput = {
  shift: InspectionShift
  round_no: number
  start_time: string // 'HH:MM' or 'HH:MM:SS'
  end_time: string
}

export function minutesOfDay(t: string): number {
  const [h, m] = t.split(':').map(Number)
  return h * 60 + (m || 0)
}

/** Expand a window to [start, end) minute intervals, splitting a
 *  midnight-crossing window (end <= start) into two segments. */
export function windowSegments(w: { start_time: string; end_time: string }): Array<[number, number]> {
  const s = minutesOfDay(w.start_time)
  const e = minutesOfDay(w.end_time)
  if (e > s) return [[s, e]]
  return [[s, 24 * 60], [0, e]] // crosses midnight
}

/** Non-blocking warnings for a proposed set of round windows: duplicate
 *  round numbers, zero-length windows, overlaps within the same shift
 *  (midnight-crossing handled). Empty array = clean. */
export function validateRoundWindows(windows: WindowInput[]): string[] {
  const warnings: string[] = []
  for (const shift of ['DS', 'NS'] as const) {
    const ws = windows.filter((w) => w.shift === shift)
    const seen = new Map<number, number>()
    for (const w of ws) seen.set(w.round_no, (seen.get(w.round_no) ?? 0) + 1)
    for (const [no, count] of seen) {
      if (count > 1) warnings.push(`${shift}: Round ${no} appears ${count} times`)
    }
    for (const w of ws) {
      if (minutesOfDay(w.start_time) === minutesOfDay(w.end_time)) {
        warnings.push(`${shift}: Round ${w.round_no} has zero length (start = end)`)
      }
    }
    for (let i = 0; i < ws.length; i++) {
      for (let j = i + 1; j < ws.length; j++) {
        const a = ws[i]
        const b = ws[j]
        const overlap = windowSegments(a).some(([as, ae]) =>
          windowSegments(b).some(([bs, be]) => as < be && bs < ae),
        )
        if (overlap) {
          warnings.push(`${shift}: Round ${a.round_no} and Round ${b.round_no} windows overlap`)
        }
      }
    }
  }
  return warnings
}
