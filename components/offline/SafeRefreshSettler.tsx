'use client'
import { useSettleOwedRefresh } from '@/lib/ui/safe-refresh'

/**
 * Renders nothing. Mounted ONCE in app/dashboard/layout.tsx (always mounted, whatever page is open). A recovery refresh that a form or dialog owed
 * when it unmounted (the save was rejected, the dialog closed) is settled here with one silent refresh: at once, then when the browser comes back
 * online or the tab becomes visible, and on a backoff (5 s, 15 s, then every 60 s) while the tab is visible and online, until it succeeds. See lib/ui/safe-refresh.ts.
 */
export function SafeRefreshSettler() {
  useSettleOwedRefresh()
  return null
}
