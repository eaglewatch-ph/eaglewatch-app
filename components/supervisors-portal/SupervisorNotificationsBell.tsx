'use client'
// components/supervisors-portal/SupervisorNotificationsBell.tsx
//
// Bell + unread badge in the supervisor portal header. Clicking opens a quick
// preview of the latest notifications (the admin bell's pattern, kept small):
// tap one to open what it is about, mark everything read, or jump to the full
// inbox. It used to be a plain link to the inbox page, which a supervisor
// reported as "not working" — a click that swaps the whole page reads as
// nothing happening when the inbox looks like the page before it.
//
// The unread number comes from the shared UnreadNotificationsProvider (one poll
// for the bell, the tab badges and the home Inbox card); the preview list is
// read here via the browser client, filtered to the viewer's own rows. RLS
// alone is not enough: supervisor_notifications_admin_all shows an admin EVERY
// supervisor's notifications, and a tap in the preview would mark the real
// recipient's row read.

import { useCallback, useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Bell } from 'lucide-react'
import { toast } from 'sonner'
import { createClient } from '@/lib/supabase/client'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { SummarySections } from '@/components/notifications/SummarySections'
import { DAILY_SUMMARY_KIND, summarySections } from '@/lib/supervisor-summary/sections'
import { supervisorNotificationHref } from '@/lib/notifications/supervisor-notification-href'
import {
  emitSupervisorBellChange,
  subscribeSupervisorBellChange,
} from '@/lib/notifications/supervisor-bell-events'
import {
  markAllNotificationsRead,
  markNotificationRead,
} from '@/app/dashboard/supervisors-portal/notifications/actions'
import { PORTAL_BASE, portalScopeQuery } from '@/components/nav/portal-nav-config'
import { useUnreadNotifications } from '@/components/notifications/UnreadNotificationsProvider'
import { TAP, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import { isNewTabClick } from '@/lib/ui/is-new-tab-click'

const PREVIEW_LIMIT = 8
const INBOX = `${PORTAL_BASE}/notifications`

type PreviewItem = {
  id: string
  kind: string
  priority: string
  title: string
  body: string | null
  payload: Record<string, unknown> | null
  read_at: string | null
  detachment_id: string | null
  detachment_name: string | null
  created_at: string
  href: string | null
}

const PRIORITY_BORDER: Record<string, string> = {
  critical: 'border-l-rose-500',
  high: 'border-l-amber-500',
  medium: 'border-l-zinc-300',
  low: 'border-l-zinc-200',
}

/** `now` is captured when the list loads (after a click), never at render. */
function timeAgo(iso: string, now: number): string {
  const min = Math.round((now - new Date(iso).getTime()) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const days = Math.round(hr / 24)
  if (days < 30) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })
}

