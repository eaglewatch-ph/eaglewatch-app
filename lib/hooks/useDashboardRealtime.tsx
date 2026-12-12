// lib/hooks/useDashboardRealtime.tsx
// One multiplexed Supabase Realtime channel for the admin dashboard's 3
// realtime cards. Provider mounts the channel; consumers select their slice
// via useDashboardRealtime(). See spec §4.
//
// State lives in a store (useSyncExternalStore), not in provider state: the
// provider wraps every admin page, its status flips as the channel connects on
// page load and every realtime event lands in it. A new context value at a
// moment when parts of the page are still streaming in makes React client-
// render each of those, leaving the server copy parked as duplicate DOM (see
// lib/ui/keyed-registry.ts). With a store only the consumers re-render.
'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { createClient } from '@/lib/supabase/client'
import { onPageVisibilityChange } from '@/lib/ui/use-page-visible'
import type { InboxItem } from '@/lib/dashboard/actions/inbox'
import { createSeqGenerator } from './realtime-helpers'
import { authenticateRealtime } from '@/lib/supabase/realtime-auth'

// --- Types ----------------------------------------------------------------

export type RealtimeEvent<T> = {
  type: 'insert' | 'update'
  row: T
  seq: number
}

export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'offline'

// Row shapes for the 4 subscribed tables. Keep loose (Record<string, unknown>)
// for incidents + guard requests + movements until callers refine.
type CriticalIncidentRow = { id: string; resolved_at: string | null } & Record<string, unknown>
type GuardRequestRow = { id: string; status: string } & Record<string, unknown>
type GuardMovementRow = { id: string; review_status?: string } & Record<string, unknown>

type RealtimeState = {
  latestInboxEvent: RealtimeEvent<InboxItem> | null
  latestIncidentEvent: RealtimeEvent<CriticalIncidentRow> | null
  latestGuardRequestEvent: RealtimeEvent<GuardRequestRow> | null
  latestMovementEvent: RealtimeEvent<GuardMovementRow> | null
  connectionStatus: ConnectionStatus
}

type Action =
  | { kind: 'inbox';  event: RealtimeEvent<InboxItem> }
  | { kind: 'incident'; event: RealtimeEvent<CriticalIncidentRow> }
  | { kind: 'guard_request'; event: RealtimeEvent<GuardRequestRow> }
  | { kind: 'movement'; event: RealtimeEvent<GuardMovementRow> }
  | { kind: 'status'; status: ConnectionStatus }

function reducer(state: RealtimeState, action: Action): RealtimeState {
  switch (action.kind) {
    case 'inbox':         return { ...state, latestInboxEvent: action.event }
    case 'incident':      return { ...state, latestIncidentEvent: action.event }
    case 'guard_request': return { ...state, latestGuardRequestEvent: action.event }
    case 'movement':      return { ...state, latestMovementEvent: action.event }
    case 'status':        return { ...state, connectionStatus: action.status }
  }
}

const initialState: RealtimeState = {
  latestInboxEvent: null,
  latestIncidentEvent: null,
  latestGuardRequestEvent: null,
  latestMovementEvent: null,
  connectionStatus: 'connecting',
}

// --- Context --------------------------------------------------------------

export type RealtimeContextValue = RealtimeState & { retry: () => void }

type RealtimeStore = {
  get: () => RealtimeState
  dispatch: (action: Action) => void
  subscribe: (listener: () => void) => () => void
}

