'use client'

// app/dashboard/admin/website-leads/WebsiteLeadsNewItemsBanner.tsx
// Tap-to-refresh pill for the Website Leads inbox. Polls the count of
// 'new'-status rows every 60s (both tables are NOT in the realtime
// publication — mirrors the poll-based pattern from Sprint 10 PR8 §8).

import { useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useNewRowsSignal } from '@/components/admin/useNewRowsSignal'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'

export function WebsiteLeadsNewItemsBanner({
  tab,
}: {
  tab: 'inquiries' | 'applications'
}) {
  const countFn = useCallback(async (): Promise<number | null> => {
    const supabase = createClient() as any
    const table =
      tab === 'inquiries' ? 'website_inquiries' : 'website_applications'
    const { count, error } = await supabase
      .from(table)
      .select('id', { count: 'exact', head: true })
      .eq('status', 'new')
    return error ? null : (count ?? 0)
  }, [tab])

  const { newCount, reset, stale } = useNewRowsSignal(countFn)

  return (
    <TapToRefreshBanner
      newCount={newCount}
      stale={stale}
      onRefreshed={reset}
      noun={tab === 'inquiries' ? 'inquiry' : 'application'}
    />
  )
}
