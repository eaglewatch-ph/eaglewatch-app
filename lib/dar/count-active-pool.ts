// lib/dar/count-active-pool.ts
//
// Pure post-counter for the dashboard Mismatch column. Extracted from the
// buildRoster filter so the dashboard loader (lib/dar/list-dar-rows.ts) can
// compute Mismatch per (det, date, shift) without instantiating the full
// roster — Mismatch is structural (posts vs IDOF), not draft-dependent.

import type { Weekday } from './md-bdo'
import type { RosterPost } from './build-roster'

/**
 * Count permanent vs temporary posts active on `dow` for the given `shift`.
 *
 * Caller batches the posts query upstream (chunkedIn over detachment_ids).
 * Pure function — no DB calls.
 */
export function countActivePool(
  posts: RosterPost[],
  dow: Weekday,
  shift: 'DS' | 'NS',
): { permanent: number; temporary: number } {
  let permanent = 0
  let temporary = 0
  for (const p of posts) {
    if (!(p.days_active ?? []).includes(dow)) continue
    const filter = p.shift_filter
    const matchesShift = filter === null || filter === 'BOTH' || filter === shift
    if (!matchesShift) continue
    if (p.post_type === 'permanent') permanent++
    else temporary++
  }
  return { permanent, temporary }
}
