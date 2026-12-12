// lib/deployment-soundoff/escalations.ts — service-role reads of the arrival
// discipline bridge. RLS default-deny, so these go through createAdminClient.
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

/** Movement_ids already claimed by a filed case (effective_date >= windowStart,
 *  so we only subtract claims relevant to the current window). THROWS on a failed read: an empty set would list
 *  already-charged dates as new. */
export async function getClaimedMovementIds(windowStart: string): Promise<Set<string>> {
  const admin = createAdminClient()
  // Paged (the API answers at most 1,000 rows) and THROWS on an error or a status-0 reply, never a short set.
  const rows = await fetchAllRows<{ movement_id: string }>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('arrival_discipline_escalation_dates')
      .select('movement_id')
      .gte('effective_date', windowStart),
  ).catch(() => { throw new Error('Arrival claimed-dates read failed') })
  return new Set(rows.map((r) => r.movement_id))
}

export type RecentArrivalEscalation = {
  id: string
  guardId: string
  detachmentId: string
  missedCount: number
  lateCount: number
  blotterCaseNo: string | null
  iasId: string | null
  filedAt: string
  guardName: string | null
  detachmentName: string | null
}

/** Cases filed on/after `sinceDate` for the given detachments (null = all). For
 *  the compliance "recently filed" strip. THROWS on a failed read (an empty strip would say nothing was filed). */
export async function getRecentArrivalEscalations(
  detachmentIds: string[] | null,
  sinceDate: string,
): Promise<RecentArrivalEscalation[]> {
  const admin = createAdminClient()
  const SELECT =
    'id, guard_id, detachment_id, missed_count, late_count, blotter_case_no, ias_id, filed_at,' +
    ' guard:employees!guard_id(full_name), detachment:detachments!detachment_id(name)'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const map = (r: any): RecentArrivalEscalation => ({
    id: r.id,
    guardId: r.guard_id,
    detachmentId: r.detachment_id,
    missedCount: r.missed_count,
    lateCount: r.late_count,
    blotterCaseNo: r.blotter_case_no,
    iasId: r.ias_id,
    filedAt: r.filed_at,
    guardName: r.guard?.full_name ?? null,
    detachmentName: r.detachment?.name ?? null,
  })
  const sinceUtc = phtDayBoundsUtc(sinceDate).gteUtc
  // Paged past the API's 1,000-row cap; stable order (newest first, then id).
  if (detachmentIds == null) {
    const rows = await fetchAllRows<any>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any)
        .from('arrival_discipline_escalations')
        .select(SELECT)
        .gte('filed_at', sinceUtc)
        .order('filed_at', { ascending: false }),
    ).catch(() => { throw new Error('Arrival recent-escalations read failed') })
    return rows.map(map)
  }
  if (detachmentIds.length === 0) return []
  const rows = await selectAllInChunks<any>(
    detachmentIds,
    (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any)
        .from('arrival_discipline_escalations')
        .select(SELECT)
        .in('detachment_id', chunk)
        .gte('filed_at', sinceUtc)
        .order('filed_at', { ascending: false }),
  )
  return rows.map(map)
}
