// app/dashboard/notifications/page.tsx
//
// Generic per-user inbox. Reads notifications for the authed user only
// (RLS enforces this server-side too — see migration
// 20260518100300_notifications_table.sql). The .eq('recipient_id', ...)
// is belt-and-suspenders so a missing/loose policy can't leak.
//
// Tabs are server-side: each tab is a URL search-param so React Server
// Components handle the filter without client state. Filter is applied
// in-memory after the SELECT (LIMIT 100 cap) since the kind set is
// tiny — pushing it into PostgREST .in() adds nothing.

import Link from 'next/link'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { hasRole, isAdminRole } from '@/lib/roles'
import { markAllRead } from './actions'
import NotificationCard, { type NotificationRow } from './NotificationCard'
import { DIGESTIBLE_KINDS, type NotificationKind } from '@/lib/guard-requests/types'
import { cn } from '@/lib/utils'
import { DETAIL_PAGE } from '@/lib/ui/page-width'
import { SwipeRowProvider } from '@/components/admin/queue-page/SwipeActionsRow'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'Notifications' }


const ACTION_KINDS: Set<NotificationKind> = new Set(['vote_needed', 'request_flagged', 'awol_unverified_flip'])

// One "card item" for the inbox renderer. Either a single notification
// (siblings = []) or a digest stack of N same-kind notifications from
// the same day (siblings.length >= 1, head is the most-recent row).
type CardItem = { head: NotificationRow; siblings: NotificationRow[] }

// Fold same-kind rows within a day-bucket into a single digest card when
// the kind is in DIGESTIBLE_KINDS AND there are ≥2 rows of that kind.
// Single-row kinds are emitted as solo cards (siblings = []). Order
// inside the bucket is preserved (newest-first, matching the SELECT).
function digestWithinDay(rows: NotificationRow[]): CardItem[] {
  const items: CardItem[] = []
  const stacks = new Map<NotificationKind, NotificationRow[]>()
  // First pass: pull out all rows that belong to a digestible kind so
  // we can decide stack vs solo after counting. Non-digestible rows
  // pass through immediately, preserving their position relative to
  // each other.
  const placeholders = new Map<NotificationKind, number>()
  for (const r of rows) {
    if (DIGESTIBLE_KINDS.has(r.kind)) {
      if (!stacks.has(r.kind)) {
        placeholders.set(r.kind, items.length)
        items.push({ head: r, siblings: [] }) // placeholder, finalized below
      }
      const arr = stacks.get(r.kind) ?? []
      arr.push(r)
      stacks.set(r.kind, arr)
    } else {
      items.push({ head: r, siblings: [] })
    }
  }
  // Second pass: fill in each placeholder. Solo digestible rows stay as
  // single cards (siblings = []); ≥2 of a kind get the rest stacked
  // into siblings (excluding head).
  for (const [kind, group] of stacks) {
    const idx = placeholders.get(kind)!
    items[idx] = { head: group[0], siblings: group.slice(1) }
  }
  return items
}

type Tab = 'all' | 'action' | 'info'

function dayBucket(iso: string): string {
  const created = new Date(iso)
  const now = new Date(getRequestNow())
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const diffDays = Math.floor((startOfDay(now).getTime() - startOfDay(created).getTime()) / 86_400_000)
  if (diffDays <= 0) return 'Today'
  if (diffDays === 1) return 'Yesterday'
  if (diffDays < 7) return 'This week'
  return created.toISOString().slice(0, 10)
}

