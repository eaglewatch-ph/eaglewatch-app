'use client'

import { useEffect } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'

/** Waits before a refresh that did not happen is tried again; the last one repeats. */
const RETRY_MS = [10_000, 30_000, 60_000] as const

/**
 * Refreshes the board when a status is next due to change by time alone, when the tab is visible (a hidden tab refreshes
 * as soon as it is shown again). A refresh that did not happen (the server out of reach) is tried again after 10 s, 30 s, then every
 * 60 s, and at once when the browser is back online or the tab is shown. The wait is worked out from the server's own two instants,
 * so the browser's clock is not read.
 */
export default function BoardClock({ nowMs, nextChangeAt }: { nowMs: number; nextChangeAt: number | null }) {
  const safeRefresh = useSafeRefresh()
  useEffect(() => {
    if (nextChangeAt === null) return
    let gone = false
    let due = false
    let retry: ReturnType<typeof setTimeout> | undefined
    let tries = 0
    const refresh = async () => {
      clearTimeout(retry)
      if (!due || document.visibilityState !== 'visible') return
      const result = await safeRefresh({ silent: true })
      if (gone) return
      clearTimeout(retry)
      if (result === 'refreshed') { due = false; return }
      retry = setTimeout(() => { void refresh() }, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)])
    }
    const again = () => { void refresh() }
    const timer = setTimeout(() => { due = true; again() }, Math.max(0, nextChangeAt - nowMs) + 1000)
    window.addEventListener('online', again)
    const offVisible = onPageVisibilityChange((state) => { if (state === 'visible') again() })
    return () => {
      gone = true
      clearTimeout(timer)
      clearTimeout(retry)
      window.removeEventListener('online', again)
      offVisible()
    }
  }, [nowMs, nextChangeAt, safeRefresh])
  return null
}
