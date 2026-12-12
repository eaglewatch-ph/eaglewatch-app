'use client'
// components/notifications/UnreadNotificationsProvider.tsx
//
// ONE unread-notifications count for the whole supervisor portal. The header
// bell, the tab-strip / bottom-bar badges and the role-home Inbox card each
// used to count on their own (two 60s polls plus a server-rendered number that
// ignored dismissals), so they could disagree for up to a minute — 41 next to
// a bell that said 0. They all read this provider instead: one poll, one
// number.
//
// The number shown is the last CONFIRMED count (from a poll) with the
// optimistic writes still in play laid over it. A write starts an op with
// `begin`, then settles it:
//   - op.fail()   drops the op at once, so the count goes straight back to what
//                 the database last said — even when the recovery poll fails
//                 too (offline). Mutating the shared number in place used to
//                 leave every badge, the home card and the PWA app badge at 0
//                 after an offline "Mark all read".
//   - op.commit() keeps the op until a poll that STARTED after the commit
//                 lands. A poll that was already in flight may predate the
//                 write, and letting it win would flick the badge back up.

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { createValueStore, shallowEqual, useStoreValue, type ValueStore } from '@/lib/ui/value-store'

/** An optimistic change: a delta (-1 after a mark-read) or "everything read". */
export type UnreadChange = { delta: number } | { zero: true }

export type UnreadOp = {
  /** The write landed. The op stays until a poll started after now lands. */
  commit: () => void
  /** The write failed. The op is dropped and the count re-read. */
  fail: () => void
}

type UnreadNotifications = {
  /** null = not loaded yet, or rendered outside the provider. */
  unread: number | null
  /** Re-read the count now instead of on the next 60s poll. */
  refresh: () => void
  /** Start an optimistic change; settle it with commit() or fail(). */
  begin: (change: UnreadChange) => UnreadOp
}

const NOOP_OP: UnreadOp = { commit: () => {}, fail: () => {} }

// The count arrives from a poll after mount, so it is NOT the context value: a value that changes above the page's
// still-dehydrated Suspense boundaries makes React client-render them (duplicate ids, #1452). The context carries a
// store that never changes; readers subscribe to it (lib/ui/value-store.ts).
const UnreadNotificationsContext = createContext<ValueStore<UnreadNotifications>>(
  createValueStore<UnreadNotifications>({ unread: null, refresh: () => {}, begin: () => NOOP_OP }, shallowEqual),
)

export function useUnreadNotifications(): UnreadNotifications {
  return useStoreValue(useContext(UnreadNotificationsContext))
}

const POLL_MS = 60_000

type Op = {
  id: number
  change: UnreadChange
  /** null while the write is in flight; else the last poll seq started before the commit. */
  committedAt: number | null
}

/** Lay the ops (oldest first) over the confirmed count, clamped at 0. */
export function applyUnreadOps(confirmed: number | null, ops: readonly Pick<Op, 'change'>[]): number | null {
  if (confirmed === null) return null
  return ops.reduce((n, op) => ('zero' in op.change ? 0 : Math.max(0, n + op.change.delta)), confirmed)
}

export function UnreadNotificationsProvider({ userId, children }: {
  /** The viewer — the count covers only their own notifications. */
  userId: string
  children: React.ReactNode
}) {
  const [confirmed, setConfirmed] = useState<number | null>(null)
  const [ops, setOps] = useState<readonly Op[]>([])
  // A different viewer starts from nothing: the last user's count, and any op
  // of theirs still in flight, must not show on the new user's badges. Reset
  // during render (not in the effect) so not even one frame shows them. An old
  // op settling later finds no op with its id — its commit/fail only re-polls.
  const [viewer, setViewer] = useState(userId)
  if (viewer !== userId) {
    setViewer(userId)
    setConfirmed(null)
    setOps([])
  }
  // Polls are numbered as they START. A response only lands if no later-started
  // poll has landed already, so a slow response can't overwrite a newer answer.
  const startedSeq = useRef(0)
  const landedSeq = useRef(0)
  const nextOpId = useRef(0)
  const pollRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (!userId) return
    let cancelled = false
    const supabase = createClient()
    const poll = async () => {
      const seq = ++startedSeq.current
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { count } = await (supabase as any)
          .from('supervisor_notifications')
          .select('id', { count: 'exact', head: true })
          // RLS shows an admin EVERY supervisor's rows
          // (supervisor_notifications_admin_all); this counts the viewer's
          // own inbox, same filter as the inbox page.
          .eq('recipient_user_id', userId)
          .is('read_at', null)
          .is('dismissed_at', null)
        if (cancelled || seq <= landedSeq.current || typeof count !== 'number') return
        landedSeq.current = seq
        setConfirmed(count)
        // This poll started after these commits, so its count includes them.
        setOps((prev) => {
          const kept = prev.filter((op) => op.committedAt === null || op.committedAt >= seq)
          return kept.length === prev.length ? prev : kept
        })
      } catch {
        // Progressive enhancement — a failed poll keeps the last count.
      }
    }
    const tick = () => { void poll() }
    pollRef.current = tick
    tick()
    // Background tabs skip the 60s poll and catch up the moment they are
    // visible again (lib/ui/backoff-poll.ts's fresh-on-return pattern) — a
    // phone left on the portal overnight shows today's count on unlock.
    const id = setInterval(() => { if (!document.hidden) tick() }, POLL_MS)
    const onVisible = () => { if (!document.hidden) tick() }
    window.addEventListener('focus', tick)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      clearInterval(id)
      window.removeEventListener('focus', tick)
      document.removeEventListener('visibilitychange', onVisible)
      pollRef.current = () => {}
    }
  }, [userId])

  const refresh = useCallback(() => pollRef.current(), [])
  const begin = useCallback((change: UnreadChange): UnreadOp => {
    const id = ++nextOpId.current
    setOps((prev) => [...prev, { id, change, committedAt: null }])
    let settled = false
    return {
      commit: () => {
        if (settled) return
        settled = true
        const at = startedSeq.current
        setOps((prev) => prev.map((op) => (op.id === id ? { ...op, committedAt: at } : op)))
        pollRef.current()
      },
      fail: () => {
        if (settled) return
        settled = true
        setOps((prev) => prev.filter((op) => op.id !== id))
        pollRef.current()
      },
    }
  }, [])

  const unread = useMemo(() => applyUnreadOps(confirmed, ops), [confirmed, ops])
  const value = useMemo(() => ({ unread, refresh, begin }), [unread, refresh, begin])
  // Created from the first render's value (nothing loaded yet: what the server rendered), updated in a layout effect, so
  // readers re-render in the same commit as before (before the paint), without the context value changing.
  const store = useRef<ValueStore<UnreadNotifications>>(null)
  if (store.current === null) store.current = createValueStore(value, shallowEqual)
  useLayoutEffect(() => { store.current!.set(value) }, [value])
  return <UnreadNotificationsContext.Provider value={store.current}>{children}</UnreadNotificationsContext.Provider>
}
