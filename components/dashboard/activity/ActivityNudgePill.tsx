'use client'

// components/dashboard/activity/ActivityNudgePill.tsx
// Realtime nudge pill: shows "▲ N new — refresh" when the realtime channel
// delivers new movement or guard-request events since the component mounted.
// Counting lives in useRealtimeNewCount (shared with the activity drawer).

import { useTransition } from 'react'
import { useRealtimeNewCount } from '@/lib/hooks/useRealtimeNewCount'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

export function ActivityNudgePill() {
  const safeRefresh = useSafeRefresh()
  const { count, reset } = useRealtimeNewCount()
  const [isPending, startTransition] = useTransition()

  if (count === 0) return null

  return (
    <button
      type="button"
      disabled={isPending}
      onClick={() => {
        // Probe first; the counter resets only once the refresh ran (an unreachable server leaves the pill up for another tap). The refresh and the
        // reset run inside this transition, so the pill stays disabled until the refreshed rows land.
        startTransition(async () => { await safeRefresh({ onRefreshed: reset, startTransition }) })
      }}
      className={`flex items-center gap-1 rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-[10px] font-semibold text-blue-600 hover:bg-blue-100 transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${TAP_MD}`}
      aria-label={`${count} new ${count === 1 ? 'event' : 'events'} — refresh`}
    >
      <span aria-hidden="true">▲</span>
      {count} new — refresh
    </button>
  )
}
