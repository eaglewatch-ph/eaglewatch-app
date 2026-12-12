'use client'

import { useCallback } from 'react'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { pollDisciplineNewItemsCount } from './poll-actions'

/**
 * New-items signal for Discipline Cases. The list aggregates three sources;
 * only guard_movement_reports is in the realtime publication, so a realtime
 * listener would miss the primary IAS/flagged-deviation content. We poll a
 * combined head-count every 60s instead (PR8 §8; adding the other two tables
 * to the publication would be a migration, forbidden by §9).
 *
 * The count comes from the gated server action in ./poll-actions.ts rather
 * than the browser Supabase client — same shape as the DO card pills
 * (DoAwaitingIasPill and siblings), which useNewRowsSignal already supports.
 */
export function DisciplineNewItemsBanner({ cutoffIso, cutoffDate }: { cutoffIso: string; cutoffDate: string }) {
  const countFn = useCallback(
    () => pollDisciplineNewItemsCount(cutoffIso, cutoffDate),
    [cutoffIso, cutoffDate],
  )

  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} stale={stale} noun="case" />
}
