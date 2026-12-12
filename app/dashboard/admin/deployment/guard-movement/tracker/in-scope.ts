// app/dashboard/admin/deployment/guard-movement/tracker/in-scope.ts
import { ALL_TRACKER_MOVEMENTS } from './categories'

const TRACKER_MOVEMENT_SET = new Set<string>(ALL_TRACKER_MOVEMENTS as readonly string[])
const TRACKER_REVIEW_STATUSES = new Set<string>(['acknowledged', 'flagged', 'approved_back_to_duty'])

/**
 * True when a guard_movement_reports row is within the Out-Guards tracker's
 * displayed scope — i.e. it would be picked up by the tracker page query.
 * Mirrors `tracker/page.tsx`: review_status in {acknowledged, flagged,
 * approved_back_to_duty} AND movement_type in ALL_TRACKER_MOVEMENTS. Used by
 * the realtime pill so a row is counted only when it *enters* tracker scope
 * (the meaningful event is the acknowledgement, not the original INSERT).
 */
export function isInTrackerScope(row: { movement_type?: unknown; review_status?: unknown }): boolean {
  const mt = typeof row.movement_type === 'string' ? row.movement_type : ''
  const rs = typeof row.review_status === 'string' ? row.review_status : ''
  return TRACKER_REVIEW_STATUSES.has(rs) && TRACKER_MOVEMENT_SET.has(mt)
}
