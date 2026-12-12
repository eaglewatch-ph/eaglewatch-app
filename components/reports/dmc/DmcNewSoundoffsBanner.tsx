'use client'

import { useMemo } from 'react'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * "N new sound-offs — tap to refresh" pill for the DMC duty grids (McDonald's,
 * Planet Sports, supervisors-portal). Subscribes to guard_soundoffs INSERTs and
 * counts only those whose detachment_id is in the grid's visible scope, so the
 * pill never claims "new" rows that would not change the grid being viewed.
 * A no-post Day-Off (type 'day_off', detachment_id null, store_id = the guard's
 * home store) counts too when that store is one of `homeStoreIds` (#3024): the
 * grids show it read-only under its home store's site.
 * event '*' so a guard sound-off that is filed, ended, or edited all surface.
 * Refreshes on tap (router.refresh) — preserves scroll + expanded-cell state.
 */
type SoundoffPayload = Record<string, unknown>

/** Whether a realtime guard_soundoffs row changes the grid being viewed. Pure, exported for tests. */
export function soundoffAffectsGrid(
  row: SoundoffPayload,
  detachmentIds: ReadonlySet<string>,
  homeStoreIds: ReadonlySet<string>,
): boolean {
  if (typeof row.detachment_id === 'string') return detachmentIds.has(row.detachment_id)
  return row.type === 'day_off' && row.detachment_id == null && typeof row.store_id === 'string' && homeStoreIds.has(row.store_id)
}

export function DmcNewSoundoffsBanner({
  detachmentIds,
  homeStoreIds,
  channelKey,
}: {
  /** Visible/in-scope detachment IDs for the current grid. */
  detachmentIds: string[]
  /** Ids of the stores whose current site is in scope: admits a no-post Day-Off by its home store. Omit where the grid does not show those. */
  homeStoreIds?: string[]
  /** Distinct channel name per surface (e.g. the page's revalidatePath). */
  channelKey: string
}) {
  const idSet = useMemo(() => new Set(detachmentIds), [detachmentIds])
  const storeSet = useMemo(() => new Set(homeStoreIds ?? []), [homeStoreIds])

  const { newCount, reset } = useRealtimeNewRows({
    table: 'guard_soundoffs',
    channelName: `dmc-new-soundoffs:${channelKey}`,
    event: '*',
    predicate: (row) => soundoffAffectsGrid(row, idSet, storeSet),
  })

  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="sound-off" />
}
