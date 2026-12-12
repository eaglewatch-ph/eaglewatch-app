'use client'
import { useCallback } from 'react'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'
import { pollSaSoundoffCount } from '@/lib/dashboard/role-home/fetchers/sa/poll-actions'

/** 60s-poll "▲ N new sound-offs" pill for the SA stores/sound-off board card. */
export function SaSoundoffNewPill({ detachmentIds }: { detachmentIds: string[] }) {
  const countFn = useCallback(
    () => pollSaSoundoffCount({ detachmentIds }),
    [detachmentIds],
  )
  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <CardRefreshPill newCount={newCount} onRefreshed={reset} stale={stale} noun="sound-off" />
}
