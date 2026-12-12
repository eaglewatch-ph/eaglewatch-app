// app/dashboard/admin/anomalies/guards-terminated-detachment/reassign-eligibility.ts
// Pure helpers for the bulk-reassign action. No React / Supabase imports so the
// scoping logic is unit-testable and the server action stays thin.
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

/** True only for a detachment status an admin may reassign INTO. */
export function isActiveDetachmentStatus(status: string | null | undefined): boolean {
  return !!status && ACTIVE.has(status)
}

/**
 * Intersect the client-submitted guard ids with the server-resolved eligible
 * set (guards actually on a terminated detachment). Returns the kept ids (in
 * submitted order, de-duplicated) and the dropped ids (submitted but no longer
 * eligible — stale row or a tampered request). Security boundary: the action
 * only ever applies to `eligible`.
 */
export function partitionEligible(
  submittedIds: string[],
  eligibleIds: Set<string>,
): { eligible: string[]; dropped: string[] } {
  const eligible: string[] = []
  const dropped: string[] = []
  const seen = new Set<string>()
  for (const id of submittedIds) {
    if (seen.has(id)) continue
    seen.add(id)
    if (eligibleIds.has(id)) eligible.push(id)
    else dropped.push(id)
  }
  return { eligible, dropped }
}
