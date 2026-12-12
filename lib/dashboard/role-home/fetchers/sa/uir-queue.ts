import { selectInChunks } from '@/lib/supabase/chunked-in'

/**
 * Count SA-actionable UIRs across the SA's store + detachment scope.
 *
 * The existing UIR queue treats BOTH 'pending' AND 'for_revision' as
 * SA-actionable: the UirApprovalClient shows an "Action ▾" dropdown
 * (Approve / Reject) on 'for_revision' rows, and the tally bar tracks
 * both as separate buckets the SA must process. We therefore count both
 * statuses and return them as separate fields so the card can surface
 * the breakdown while summing for the heroNum.
 *
 * Mirrors the `applyMcdoOrFilter` scope approach in
 * `app/dashboard/reports/securityassistant/uir/page.tsx`:
 *   store_id.in.(…) OR detachment_id.in.(…)
 *
 * A UIR can carry both a store_id and a detachment_id (matches on either),
 * so we dedupe by id via a Set per status. Store and detachment id lists are
 * batched separately via selectInChunks to avoid URL-length truncation.
 */
export async function getSaUirQueueCount(
  supabase: unknown,
  scope: { storeIds: string[]; detachmentIds: string[] },
): Promise<{ pending: number; forRevision: number }> {
  const { storeIds, detachmentIds } = scope
  if (storeIds.length === 0 && detachmentIds.length === 0) return { pending: 0, forRevision: 0 }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  async function fetchIdsForStatus(status: string): Promise<Set<string>> {
    const ids = new Set<string>()
    if (storeIds.length > 0) {
      const rows = await selectInChunks<{ id: string }>(
        storeIds,
        (chunk) =>
          sb
            .from('guard_uirs')
            .select('id')
            .eq('review_status', status)
            .in('store_id', chunk)
            .is('deleted_at', null),
      )
      for (const r of rows) ids.add(r.id)
    }
    if (detachmentIds.length > 0) {
      const rows = await selectInChunks<{ id: string }>(
        detachmentIds,
        (chunk) =>
          sb
            .from('guard_uirs')
            .select('id')
            .eq('review_status', status)
            .in('detachment_id', chunk)
            .is('deleted_at', null),
      )
      for (const r of rows) ids.add(r.id)
    }
    return ids
  }

  const [pendingIds, forRevisionIds] = await Promise.all([
    fetchIdsForStatus('pending'),
    fetchIdsForStatus('for_revision'),
  ])

  return { pending: pendingIds.size, forRevision: forRevisionIds.size }
}
