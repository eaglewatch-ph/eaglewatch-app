// app/dashboard/admin/deployment/guard-movement/QueueNewItemsBanner.tsx
'use client'

import { useRef } from 'react'
import { toast } from 'sonner'
import { TapToRefreshBanner } from '@/components/admin/TapToRefreshBanner'
import { useRealtimeNewRows } from '@/components/admin/useRealtimeNewRows'

/**
 * Main Guard Movement queue new-items signal. Replaces <MovementRealtime
 * notifyNewPending /> — we KEEP the "new pending filed" toast (so the admin
 * still notices new work) but DEFER the refresh to a pill tap instead of
 * auto-refreshing, so an admin mid-action is never yanked (PR8c).
 * Counts only freshly-filed PENDING movements (review_status='pending' on a
 * supervisor/SA filing); admin-direct filings land 'acknowledged' and are not
 * surfaced here, matching the old behaviour.
 */
export function QueueNewItemsBanner() {
  // Collapse a burst of arrivals into one toast (mirrors the old 400ms debounce).
  const burstRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const { newCount, reset } = useRealtimeNewRows({
    table: 'guard_movement_reports',
    channelName: 'admin-guard-movement-queue-new-items',
    event: 'INSERT',
    predicate: (row) => row.review_status === 'pending',
    onNew: () => {
      burstRef.current += 1
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        const n = burstRef.current
        burstRef.current = 0
        toast.info(
          n === 1 ? 'New pending movement filed' : `${n} new pending movements filed`,
          { description: 'Tap the banner to refresh the queue.' },
        )
      }, 400)
    },
  })

  return <TapToRefreshBanner newCount={newCount} onRefreshed={reset} noun="movement" />
}
