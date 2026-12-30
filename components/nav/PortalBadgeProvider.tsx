'use client'

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { todayPHT } from '@/lib/datetime/pht'
import { countGuardsByDocExpiry } from '@/lib/doc201/guard-expiry-counts'
import { createValueStore, shallowEqual, useStoreValue, type ValueStore } from '@/lib/ui/value-store'
import { UnreadNotificationsProvider, useUnreadNotifications } from '@/components/notifications/UnreadNotificationsProvider'

type PreviewableSupervisor = { id: string; detachmentIds: string[] }

type PortalBadges = {
  unreadNotifications: number
  pendingRequests: number
  /** Guards with a doc expiring in the next DOC201_EXPIRING_WINDOW_DAYS. */
  expiringDocs: number
  /** Guards with a doc ALREADY expired. Counted separately (not folded into
   *  expiringDocs) so the nav can say red-then-amber the way the roster pill
   *  group does — and because the two mean different things to a supervisor:
   *  one is a deadline, the other is a debt. */
  expiredDocs: number
}

// The counts arrive from fetches after mount, so they are NOT the context value: a value that changes above the
// page's still-dehydrated Suspense boundaries makes React client-render them (duplicate ids, #1452). The context
// carries a store that never changes; readers subscribe to it (lib/ui/value-store.ts).
const PortalBadgeContext = createContext<ValueStore<PortalBadges>>(
  createValueStore<PortalBadges>({ unreadNotifications: 0, pendingRequests: 0, expiringDocs: 0, expiredDocs: 0 }, shallowEqual),
)

export function usePortalBadges(): PortalBadges {
  return useStoreValue(useContext(PortalBadgeContext))
}

