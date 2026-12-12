// app/dashboard/admin/deployment/guard-movement/new-guards/NewGuardsNewItemsBanner.tsx
'use client'

import { useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'

const NEW_GUARD_STATUSES = ['new_guard', 'for_interview', 'for_ojt']

/**
 * New-Guards new-items signal. The page is sourced from the employees table
 * (onboarding statuses), which is NOT in the realtime publication — so we poll
 * the onboarding head-count every 60s (PR8c). A guard entering the pipeline
 * raises the count → pill.
 */
export function NewGuardsNewItemsBanner() {
  const countFn = useCallback(async (): Promise<number | null> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = createClient() as any
    const { count, error } = await supabase
      .from('employees')
      .select('id', { count: 'exact', head: true })
      .in('status', NEW_GUARD_STATUSES)
    return error ? null : count ?? 0
  }, [])

  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} stale={stale} noun="guard" />
}
