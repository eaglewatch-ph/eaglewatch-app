'use client'

// components/movements/records/RecordsNewItemsBanner.tsx

import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * Guard Movement · Records new-items signal. Records shows every movement row,
 * so a realtime INSERT IS a new visible row (PR8b §2). Replaces the old
 * <MovementRealtime> auto-refresh — no auto-refresh, no scroll-yank while an
 * admin pages through history.
 *
 * `channelName` + `detachmentIds` let the supervisors-portal Movements tab
 * (Task 9) reuse this banner scoped to the supervisor's own detachments —
 * a distinct channel name (so it doesn't share/collide with the admin
 * page's subscription) and a client-side predicate that only counts INSERTs
 * for detachments the supervisor can see. Both default to the admin page's
 * existing behavior (no scoping) so that call site is unaffected.
 */
export function RecordsNewItemsBanner({
  channelName = 'admin-records-new-items',
  detachmentIds,
}: {
  channelName?: string
  /** Detachment allowlist. undefined = unscoped (admin Records — counts
   *  every INSERT). Portal callers pass their supervisor's detachment ids. */
  detachmentIds?: string[]
}) {
  const scopeSet = detachmentIds ? new Set(detachmentIds) : null
  const { newCount, reset } = useRealtimeNewRows({
    table: 'guard_movement_reports',
    channelName,
    event: 'INSERT',
    predicate: scopeSet ? (row) => scopeSet.has(String(row.detachment_id)) : undefined,
  })
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="record" />
}