function usePendingRequestsCount(detachmentIds: string[], isAdmin: boolean): number {
  // A count is kept with the scope it was read for, so another scope's number never shows.
  const [pending, setPending] = useState({ key: '', n: 0 })
  // Stable key so the effect doesn't re-run on every render's new array identity.
  // The NULL-scope count uses a constant key ('admin'): it ignores the (empty)
  // detachmentIds array passed down.
  const key = isAdmin ? 'admin' : detachmentIds.join(',')
  useEffect(() => {
    // A supervisor (own or previewed) with no sites has nothing to count. Admins may legitimately
    // pass an empty array (the layout no longer serializes their ~638-uuid
    // scope) — don't skip them.
    if (!isAdmin && detachmentIds.length === 0) return
    let cancelled = false
    const supabase = createClient()
    const refresh = async () => {
      // Scoped count via RPC. An admin not previewing passes p_detachment_ids: null — "count
      // everything RLS lets me see" — instead of shipping their full
      // ~638-uuid scope (~25 KB) in the POST body every 60s poll; SECURITY
      // INVOKER + RLS still bound the result. Supervisors keep the array
      // form (small arrays, and their RLS may be broader than the tab's
      // intended scope) — the uuid[] rides in the POST body so their scopes
      // don't hit the .in() URL-truncation limit that the old client-side
      // filter had to guard against with a >50 skip.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data, error } = await (supabase as any)
        .rpc('guard_requests_scope_count', { p_detachment_ids: isAdmin ? null : detachmentIds })
      if (!cancelled && !error && typeof data === 'number') setPending({ key, n: data })
    }
    refresh()
    const id = setInterval(refresh, 60_000)
    return () => { cancelled = true; clearInterval(id) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return pending.key === key ? pending.n : 0
}

function useDoc201Counts(detachmentIds: string[], isAdmin: boolean): { expiring: number; expired: number } {
  const [n, setN] = useState({ key: '', expiring: 0, expired: 0 })
  const key = isAdmin ? 'admin' : detachmentIds.join(',')
  useEffect(() => {
    // Supervisor scopes only (own, or one an admin previews; spec PR2 addendum §3): an app-wide
    // count is noise for admins, who pick a scope inside the tab anyway.
    if (isAdmin || detachmentIds.length === 0) return
    let cancelled = false
    const supabase = createClient()
    const refresh = async () => {
      try {
        const counts = await countGuardsByDocExpiry(supabase, detachmentIds, todayPHT())
        if (!cancelled) setN({ key, ...counts })
      } catch {
        // Badge is progressive enhancement — a failed poll leaves the last
        // count rather than throwing an unhandled rejection.
      }
    }
    refresh()
    // Doc expiries only change on import — a 5-minute poll is plenty
    // (notifications/requests poll 60s because they're realtime-ish).
    const id = setInterval(refresh, 300_000)
    return () => { cancelled = true; clearInterval(id) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, isAdmin])
  return n.key === key ? n : { expiring: 0, expired: 0 }
}

/** The unread count is owned by UnreadNotificationsProvider (one poll shared
 *  with the bell and the role-home Inbox card); this provider re-exposes it
 *  next to the other tab badges. */
export function PortalBadgeProvider({
  userId,
  detachmentIds = [],
  isAdmin = false,
  supervisors,
  children,
}: {
  /** The viewer — the unread badge counts only their own notifications. */
  userId: string
  detachmentIds?: string[]
  isAdmin?: boolean
  /** Admins only: who ?view= may preview, so the badges count that supervisor's sites. */
  supervisors?: PreviewableSupervisor[]
  children: React.ReactNode
}) {
  return (
    <UnreadNotificationsProvider userId={userId}>
      <PortalBadgeValues detachmentIds={detachmentIds} isAdmin={isAdmin} supervisors={supervisors}>{children}</PortalBadgeValues>
    </UnreadNotificationsProvider>
  )
}

function PortalBadgeValues({ detachmentIds, isAdmin, supervisors, children }: {
  detachmentIds: string[]
  isAdmin: boolean
  supervisors?: PreviewableSupervisor[]
  children: React.ReactNode
}) {
  const unreadNotifications = useUnreadNotifications().unread ?? 0
  // "See it as they do" (?view=<supervisor id>): count as that supervisor's own portal does, over all their sites
  // (det / dets / client narrow the page, never the badge). Only an admin's URL can name another scope. The unread
  // count stays the viewer's own.
  const view = useSearchParams().get('view')
  const previewed = isAdmin ? supervisors?.find((s) => s.id === view) : undefined
  const countIds = previewed ? previewed.detachmentIds : detachmentIds
  const countAll = isAdmin && !previewed
  const pendingRequests = usePendingRequestsCount(countIds, countAll)
  const { expiring: expiringDocs, expired: expiredDocs } = useDoc201Counts(countIds, countAll)

  // PWA app-icon badge — single source of truth (both bars read this provider,
  // so the effect lives here exactly once). Feature-detected; no-op elsewhere.
  useEffect(() => {
    const n = navigator as Navigator & {
      setAppBadge?: (n?: number) => Promise<void>
      clearAppBadge?: () => Promise<void>
    }
    if (typeof n.setAppBadge !== 'function') return
    if (unreadNotifications > 0) n.setAppBadge(unreadNotifications).catch(() => {})
    else n.clearAppBadge?.().catch(() => {})
  }, [unreadNotifications])

  const value = useMemo<PortalBadges>(
    () => ({ unreadNotifications, pendingRequests, expiringDocs, expiredDocs }),
    [unreadNotifications, pendingRequests, expiringDocs, expiredDocs],
  )
  // Created from the first render's value (nothing loaded yet: what the server rendered), updated in a layout effect, so
  // readers re-render in the same commit as before (before the paint), without the context value changing.
  const store = useRef<ValueStore<PortalBadges>>(null)
  if (store.current === null) store.current = createValueStore(value, shallowEqual)
  useLayoutEffect(() => { store.current!.set(value) }, [value])

  return (
    <PortalBadgeContext.Provider value={store.current}>
      {children}
    </PortalBadgeContext.Provider>
  )
}
