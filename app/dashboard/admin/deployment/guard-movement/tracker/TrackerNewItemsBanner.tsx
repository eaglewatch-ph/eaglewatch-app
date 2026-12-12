// app/dashboard/admin/deployment/guard-movement/tracker/TrackerNewItemsBanner.tsx
'use client'

import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'
import { isInTrackerScope } from './in-scope'

/**
 * Out-Guards tracker new-items signal. guard_movement_reports IS in the
 * realtime publication, but the events that change the tracker are review
 * status *transitions* (a filing being acknowledged), not the original
 * INSERT — so we listen to all changes and count a row only once it enters
 * tracker scope (PR8b §2). Replaces the old <MovementRealtime> auto-refresh:
 * we never auto-refresh, so the admin's scroll position is never yanked.
 */
export function TrackerNewItemsBanner() {
  const { newCount, reset } = useRealtimeNewRows({
    table: 'guard_movement_reports',
    channelName: 'admin-tracker-new-items',
    event: '*',
    predicate: isInTrackerScope,
  })
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="out-guard" />
}
