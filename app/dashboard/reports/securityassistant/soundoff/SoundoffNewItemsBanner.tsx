'use client'

import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * "N new sound-offs — tap to refresh" pill for the SA Sound-off dashboard.
 * Subscribes to sa_soundoffs INSERTs + UPDATEs (event '*') — the dashboard is a
 * global recent-activity monitor, not detachment-scoped, so every new OR edited
 * filing is relevant. Banner-only — no toast — and refreshes on tap, so
 * scroll/expanded state are never yanked.
 */
export function SoundoffNewItemsBanner() {
  const { newCount, reset } = useRealtimeNewRows({
    table: 'sa_soundoffs',
    channelName: 'sa-soundoff-dashboard-new-items',
    event: '*',
  })

  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="sound-off" />
}