// Stable display ordering for date buckets. Today → Yesterday → This week →
// ISO dates (which sort lexically newest-first since they're YYYY-MM-DD).
function groupByDay(rows: NotificationRow[]): Array<[string, NotificationRow[]]> {
  const buckets = new Map<string, NotificationRow[]>()
  for (const r of rows) {
    const key = dayBucket(r.created_at)
    const arr = buckets.get(key) ?? []
    arr.push(r)
    buckets.set(key, arr)
  }
  const labelOrder = ['Today', 'Yesterday', 'This week']
  const labels = labelOrder.filter((l) => buckets.has(l))
  const isoKeys = [...buckets.keys()]
    .filter((k) => !labelOrder.includes(k))
    .sort()
    .reverse()
  return [...labels, ...isoKeys].map((k) => [k, buckets.get(k)!] as [string, NotificationRow[]])
}

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: Tab }>
}) {
  const sp = await searchParams
  const tab: Tab = sp.tab ?? 'all'

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // The roles leg used to be its own `profiles` query for a row the shell had
  // already read; getCurrentUserRoles() serves it from getMyProfile()'s
  // per-request cache, so this is now one read, not two.
  const [notifsRes, roles] = await Promise.all([
    sb
      .from('notifications')
      .select(
        '*, ' +
        'guard_requests!related_request_id(id, request_type, subject_guard_id, start_date, end_date, employees!subject_guard_id(full_name)), ' +
        'related_guard:employees!related_guard_id(full_name)'
      )
      .eq('recipient_id', user.id)
      .order('created_at', { ascending: false })
      .limit(100),
    getCurrentUserRoles(),
  ])

  const allNotifs: NotificationRow[] = notifsRes.data ?? []
  const isAdmin = isAdminRole(roles)
  const isSupervisor = hasRole(roles, 'supervisor')

  const filtered =
    tab === 'action'
      ? allNotifs.filter((n) => ACTION_KINDS.has(n.kind))
      : tab === 'info'
        ? allNotifs.filter((n) => !ACTION_KINDS.has(n.kind))
        : allNotifs

  const unreadCount = allNotifs.filter((n) => !n.read_at).length
  const grouped = groupByDay(filtered)

  return (
    <div className={cn(DETAIL_PAGE, 'py-4')}>
      <header className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Inbox</h1>
          <p className="text-sm text-slate-500">
            {unreadCount} unread · {allNotifs.length} total
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            href="/dashboard/settings"
            className={`inline-flex items-center text-xs px-2.5 py-1.5 rounded-md border border-slate-300 text-slate-700 hover:bg-slate-50 ${TAP_ALWAYS}`}
          >
            Preferences
          </Link>
          {unreadCount > 0 && (
            <form action={async () => { 'use server'; await markAllRead() }}>
              <button
                type="submit"
                className="text-xs px-2.5 min-h-11 py-2.5 rounded-md border border-slate-300 text-slate-700 hover:bg-slate-50"
              >
                Mark all read
              </button>
            </form>
          )}
        </div>
      </header>

      <Tabs current={tab} />

      {grouped.length === 0 ? (
        <p className="text-sm text-slate-500 py-12 text-center">No notifications.</p>
      ) : (
        <SwipeRowProvider>
          {grouped.map(([day, rows], gi) => {
            const items = digestWithinDay(rows)
            return (
              <section key={day} className="mb-4">
                <h2 className="text-[10px] uppercase tracking-wide font-bold text-slate-500 mb-2">
                  {day}
                </h2>
                <div className="space-y-2">
                  {items.map(({ head, siblings }, ii) => (
                    <NotificationCard
                      key={head.id}
                      notif={head}
                      siblings={siblings}
                      isAdmin={isAdmin}
                      isSupervisor={isSupervisor}
                      isFirst={gi === 0 && ii === 0}
                    />
                  ))}
                </div>
              </section>
            )
          })}
        </SwipeRowProvider>
      )}
    </div>
  )
}

function Tabs({ current }: { current: Tab }) {
  const tabs: Array<{ key: Tab; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'action', label: 'Action required' },
    { key: 'info', label: 'Info' },
  ]
  return (
    <nav className="flex gap-1 mb-4 border-b border-slate-200">
      {tabs.map((t) => {
        const isActive = current === t.key
        const href = t.key === 'all' ? '/dashboard/notifications' : `/dashboard/notifications?tab=${t.key}`
        return (
          <Link
            key={t.key}
            href={href}
            className={`inline-flex items-center px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${TAP_ALWAYS} ${
              isActive
                ? 'border-blue-600 text-blue-700'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            {t.label}
          </Link>
        )
      })}
    </nav>
  )
}
