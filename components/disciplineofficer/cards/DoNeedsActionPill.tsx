'use client'
import { useCallback } from 'react'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'
import { pollDoNeedsActionCount } from '@/lib/dashboard/role-home/fetchers/discipline-officer/poll-actions'

/** 60s-poll "▲ N new case(s)" pill for the DO Needs-Action card. */
export function DoNeedsActionPill() {
  const countFn = useCallback(() => pollDoNeedsActionCount(), [])
  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <CardRefreshPill newCount={newCount} onRefreshed={reset} stale={stale} noun="case" />
}
