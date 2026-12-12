'use client'

import { useEffect } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { createClient } from '@/lib/supabase/client'

// Bumps the caller's own `profiles.last_seen_at` via the `touch_last_seen`
// RPC on mount and every 15 minutes while mounted. Throttled through
// localStorage so it fires at most once per ~15 min across reloads and tabs.
// Renders nothing.
const PING_KEY = 'ew:lastSeenPing'
const INTERVAL_MS = 15 * 60 * 1000

export default function HeartbeatTracker() {
  const safeRefresh = useSafeRefresh()

  // Refresh stale lists when the app returns from background after >60 s.
  // Separate effect from the heartbeat (single responsibility).
  useEffect(() => {
    let hiddenAt = 0
    const onVis = () => {
      if (document.hidden) {
        hiddenAt = Date.now()
      } else if (hiddenAt && Date.now() - hiddenAt > 60_000) {
        // Silent: a background refresh that cannot reach the server shows nothing and owes nothing (the next return retries).
        void safeRefresh({ silent: true })
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [safeRefresh])

  useEffect(() => {
    const supabase = createClient()

    function maybePing() {
      try {
        const last = Number(window.localStorage.getItem(PING_KEY) ?? 0)
        if (Number.isFinite(last) && Date.now() - last < INTERVAL_MS) return
        window.localStorage.setItem(PING_KEY, String(Date.now()))
        // RPC + view aren't in the generated types yet — cast at the boundary.
        ;(supabase as any).rpc('touch_last_seen').then(() => {}, () => {})
      } catch {
        // Swallow — heartbeat is best-effort, never user-facing.
      }
    }

    maybePing()
    const id = window.setInterval(maybePing, INTERVAL_MS)
    return () => window.clearInterval(id)
  }, [])

  return null
}
