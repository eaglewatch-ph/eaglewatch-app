'use client'

import { useEffect, useRef } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { createSilentRefreshRetry } from '@/lib/ui/silent-refresh-retry'

/**
 * Subscribes to guard_movement_reports and leave_3rd_day_status inserts/updates
 * and triggers a silent, probed refresh (useSafeRefresh) when a change touches one of the guards on
 * this page. We subscribe broadly (all rows) and filter client-side against
 * the guardIds for this scope — Supabase realtime filters don't support
 * IN-lists, so this is simpler than a per-row channel.
 *
 * A short debounce coalesces bursts (e.g. admin acknowledges 10 reports in a
 * row) into a single refresh.
 */
export default function RosterRealtime({ guardIds }: { guardIds: string[] }) {
  const safeRefresh = useSafeRefresh()
  const guardSetRef = useRef(new Set(guardIds))
  const pendingRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Keep the set in sync with fresh guardIds without re-subscribing.
  useEffect(() => {
    guardSetRef.current = new Set(guardIds)
  }, [guardIds])

  useEffect(() => {
    if (guardIds.length === 0) return

    const supabase = createClient()
    // Unique topic per (re)subscribe — supabase.channel() dedupes by topic on the
    // singleton browser client, so a static name returns the previous,
    // still-joined channel on remount / StrictMode double-mount and the .on()
    // calls then throw "cannot add postgres_changes callbacks … after subscribe()".
    const channel = supabase.channel(`roster-realtime:${Math.random().toString(36).slice(2)}`)

    // Background repaint (h34): probed first, no toast. Realtime comes from Supabase, not the Next server, so an unreachable app server leaves the
    // roster stale: the shared helper re-tries (5 s / 15 s / 30 s, then every 60 s while visible and online, `online`, tab visible) instead of waiting for the next change event.
    const retry = createSilentRefreshRetry({
      refresh: () => safeRefresh({ silent: true }),
      debouncing: () => pendingRef.current !== null,
    })

    function scheduleRefresh() {
      retry.markStale()
      if (pendingRef.current) clearTimeout(pendingRef.current)
      pendingRef.current = setTimeout(() => {
        pendingRef.current = null
        retry.flush()
      }, 400)
    }

    function touchesScope(row: any): boolean {
      const gid = row?.guard_id
      return typeof gid === 'string' && guardSetRef.current.has(gid)
    }

    channel
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'guard_movement_reports' },
        (payload) => {
          if (touchesScope(payload.new) || touchesScope(payload.old)) scheduleRefresh()
        },
      )
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'leave_3rd_day_status' },
        (payload) => {
          if (touchesScope(payload.new)) scheduleRefresh()
        },
      )
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'back_to_duty_requests' },
        (payload) => {
          if (touchesScope(payload.new)) scheduleRefresh()
        },
      )
      .subscribe()

    return () => {
      retry.dispose()
      if (pendingRef.current) clearTimeout(pendingRef.current)
      supabase.removeChannel(channel)
    }
    // Intentionally not depending on guardIds — the ref is updated separately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeRefresh])

  return null
}
