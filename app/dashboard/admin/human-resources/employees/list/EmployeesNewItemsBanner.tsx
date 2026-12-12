'use client'

import { useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'

/**
 * New-items signal for the employees list. employees is not in the realtime
 * publication, so we poll the total head-count every 60s (PR8 §8); any new
 * hire INSERT bumps the count regardless of the active filter/tier.
 */
export function EmployeesNewItemsBanner() {
  const countFn = useCallback(async (): Promise<number | null> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = createClient() as any
    const { count, error } = await supabase.from('employees').select('id', { count: 'exact', head: true })
    return error ? null : count ?? 0
  }, [])

  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} stale={stale} noun="employee" />
}