function createRealtimeStore(): RealtimeStore {
  let state = initialState
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    dispatch(action) {
      state = reducer(state, action)
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

const getInitialState = () => initialState
const Ctx = createContext<{ store: RealtimeStore; retry: () => void }>({
  store: { get: getInitialState, dispatch: () => {}, subscribe: () => () => {} },
  retry: () => {},
})

export function useDashboardRealtime(): RealtimeContextValue {
  const { store, retry } = useContext(Ctx)
  const state = useSyncExternalStore(store.subscribe, store.get, getInitialState)
  return useMemo(() => ({ ...state, retry }), [state, retry])
}

// --- Provider -------------------------------------------------------------

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const

export function DashboardRealtimeProvider({
  userId,
  children,
}: {
  userId: string
  children: ReactNode
}) {
  const [store] = useState(createRealtimeStore)
  const dispatch = store.dispatch
  const nextSeqRef = useRef(createSeqGenerator())
  const reconnectAttemptRef = useRef(0)
  const [retryNonce, setRetryNonce] = useState(0)
  const retry = useCallback(() => {
    reconnectAttemptRef.current = 0 // reset backoff so retry reconnects immediately
    setRetryNonce((n) => n + 1)
  }, [])

  function dispatchStatus(status: ConnectionStatus) {
    dispatch({ kind: 'status', status })
  }

  useEffect(() => {
    let cancelled = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    const supabase = createClient()
    const nextSeq = nextSeqRef.current

    // Declared at effect scope so the visibility handler + cleanup always reference the
    // current channel. subscribe() reassigns it on every (re)connect.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let channel: any = null
    // False while the current channel joined WITHOUT the user's token (getSession timed out / was slow / threw): it
    // authenticates as anon, so SUBSCRIBED does not mean live and the store must not say 'open' (#1994). This feed has no
    // read to poll; its stand-in is the 'reconnecting' status (the offline pill and its Retry, and the rebuild when the tab
    // becomes visible) until the token is applied.
    let authed = false
    let stopAuthWatch: () => void = () => {}
    // Bumped by every subscribe() and every late-auth rebuild: an attempt that finds its number stale after an await was
    // superseded (the visibility handler re-enters subscribe() while an earlier one is still inside authenticateRealtime)
    // and must drop out instead of overwriting the newer attempt's channel, auth watcher and flags.
    let attemptSeq = 0

    // The token reached the socket AFTER this channel's join was sent. realtime-js only pushes `access_token` to a channel
    // that is already joined (a joining one just gets its join payload updated, and the join message already sent keeps
    // the anon token), so the old channel can never be trusted: build a fresh one whose join carries the token and let only
    // ITS SUBSCRIBED report 'open'. The new channel is created before the old one is removed so the socket is not torn down.
    function onLateAuth() {
      if (cancelled) return
      attemptSeq += 1
      authed = true
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null } // the rebuild replaces a pending reconnect
      const old = channel
      buildChannel()
      if (old) supabase.removeChannel(old)
    }

    async function subscribe() {
      if (cancelled) return
      const my = ++attemptSeq
      stopAuthWatch()
      stopAuthWatch = () => {}
      authed = false
      // Authenticate the realtime socket as the signed-in user BEFORE
      // subscribing. Every subscribed table (admin_notifications,
      // sa_critical_incidents, guard_requests, guard_movement_reports) is
      // RLS-gated; if the channel connects before the session token is applied
      // it authenticates as `anon`, the per-subscriber RLS check fails, and
      // postgres_changes events are silently dropped. (Same race already fixed
      // in useSoundoffFeed.) setAuth closes it in every env.
      // Time-boxed (see authenticateRealtime): getSession() waits on a browser auth lock that can stay stuck after the phone
      // backgrounds, and an unbounded await here froze the feed before it ever subscribed. On a timeout / throw we
      // subscribe anyway as an UNAUTHENTICATED channel (authed stays false) and apply the token if it arrives later.
      const auth = await authenticateRealtime(supabase, { source: 'realtime', cancelled: () => cancelled, onLateAuth })
      if (cancelled || my !== attemptSeq) { auth.stop(); return }
      stopAuthWatch = auth.stop
      authed = auth.authed
      buildChannel()
    }

    // Creates and joins the channel. Synchronous, so it runs against the socket's CURRENT token: a channel built after
    // setAuth carries it in its join.
    function buildChannel() {
      // Unique channel topic per subscribe() call. supabase.channel(topic)
      // DEDUPES by topic, and createClient() is a module singleton whose
      // channel registry survives React remounts / client-side navigations.
      // A static `dashboard-admin:${userId}` topic meant a re-subscribe
      // (StrictMode double-mount, navigating back to an admin page, or a
      // visibility/retry reconnect) returned the PREVIOUS, still-joined
      // channel — and adding a `postgres_changes` listener to an
      // already-subscribed channel throws "cannot add `postgres_changes`
      // callbacks … after `subscribe()`", crashing into the error boundary.
      // A fresh topic guarantees a fresh channel whose listeners are always
      // registered before subscribe(). userId stays in the topic for
      // server-side realtime-log readability.
      const ch = supabase.channel(
        `dashboard-admin:${userId}:${Math.random().toString(36).slice(2)}`,
      )
      channel = ch

      // Action Inbox: INSERT (only if unread) + UPDATE.
      channel.on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'admin_notifications' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          if (p.new?.status !== 'unread') return
          dispatch({ kind: 'inbox', event: { type: 'insert', row: p.new, seq: nextSeq() }})
        })
      channel.on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'admin_notifications' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          dispatch({ kind: 'inbox', event: { type: 'update', row: p.new, seq: nextSeq() }})
        })

      // Critical Incidents: INSERT + UPDATE (only when still open).
      channel.on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'sa_critical_incidents' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          dispatch({ kind: 'incident', event: { type: 'insert', row: p.new, seq: nextSeq() }})
        })
      channel.on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'sa_critical_incidents' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          // Forward ALL incident updates. Resolution (resolved_at flipping from
          // null to non-null) is the most important transition for the pill —
          // it decrements activeCount and increments awaitingReviewCount. The
          // consumer inspects p.new.resolved_at to decide which counter moves.
          dispatch({ kind: 'incident', event: { type: 'update', row: p.new, seq: nextSeq() }})
        })

      // Pending Guard Requests: INSERT (if pending/flagged) + UPDATE.
      channel.on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'guard_requests' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          if (!['pending','flagged'].includes(p.new?.status)) return
          dispatch({ kind: 'guard_request', event: { type: 'insert', row: p.new, seq: nextSeq() }})
        })
      channel.on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'guard_requests' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          dispatch({ kind: 'guard_request', event: { type: 'update', row: p.new, seq: nextSeq() }})
        })

      // Guard Movements: INSERT + UPDATE (all review-status changes).
      channel.on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'guard_movement_reports' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          dispatch({ kind: 'movement', event: { type: 'insert', row: p.new, seq: nextSeq() }})
        })
      channel.on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'guard_movement_reports' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (p: any) => {
          dispatch({ kind: 'movement', event: { type: 'update', row: p.new, seq: nextSeq() }})
        })

      ch.subscribe((status) => {
        // A channel that was replaced (late-auth rebuild) reports nothing: only the live one drives the status.
        if (cancelled || ch !== channel) return
        if (status === 'SUBSCRIBED') {
          // Joined as anon: no event will reach us yet, so do not claim 'open'. A late token REBUILDS the channel (onLateAuth)
          // and only the rebuilt channel's SUBSCRIBED, which carries the token, reports 'open'.
          if (!authed) { dispatchStatus('reconnecting'); return }
          reconnectAttemptRef.current = 0
          dispatchStatus('open')
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          dispatchStatus('reconnecting')
          const idx = Math.min(reconnectAttemptRef.current, BACKOFF_MS.length - 1)
          const delay = BACKOFF_MS[idx]
          reconnectAttemptRef.current += 1
          // Remove THIS channel (captured locally) — `channel` may already
          // point to a newer one if a reconnect re-ran subscribe().
          supabase.removeChannel(ch)
          reconnectTimer = setTimeout(subscribe, delay)
        } else if (status === 'CLOSED') {
          // Normal cleanup on unmount; do not dispatch.
        }
      })
    }

    // Fire-and-forget: subscribe() is async (setAuth) and assigns the effect-
    // scoped `channel`. The `cancelled` guard inside makes a late resolution
    // after unmount a no-op.
    void subscribe()

    // Pause reconnects while tab hidden; restart if dropped while away.
    // Reads the store, never a closure over a render's state: a CHANNEL_ERROR
    // while hidden must be visible here when the tab comes back.
    const offVisibility = onPageVisibilityChange((state) => {
      if (state === 'visible') {
        if (store.get().connectionStatus !== 'open') {
          if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
          if (channel) supabase.removeChannel(channel)
          // subscribe() reassigns `channel` internally (async); don't capture
          // its Promise return.
          void subscribe()
        }
      } else {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      }
    })

    return () => {
      cancelled = true
      offVisibility()
      stopAuthWatch()
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (channel) supabase.removeChannel(channel)
    }
    // We deliberately depend ONLY on userId — reconnect logic owns its own
    // refs; we don't want re-subscribes on state changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, retryNonce])

  const value = useMemo(() => ({ store, retry }), [store, retry])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
