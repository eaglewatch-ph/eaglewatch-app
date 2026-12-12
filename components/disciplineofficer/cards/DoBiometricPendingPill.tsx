'use client'
import { useCallback } from 'react'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { CardRefreshPill } from '@/components/sa-home/CardRefreshPill'
import { pollDoBiometricPendingCount } from '@/lib/dashboard/role-home/fetchers/discipline-officer/poll-actions'

/** 60s-poll "▲ N new violation(s)" pill for the DO Biometric-Pending card. */
export function DoBiometricPendingPill() {
  const countFn = useCallback(() => pollDoBiometricPendingCount(), [])
  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <CardRefreshPill newCount={newCount} onRefreshed={reset} stale={stale} noun="violation" />
}
