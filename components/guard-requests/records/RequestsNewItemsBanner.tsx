'use client'

// components/guard-requests/records/RequestsNewItemsBanner.tsx
//
// Guard Requests sibling of components/movements/records/RecordsNewItemsBanner.tsx
// for the portal's Requests tab (Task 6/9). guard_requests IS in the
// supabase_realtime publication (used elsewhere by the roster's Guard
// Requests block), so a realtime INSERT is a new visible row here too — same
// tap-to-refresh pattern, no auto-refresh (never yanks scroll position while
// a supervisor pages through requests).

import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'

export function RequestsNewItemsBanner({ detachmentIds }: { detachmentIds: string[] }) {
  const scopeSet = new Set(detachmentIds)
  const { newCount, reset } = useRealtimeNewRows({
    table: 'guard_requests',
    channelName: 'portal-mr-requests-new-items',
    event: 'INSERT',
    predicate: (row) => scopeSet.has(String(row.detachment_id)),
  })
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="request" />
}
