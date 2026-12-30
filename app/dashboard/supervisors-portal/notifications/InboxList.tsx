'use client'
// app/dashboard/supervisors-portal/notifications/InboxList.tsx

import { startTransition, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Check, X } from 'lucide-react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { markNotificationRead, markNotificationDismissed } from './actions'
import { SummarySections } from '@/components/notifications/SummarySections'
import { DAILY_SUMMARY_KIND, summarySections } from '@/lib/supervisor-summary/sections'
import { ExpandableBody } from '@/components/notifications/ExpandableBody'
import { DigestBody } from '@/components/notifications/DigestBody'
import { useUnreadNotifications } from '@/components/notifications/UnreadNotificationsProvider'
import { isDigestKind, digestNoun, parseDigestBody, LICENCE_COUNT_HREF } from '@/lib/notifications/parse-digest'
import { supervisorNotificationHref } from '@/lib/notifications/supervisor-notification-href'
import {
  emitSupervisorBellChange,
  subscribeSupervisorBellChange,
} from '@/lib/notifications/supervisor-bell-events'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { usePageVisible } from '@/lib/ui/use-page-visible'
import { isNewTabClick } from '@/lib/ui/is-new-tab-click'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { createSilentRefreshRetry, type SilentRefreshRetry } from '@/lib/ui/silent-refresh-retry'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type InboxNotification = {
  id: string
  kind: string
  priority: string
  title: string
  body: string
  payload: Record<string, unknown>
  read_at: string | null
  dismissed_at: string | null
  detachment_id: string | null
  detachment_name: string | null
  topic: string | null
  created_at: string
}

const PRIORITY_TONE: Record<string, string> = {
  critical: 'border-l-4 border-rose-500',
  high:     'border-l-4 border-amber-500',
  medium:   'border-l-4 border-zinc-300',
  low:      'border-l-4 border-zinc-200',
}

// `now` is Date.now() from the server render — never read the device clock
// here, or a skewed supervisor phone can disagree with the server HTML.
function timeAgo(iso: string, now: number): string {
  const diff = now - new Date(iso).getTime()
  const min = Math.round(diff / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const days = Math.round(hr / 24)
  if (days < 30) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })
}


type Overlay = 'read' | 'dismissed'

const ERR_RETURNED = "Couldn't update the notification — try again."
const ERR_REJECTED = 'Update failed — check your connection and try again. It may already be saved.'