export function SupervisorNotificationsBell({ userId }: { userId: string }) {
  const params = useSearchParams()
  // Shared with the tab-strip / bottom-bar badges and the home Inbox card, so
  // an optimistic change here shows everywhere and they never disagree. Each
  // write is an op on that count: fail() puts the number back at once (even
  // offline, when the re-read fails too), commit() holds it until a fresh
  // poll confirms — so the badge never flicks back up after a success.
  const { unread: unreadCount, begin, refresh: refreshUnread } = useUnreadNotifications()
  const unread = unreadCount ?? 0
  const [open, setOpen] = useState(false)
  // Read by the change subscription, which must not resubscribe every time the popover opens or closes.
  const openRef = useRef(false)
  useEffect(() => { openRef.current = open }, [open])
  const [items, setItems] = useState<PreviewItem[] | null>(null)
  const [loadedAt, setLoadedAt] = useState(0)
  const [loadError, setLoadError] = useState(false)
  const [isPending, startTransition] = useTransition()
  const panelRef = useRef<HTMLDivElement>(null)

  // True only while THIS bell is announcing its own write: the same-tab event reaches our own subscriber
  // synchronously, and re-reading what we just wrote would be a wasted round-trip (a failed write already
  // resyncs on its own). Other listeners in this tab and other tabs are not skipped.
  const announcing = useRef(false)

  // Tell the other listeners (the inbox page, a second bell, other tabs) that a notification changed.
  const announce = useCallback((opts?: { navigating?: boolean }) => {
    announcing.current = true
    try { emitSupervisorBellChange(opts) } finally { announcing.current = false }
  }, [])

  const seqRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadPreview = useCallback(async () => {
    // Only the NEWEST call may write, and only while mounted: an older read that resolves late must not
    // overwrite a newer list, and nothing may write after unmount.
    const seq = ++seqRef.current
    const live = () => mountedRef.current && seq === seqRef.current
    setLoadError(false)
    try {
      const supabase = createClient()
      // Bare detachments(name) embed is safe — supervisor_notifications has
      // exactly one FK to detachments (same read as the inbox page).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const [{ data, error }, { data: regRows }] = await Promise.all([
        (supabase as any)
          .from('supervisor_notifications')
          .select('id, kind, priority, title, body, payload, read_at, detachment_id, created_at, detachments(name)')
          .eq('recipient_user_id', userId)
          .is('dismissed_at', null)
          .order('created_at', { ascending: false })
          .limit(PREVIEW_LIMIT),
        // Topic lives in the registry, not on the row — the href resolver's
        // fallback for non-DAR kinds needs it (mirrors the inbox page).
        (supabase as any).from('notification_registry').select('key, topic').eq('source', 'supervisor'),
      ])
      if (!live()) return
      if (error) { setLoadError(true); return }
      const topicByKey = new Map<string, string>()
      for (const r of (regRows ?? []) as { key: string; topic: string | null }[]) topicByKey.set(r.key, r.topic ?? '')
      setLoadedAt(Date.now())
      setItems(((data ?? []) as (Omit<PreviewItem, 'detachment_name' | 'href'> & { detachments: { name: string } | null })[])
        .map((r) => ({
          ...r,
          detachment_name: r.detachments?.name ?? null,
          href: supervisorNotificationHref(r.kind, topicByKey.get(r.kind) ?? null, r.payload ?? {}, r.detachment_id),
        })))
    } catch {
      // A thrown read (offline, a deploy-invalidated client) is a load failure like a returned error.
      if (live()) setLoadError(true)
    }
  }, [userId])

  // ...and as soon as the inbox page (or another tab) reads or dismisses something. An OPEN preview reloads too,
  // or it would keep showing rows that were just read or dismissed; a closed one loads on its next open.
  // The count itself is the shared provider's: a same-tab change is already re-read by whoever made it (the inbox
  // calls refreshUnread after its own write, the bell settles an op), so only a message from ANOTHER tab needs
  // a re-read here. One mechanism per effect: no second poll in this tab.
  useEffect(() => {
    return subscribeSupervisorBellChange(({ remote }) => {
      if (announcing.current) return
      if (remote) refreshUnread()
      // loadPreview never rejects (it catches and shows the load error itself).
      if (openRef.current) void loadPreview()
    })
  }, [refreshUnread, loadPreview])

  // A write that failed (or never reached the server) must not leave the
  // optimistic "read" dots behind — the row would look read while it is
  // still unread, and markOneRead would then refuse a retry. Reload the list
  // and say what happened; the caller's op.fail() restores the count.
  const resyncAfterFailure = useCallback((message: string) => {
    toast.error(message)
    void loadPreview()
  }, [loadPreview])

  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) void loadPreview()
  }

  const markOneRead = (id: string, navigating = false) => {
    const wasUnread = items?.some((i) => i.id === id && !i.read_at)
    if (!wasUnread) return
    setItems((prev) => prev?.map((i) => (i.id === id ? { ...i, read_at: new Date().toISOString() } : i)) ?? prev)
    const op = begin({ delta: -1 })
    startTransition(async () => {
      let failure: string | null = null
      try {
        const res = await markNotificationRead(id)
        if (res.error) failure = `Couldn't mark it read: ${res.error}`
      } catch {
        failure = "Couldn't mark it read — check your connection and try again."
      }
      if (failure) { op.fail(); resyncAfterFailure(failure) } else op.commit()
      announce({ navigating })
    })
  }

  const markAllRead = () => {
    setItems((prev) => prev?.map((i) => (i.read_at ? i : { ...i, read_at: new Date().toISOString() })) ?? prev)
    const op = begin({ zero: true })
    startTransition(async () => {
      let failure: string | null = null
      try {
        const res = await markAllNotificationsRead({ revalidate: false })
        if (res.error) failure = `Couldn't mark all read: ${res.error}`
      } catch {
        failure = "Couldn't mark all read — check your connection and try again."
      }
      if (failure) { op.fail(); resyncAfterFailure(failure) } else op.commit()
      announce()
    })
  }

  const inboxHref = `${INBOX}${portalScopeQuery(params)}`
  const badge = unread > 99 ? '99+' : String(unread)

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-portal-bell=""
          className={`relative inline-flex items-center justify-center h-9 w-9 rounded-md hover:bg-white/10 ${TAP_ICON_ALWAYS}`}
          aria-label={`Notifications${unread > 0 ? ` (${unread} unread)` : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <Bell className="h-5 w-5" />
          {unread > 0 && (
            <span className="absolute -top-0.5 -right-0.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-semibold leading-[18px] text-center">
              {badge}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={panelRef}
        align="end"
        // Radix focuses the first control on open, which here is "Mark all
        // read" — one stray Enter/Space and a supervisor's whole inbox is
        // cleared. Focus the panel itself instead: Escape still closes it and
        // Tab still walks into the list.
        tabIndex={-1}
        onOpenAutoFocus={(e) => { e.preventDefault(); panelRef.current?.focus() }}
        // Same cap as the admin bell: 384px, never wider than the screen.
        className="w-96 max-w-[calc(100vw-1rem)] p-0 max-h-[70dvh] overflow-y-auto rounded-lg shadow-lg"
        role="dialog"
        aria-label="Notifications preview"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b bg-popover px-3 py-2">
          <span className="text-sm font-semibold">
            Notifications{unread > 0 && <span className="ml-1.5 rounded-full bg-rose-500 px-1.5 text-[11px] font-bold text-white tabular-nums">{badge}</span>}
          </span>
          <button
            type="button"
            onClick={markAllRead}
            disabled={isPending || unread === 0}
            className={`inline-flex items-center rounded px-2 py-1 text-xs font-semibold text-sky-700 hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40 ${TAP}`}
          >
            Mark all read
          </button>
        </div>

        {loadError ? (
          <p className="px-3 py-6 text-center text-sm text-rose-700">Couldn&apos;t load notifications. Open the inbox instead.</p>
        ) : items === null ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">Loading…</p>
        ) : items.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">All caught up</p>
        ) : (
          <ul role="list">
            {items.map((n) => {
              const isUnread = !n.read_at
              const sections = n.kind === DAILY_SUMMARY_KIND ? summarySections(n.payload) : []
              const row = (
                <div className="flex gap-2.5">
                  <span
                    aria-hidden
                    className={`mt-[6px] h-[7px] w-[7px] flex-none rounded-full ${isUnread ? 'bg-sky-500' : 'border border-border'}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className={`truncate text-sm ${isUnread ? 'font-semibold text-gray-900' : 'text-gray-600'}`}>{n.title}</p>
                    {n.body && sections.length === 0 && <p className="mt-0.5 line-clamp-2 text-xs text-gray-500">{n.body}</p>}
                    <p className="mt-1 text-[11px] text-gray-400">
                      {timeAgo(n.created_at, loadedAt)}
                      {n.detachment_name && <> · {n.detachment_name}</>}
                    </p>
                  </div>
                </div>
              )
              const cls = `block border-b border-l-[3px] px-3 py-2.5 last:border-b-0 hover:bg-accent/50 ${PRIORITY_BORDER[n.priority] ?? PRIORITY_BORDER.medium} ${TAP}`
              return (
                <li key={n.id}>
                  {n.href ? (
                    <Link href={n.href} className={cls} onClick={(e) => { markOneRead(n.id, !isNewTabClick(e)); setOpen(false) }}>
                      {row}
                    </Link>
                  ) : (
                    <button type="button" className={`${cls} w-full text-left`} onClick={() => markOneRead(n.id)}>
                      {row}
                    </button>
                  )}
                  {sections.length > 0 && (
                    <div className="border-b px-3 pb-2 pl-7">
                      <SummarySections sections={sections} onFollow={(navigating) => { markOneRead(n.id, navigating); if (navigating) setOpen(false) }} />
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        <div className="sticky bottom-0 border-t bg-popover px-3 py-2 text-center">
          <Link
            href={inboxHref}
            onClick={() => setOpen(false)}
            className={`inline-flex items-center text-sm font-medium text-blue-700 hover:underline ${TAP}`}
          >
            See all notifications →
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  )
}
