'use client'
import { useCallback } from 'react'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'
import { pollDoAwaitingIasCount } from '@/lib/dashboard/role-home/fetchers/discipline-officer/poll-actions'

/** 60s-poll "▲ N new flagged deviation(s)" pill for the DO Awaiting-IAS card. */
export function DoAwaitingIasPill() {
  const countFn = useCallback(() => pollDoAwaitingIasCount(), [])
  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <CardRefreshPill newCount={newCount} onRefreshed={reset} stale={stale} noun="flagged deviation" />
}