export function InboxList({ items, nowMs }: { items: InboxNotification[]; nowMs: number }) {
  const safeRefresh = useSafeRefresh()
  // The portal's shared unread count (bell, tab / bottom-bar badges, home Inbox card) re-reads after every
  // write, whatever the outcome — a rejected call may still have landed. A re-read, not an optimistic -1: a
  // row can take a read AND a dismiss at once, and two -1s for one notification would undercount.
  const { refresh: refreshUnread } = useUnreadNotifications()
  // Optimistic OVERLAY over the server props (never a seed-once copy): a click adds an entry, every settle
  // removes it and refreshes once, so the list always converges on what the server sent last.
  const [pending, setPending] = useState<Map<string, Overlay>>(() => new Map())
  const [message, setMessage] = useState<string | null>(null)

  // The header bell (or another tab) read or dismissed something: repaint from the server. Two skips:
  // - announcing: true only around THIS inbox's own synchronous emit, so its own click still costs exactly one
  //   refresh (settle's) rather than two. Another inbox in another tab is not skipped.
  // - navigating: how many <Link> clicks are leaving this page with a push already in flight (a count, not a flag,
  //   so one click settling does not reopen the gate while another is still pending). A refresh here would only
  //   re-render the destination a second time. The catch-up on becoming visible waits for it too.
  // A third, after those two: a bell event that arrives while the tab is hidden is not worth a server render nobody
  // can see. It is remembered (missedWhileHidden) and the tab catches up exactly once when it is looked at again.
  // The skip rules run first, so a skipped event never becomes a miss.
  const announcing = useRef(false)
  const navigating = useRef(0)
  const missedWhileHidden = useRef(false)
  // The bell / visibility repaints are silent: one that comes back unreachable is re-tried (5 s / 15 s / 30 s, then every 60 s while visible and online, `online`, tab visible), not dropped.
  const retryRef = useRef<SilentRefreshRetry | null>(null)
  useEffect(() => {
    const r = createSilentRefreshRetry({ refresh: () => safeRefresh({ silent: true }) })
    retryRef.current = r
    return () => { r.dispose(); retryRef.current = null }
  }, [safeRefresh])
  const silentRepaint = () => { retryRef.current?.markStale(); retryRef.current?.flush() }
  useEffect(() => subscribeSupervisorBellChange(({ remote, navigating: leaving }) => {
    if (announcing.current || navigating.current > 0) return
    // A same-tab link click that is leaving the page: the push renders the destination itself. Another tab's
    // flag means nothing here, so a remote event always repaints. Before the hidden check: a same-tab navigating
    // event never becomes a miss.
    if (!remote && leaving) return
    if (document.visibilityState === 'hidden') { missedWhileHidden.current = true; return }
    silentRepaint() // background repaint: no toast, never a hard reload while the server is unreachable (h34)
  }), [])
  usePageVisible(() => {
    if (navigating.current > 0) return   // a push is in flight: keep the miss for the next visible event
    if (!missedWhileHidden.current) return
    missedWhileHidden.current = false
    silentRepaint()
  })
  const announce = () => {
    announcing.current = true
    try { emitSupervisorBellChange() } finally { announcing.current = false }
  }

  const optimisticReadAt = new Date(nowMs).toISOString()
  const visible: InboxNotification[] = []
  for (const n of items) {
    const o = pending.get(n.id)
    if (o === 'dismissed') continue
    visible.push(o === 'read' && !n.read_at ? { ...n, read_at: optimisticReadAt } : n)
  }

  const setOverlay = (id: string, kind: Overlay) =>
    setPending((prev) => new Map(prev).set(id, kind))
  // Only the entry this click added: a later click on the same row (read, then dismiss) keeps its own.
  const clearOverlay = (id: string, kind: Overlay) =>
    setPending((prev) => {
      if (prev.get(id) !== kind) return prev
      const next = new Map(prev)
      next.delete(id)
      return next
    })
  // An overlay whose write the server CONFIRMED retires when fresh rows arrive from ANY refresh, not only this click's onRefreshed: another action's
  // noteServerReached() can cancel this click's retry, and the row would otherwise keep showing 'read' over a later server payload that says unread.
  // An overlay still in flight (write not answered yet) is left alone.
  const confirmed = useRef<Array<[string, Overlay]>>([])
  useEffect(() => {
    const done = confirmed.current
    if (done.length === 0) return
    confirmed.current = []
    setPending((prev) => {
      let next: Map<string, Overlay> | null = null
      for (const [id, kind] of done) {
        if (prev.get(id) !== kind) continue
        next ??= new Map(prev)
        next.delete(id)
      }
      return next ?? prev
    })
  }, [items])
  // Drop the overlay and refresh in ONE transition so the row never flashes back to the stale props before the server payload lands: the overlay
  // goes with the refresh (onRefreshed runs inside the same transition). While the server is unreachable nothing is refreshed and the overlay stays,
  // so the row keeps showing what the server just saved. A RETURNED error saved nothing: its overlay goes at once (the row follows the server props).
  const settle = (id: string, kind: Overlay, returnedError = false) => {
    if (returnedError) clearOverlay(id, kind)
    void safeRefresh({ startTransition, onRefreshed: () => clearOverlay(id, kind) })
  }
  // A REJECTED write may still have landed: the overlay goes (the row follows the server props, the message says it may be saved) and the
  // repaint is probed (h34) — a refresh whose own request fails would hard-reload the page and lose that message.
  const settleRejected = (id: string, kind: Overlay, signedOut = false) => {
    clearOverlay(id, kind)
    if (!signedOut) void safeRefresh() // signed out: a re-read is a session-less GET to /login (#2066)
  }

  // navigatingClick: the click is a <Link> that is leaving this page. The navigation renders the destination
  // itself, so a refresh here would only re-render the destination a second time; the inbox re-renders from
  // the server when the supervisor comes back. A rejection is still caught (no message: they have left).
  // Every settle tells the header bell FIRST (before the navigating return): it stays mounted across portal
  // navigation, and a rejected write may still have landed.
  const onMarkRead = (id: string, navigatingClick = false) => {
    setMessage(null)
    setOverlay(id, 'read')
    if (navigatingClick) navigating.current += 1
    void (async () => {
      try {
        const res = await markNotificationRead(id)
        // The action returned: the server answered, so a connection-lost toast / armed retry is stale (h34). The settle below always repaints
        // (an owed refresh included); a click that is leaving the page skips it, so it carries the owed one itself.
        const owed = noteServerReached()
        announce()
        refreshUnread()
        if (navigatingClick) {
          if (owed) void safeRefresh({ silent: true })
          return
        }
        if (res.error) setMessage(ERR_RETURNED)
        else confirmed.current.push([id, 'read'])
        settle(id, 'read', !!res.error)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'sup-inbox:read')
        announce()
        refreshUnread()
        if (navigatingClick) return
        setMessage(actionFailureText(e, ERR_REJECTED))
        settleRejected(id, 'read', isSignedOutRejection(e))
      } finally {
        // Settled: if the navigation was cancelled the inbox is still here and must follow the bell again.
        if (navigatingClick) navigating.current -= 1
      }
    })()
  }

  const onDismiss = (id: string) => {
    setMessage(null)
    setOverlay(id, 'dismissed')
    void (async () => {
      try {
        const res = await markNotificationDismissed(id)
        noteServerReached() // as in onMarkRead: the settle below repaints
        announce()
        refreshUnread()
        if (res.error) setMessage(ERR_RETURNED)
        else confirmed.current.push([id, 'dismissed'])
        settle(id, 'dismissed', !!res.error)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'sup-inbox:dismiss')
        announce()
        refreshUnread()
        setMessage(actionFailureText(e, ERR_REJECTED))
        settleRejected(id, 'dismissed', isSignedOutRejection(e))
      }
    })()
  }

  const alert = message && (
    <p role="alert" className="mb-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
      {message}
    </p>
  )

  if (visible.length === 0) {
    return (
      <>
        {alert}
        <div className="rounded-md border bg-zinc-50 p-8 text-center text-sm text-zinc-500">
          No notifications.
        </div>
      </>
    )
  }

  return (
    <>
    {alert}
    <ul className="space-y-2">
      {visible.map((n) => {
        const unread = !n.read_at
        const tone = PRIORITY_TONE[n.priority] ?? PRIORITY_TONE.medium
        const link = supervisorNotificationHref(n.kind, n.topic, n.payload, n.detachment_id)
        const sections = n.kind === DAILY_SUMMARY_KIND ? summarySections(n.payload) : []
        const body = (
          <>
            <div className="flex items-start justify-between gap-2">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  {unread && <span className="h-1.5 w-1.5 rounded-full bg-blue-500 flex-shrink-0" />}
                  <span className="text-sm font-medium truncate">{n.title}</span>
                </div>
                {n.body && sections.length === 0 && (
                  isDigestKind(n.kind)
                    ? <DigestBody body={n.body} noun={digestNoun(n.kind)} skipLicences />
                    : <ExpandableBody text={n.body} className="text-xs text-zinc-600 mt-1" />
                )}
                <div className="text-[10px] text-zinc-400 mt-1.5 flex gap-2">
                  <span>{timeAgo(n.created_at, nowMs)}</span>
                  {n.detachment_name && <span>· {n.detachment_name}</span>}
                  <span className="font-mono">· {n.kind}</span>
                </div>
              </div>
              <div className="flex flex-col items-end gap-1">
                {unread && (
                  <button
                    type="button"
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); onMarkRead(n.id) }}
                    className="p-2.5 min-h-11 min-w-11 inline-flex items-center justify-center text-zinc-400 hover:text-zinc-700"
                    title="Mark read"
                  >
                    <Check className="h-4 w-4" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => { e.preventDefault(); e.stopPropagation(); onDismiss(n.id) }}
                  className="p-2.5 min-h-11 min-w-11 inline-flex items-center justify-center text-zinc-400 hover:text-zinc-700"
                  title="Dismiss"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
          </>
        )
        // The backlog digest's "Licences: N expired" line is a link to the Licences list. DigestBody renders inside the row's own <Link>
        // (an <a> in an <a> is invalid), so the line is taken out of it (skipLicences) and rendered as a SIBLING after it.
        const licenceLine = n.body && isDigestKind(n.kind)
          ? parseDigestBody(n.body).find((i): i is Extract<ReturnType<typeof parseDigestBody>[number], { kind: 'licences' }> => i.kind === 'licences')
          : undefined
        return (
          <li
            key={n.id}
            className={`block rounded-md border bg-white p-3 ${tone} ${unread ? '' : 'opacity-60'}`}
          >
            {link ? (
              <Link href={link} onClick={(e) => { if (unread) onMarkRead(n.id, !isNewTabClick(e)) }} className={`block ${TAP_ALWAYS}`}>
                {body}
              </Link>
            ) : body}
            {sections.length > 0 && (
              <SummarySections sections={sections} onFollow={(navigating) => { if (unread) onMarkRead(n.id, navigating) }} />
            )}
            {licenceLine && (
              <Link
                href={LICENCE_COUNT_HREF}
                onClick={(e) => { if (unread) onMarkRead(n.id, !isNewTabClick(e)) }}
                className={`mt-1 inline-flex items-center text-[11.5px] font-semibold text-blue-600 hover:underline ${TAP_ALWAYS}`}
              >
                {licenceLine.text}
              </Link>
            )}
          </li>
        )
      })}
    </ul>
    </>
  )
}
