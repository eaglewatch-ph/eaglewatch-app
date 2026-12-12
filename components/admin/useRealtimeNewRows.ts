// components/admin/useRealtimeNewRows.ts
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import {
  INITIAL_REALTIME_SEEN,
  foldRealtimeRow,
  resetRealtimeSeen,
  type RealtimeSeen,
} from '@/lib/ui/realtime-new-rows'

type Row = Record<string, unknown>

/**
 * Realtime sibling of `useNewRowsSignal`: subscribes to postgres_changes on a
 * published table and reports how many DISTINCT new rows (matching `predicate`)
 * have arrived since the page loaded / last refresh. Feeds the same
 * `TapToRefreshBanner`. Used for tables that ARE in the supabase_realtime
 * publication (Sprint 10 PR8b §2). We never auto-refresh — the banner refreshes
 * on tap — so scroll position is never yanked.
 */
export function useRealtimeNewRows(opts: {
  table: string
  channelName: string
  event?: 'INSERT' | 'UPDATE' | '*'
  /** Client-side filter on payload.new; default: count every row. */
  predicate?: (row: Row) => boolean
  /** Side-effect fired once per newly-counted row (e.g. a toast). */
  onNew?: (row: Row) => void
}): { newCount: number; reset: () => void } {
  const { table, channelName, event = 'INSERT', predicate, onNew } = opts
  const [state, setState] = useState<RealtimeSeen>(INITIAL_REALTIME_SEEN)

  // Hold the latest callbacks so prop changes don't re-arm the subscription.
  const predicateRef = useRef(predicate)
  predicateRef.current = predicate
  const onNewRef = useRef(onNew)
  onNewRef.current = onNew
  // Distinct row ids we've already fired onNew for. Mirrors the fold's dedupe,
  // but lets the side-effect run OUTSIDE the setState updater — React StrictMode
  // double-invokes updaters in dev, and a side-effect inside one would fire
  // onNew (e.g. the queue toast) twice per row. The updater stays pure.
  const firedRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const supabase = createClient()
    // Unique topic per (re)subscribe — supabase.channel() dedupes by topic on the
    // singleton browser client, so a static name returns the previous,
    // still-joined channel on remount / StrictMode double-mount and the .on()
    // call then throws "cannot add postgres_changes callbacks … after subscribe()".
    const channel = supabase.channel(`${channelName}:${Math.random().toString(36).slice(2)}`)
    channel
      .on(
        'postgres_changes',
        { event, schema: 'public', table },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (payload: any) => {
          const row = (payload?.new ?? {}) as Row
          const id = typeof row.id === 'string' ? row.id : null
          const matches = predicateRef.current ? predicateRef.current(row) : true
          // Pure fold drives the count (idempotent → safe under StrictMode).
          setState((s) => foldRealtimeRow(s, id, matches).state)
          // Side-effect, guarded so it runs exactly once per distinct row.
          if (matches && id && !firedRef.current.has(id)) {
            firedRef.current.add(id)
            onNewRef.current?.(row)
          }
        },
      )
      .subscribe()
    return () => {
      supabase.removeChannel(channel)
    }
  }, [table, channelName, event])

  const reset = useCallback(() => {
    firedRef.current = new Set()
    setState((s) => resetRealtimeSeen(s))
  }, [])
  return { newCount: state.newCount, reset }
}
