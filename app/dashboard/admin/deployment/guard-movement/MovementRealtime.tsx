'use client'

import { useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { RETRY_DELAYS_MS, REPEAT_DELAY_MS, createSilentRefreshRetry } from '@/lib/ui/silent-refresh-retry'

export { RETRY_DELAYS_MS, REPEAT_DELAY_MS }

/**
 * Auto-refreshes the admin Guard Movement page when a supervisor/SA files a
 * new movement report or a reviewer updates one. Changes on this page are
 * rare enough that we subscribe to every INSERT/UPDATE on the table and
 * debounce a safe refresh (silent: the page it refreshes is not being edited and
 * a connection-lost toast per realtime event would be noise) — no need to scope-filter client-side.
 *
 * When `notifyNewPending` is set, a freshly-filed PENDING movement (INSERT
 * with review_status='pending' — i.e. a supervisor/SA filing that needs admin
 * action) also raises a toast, so the admin notices the silent refresh
 * brought in new work. Admin-direct filings land 'acknowledged' and don't
 * toast. Multiple arrivals inside the debounce window collapse into one toast.
 *
 * Realtime comes from Supabase, not from the Next server, so an event can arrive while the app server is briefly unreachable (a deploy, a blip). The
 * silent refresh then comes back 'unreachable' and shows nothing; the page is stale and nothing else would flush it until another movement is filed.
 * So a refresh that did not land while work is outstanding re-schedules itself (RETRY_DELAYS_MS, then every REPEAT_DELAY_MS while visible and online) and is also tried at once when the
 * browser comes back online or the tab becomes visible.
 */
export default function MovementRealtime({
  channelName = 'admin-guard-movement-realtime',
  notifyNewPending = false,
}: { channelName?: string; notifyNewPending?: boolean } = {}) {
  const safeRefresh = useSafeRefresh()
  const pendingRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // New pending INSERTs seen since the last flush (for the collapsed toast).
  const newPendingRef = useRef(0)

  useEffect(() => {
    const supabase = createClient()
    // Unique topic per (re)subscribe — supabase.channel() dedupes by topic on the
    // singleton browser client, so a static name returns the previous,
    // still-joined channel on remount / StrictMode double-mount and the .on()
    // call then throws "cannot add postgres_changes callbacks … after subscribe()".
    const channel = supabase.channel(`${channelName}:${Math.random().toString(36).slice(2)}`)

    // An unreachable (or cancelled) refresh brought nothing in: the count is kept instead of claiming 'The queue has been refreshed.', and the shared
    // helper re-tries (5 s / 15 s / 30 s, then every 60 s while visible and online, `online`, tab visible) — the next realtime event may be a long way off.
    const retry = createSilentRefreshRetry({
      refresh: () => safeRefresh({ silent: true }),
      debouncing: () => pendingRef.current !== null,
      onLanded: () => {
        if (notifyNewPending && newPendingRef.current > 0) {
          const n = newPendingRef.current
          newPendingRef.current = 0
          toast.info(
            n === 1 ? 'New pending movement filed' : `${n} new pending movements filed`,
            { description: 'The queue has been refreshed.' },
          )
        }
      },
    })

    function scheduleRefresh() {
      retry.markStale()
      if (pendingRef.current) clearTimeout(pendingRef.current)
      pendingRef.current = setTimeout(() => {
        pendingRef.current = null
        retry.flush()
      }, 400)
    }

    channel
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'guard_movement_reports' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (payload: any) => {
          if (
            notifyNewPending &&
            payload?.eventType === 'INSERT' &&
            payload?.new?.review_status === 'pending'
          ) {
            newPendingRef.current += 1
          }
          scheduleRefresh()
        },
      )
      .subscribe()

    return () => {
      retry.dispose()
      if (pendingRef.current) clearTimeout(pendingRef.current)
      supabase.removeChannel(channel)
    }
  }, [safeRefresh, channelName, notifyNewPending])

  return null
}
