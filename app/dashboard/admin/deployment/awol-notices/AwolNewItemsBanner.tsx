'use client'

import { useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'

/**
 * New-items signal for the AWOL Notices tabs. awol_cases is not in the
 * realtime publication, so we poll a head-count every 60s (PR8 §8). `mode`
 * selects the tab predicate: 'review' = unconfirmed candidates the cron sweep
 * surfaces; 'active' = confirmed cases another admin may have just added.
 */
export function AwolNewItemsBanner({ mode }: { mode: 'review' | 'active' }) {
  const countFn = useCallback(async (): Promise<number | null> => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const supabase = createClient() as any
    let q = supabase
      .from('awol_cases')
      .select('id', { count: 'exact', head: true })
      .is('closed_at', null)
    q = mode === 'review' ? q.is('confirmed_at', null) : q.not('confirmed_at', 'is', null)
    const { count, error } = await q
    return error ? null : count ?? 0
  }, [mode])

  const { newCount, reset, stale } = useNewRowsSignal(countFn)
  return (
    <TapToRefreshBanner newCount={newCount} onRefreshed={reset} stale={stale} noun={mode === 'review' ? 'candidate' : 'case'} />
  )
}
