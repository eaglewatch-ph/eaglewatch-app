'use client'

import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * "N new sound-offs — tap to refresh" pill for the Arrival Sound-off monitor.
 * Subscribes to deployment_soundoffs (event '*' — arrival filed, confirmed, or
 * edited). The default board is global; when the user has filtered to a single
 * detachment, narrow the count to it. Requires the admin/supervisor SELECT
 * policy added in the companion migration, or realtime delivers nothing.
 */
export function ArrivalNewSoundoffsBanner({
  pickedDetachmentId,
}: {
  /** The single detachment the board is filtered to, or null for the all view. */
  pickedDetachmentId: string | null
}) {
  const { newCount, reset } = useRealtimeNewRows({
    table: 'deployment_soundoffs',
    channelName: `arrival-new-soundoffs:${pickedDetachmentId ?? 'all'}`,
    event: '*',
    predicate: pickedDetachmentId
      ? (row) => row.detachment_id === pickedDetachmentId
      : undefined,
  })

  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="sound-off" />
}
