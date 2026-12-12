'use client'
import { useCallback } from 'react'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'
import { pollSaUirCount } from '@/lib/dashboard/role-home/fetchers/sa/poll-actions'

/** 60s-poll "▲ N new UIRs" pill for the SA UIR review-queue card. */
export function SaUirNewPill({
  storeIds,
  detachmentIds,
}: {
  storeIds: string[]
  detachmentIds: string[]
}) {
  const countFn = useCallback(
    () => pollSaUirCount({ storeIds, detachmentIds }),
    [storeIds, detachmentIds],
  )
  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <CardRefreshPill newCount={newCount} onRefreshed={reset} stale={stale} noun="UIR" />
}
