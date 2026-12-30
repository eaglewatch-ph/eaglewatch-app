'use client'

import { useEffect } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'

/**
 * Refreshes the board once when a status is next due to change by time alone, when the tab is visible (a hidden tab refreshes
 * as soon as it is shown again). The wait is worked out from the server's own two instants, so the browser's clock is not read.
 */
export default function BoardClock({ nowMs, nextChangeAt }: { nowMs: number; nextChangeAt: number | null }) {
  const safeRefresh = useSafeRefresh()
  useEffect(() => {
    if (nextChangeAt === null) return
    let stop = () => {}
    const refresh = () => { void safeRefresh({ silent: true }) }
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') return refresh()
      stop = onPageVisibilityChange((state) => { if (state === 'visible') { stop(); refresh() } })
    }, Math.max(0, nextChangeAt - nowMs) + 1000)
    return () => { clearTimeout(timer); stop() }
  }, [nowMs, nextChangeAt, safeRefresh])
  return null
}
