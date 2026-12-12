// app/dashboard/admin/non-conforming-tags/NonConformingNewItemsBanner.tsx
'use client'

import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * Non-Conforming Tags new-items signal. non_conforming_tags is now in the
 * realtime publication (PR8d), so we count INSERTs of new (unresolved) tags
 * directly instead of polling. A freshly-tagged row arrives with resolved_at
 * null → counted; the pill refreshes only on tap (no scroll-yank).
 */
export function NonConformingNewItemsBanner() {
  const { newCount, reset } = useRealtimeNewRows({
    table: 'non_conforming_tags',
    channelName: 'admin-nc-new-items',
    event: 'INSERT',
    predicate: (row) => row.resolved_at == null,
  })
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="tag" />
}
