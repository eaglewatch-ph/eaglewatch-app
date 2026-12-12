// app/dashboard/supervisors-portal/notifications/page.tsx
//
// Supervisor inbox. Reads supervisor_notifications via RLS (recipient_user_id
// = auth.uid()). PR 3 Task 22.

import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { InboxList, type InboxNotification } from './InboxList'
import { SupervisorNotificationsNewItemsBanner } from './SupervisorNotificationsNewItemsBanner'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'Notifications' }


export const dynamic = 'force-dynamic'

export default async function NotificationsPage() {
  const access = await requireSupervisorOrAdminPage()
  const supabase = await createClient()

  // Bare detachments(name) embed safe — supervisor_notifications has exactly
  // one FK to detachments (per CLAUDE.md hard rule).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const listQ = (supabase as any)
    .from('supervisor_notifications')
    .select('id, kind, priority, title, body, payload, read_at, dismissed_at, detachment_id, created_at, detachments(name)')
    .eq('recipient_user_id', access.userId)
    // Dismissed rows are gone for good (the bell and the badge exclude them too); without this the overlay's settle
    // would bring a dismissed row back after the refresh.
    .is('dismissed_at', null)
    // id breaks created_at ties, so rows that share a timestamp keep one order across refreshes.
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(100)

  // The list is capped at 100 rows, so the header counts come from two head-only count queries (no rows transferred)
  // instead of the length of the loaded page — an inbox with 130 rows must not say "100 total".
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unreadQ = (supabase as any)
    .from('supervisor_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('recipient_user_id', access.userId)
    .is('read_at', null)
    .is('dismissed_at', null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const totalQ = (supabase as any)
    .from('supervisor_notifications')
    .select('id', { count: 'exact', head: true })
    .eq('recipient_user_id', access.userId)
    .is('dismissed_at', null)
  const [{ data, error }, unreadRes, totalRes] = await Promise.all([listQ, unreadQ, totalQ])

  if (error) {
    return (
      <div className="max-w-3xl mx-auto p-4">
        <p className="text-sm text-rose-700">Failed to load notifications: {error.message}</p>
      </div>
    )
  }

  // Topic lives in the registry, not on the row — batch-read it to feed the
  // supervisor href resolver (so non-DAR kinds deep-link via the topic fallback).
  const { data: regRows } = await (supabase as any)
    .from('notification_registry')
    .select('key, topic')
    .eq('source', 'supervisor')
  const topicByKey: Record<string, string> = {}
  for (const r of regRows ?? []) topicByKey[r.key] = r.topic ?? ''

  const items: InboxNotification[] = ((data ?? []) as Array<{
    id: string
    kind: string
    priority: string
    title: string
    body: string
    payload: Record<string, unknown>
    read_at: string | null
    dismissed_at: string | null
    detachment_id: string | null
    created_at: string
    detachments: { name: string } | null
  }>).map((row) => ({
    id: row.id,
    kind: row.kind,
    priority: row.priority,
    title: row.title,
    body: row.body,
    payload: row.payload ?? {},
    read_at: row.read_at,
    dismissed_at: row.dismissed_at,
    detachment_id: row.detachment_id,
    detachment_name: row.detachments?.name ?? null,
    topic: topicByKey[row.kind] ?? null,
    created_at: row.created_at,
  }))

  // supabase-js returns errors rather than throwing: a failed count query falls back to the loaded rows.
  const loadedUnread = items.filter((n) => !n.read_at && !n.dismissed_at).length
  const unread = unreadRes.error || unreadRes.count == null ? loadedUnread : unreadRes.count
  const total = totalRes.error || totalRes.count == null ? items.length : totalRes.count

  return (
    <div className="max-w-3xl mx-auto p-4 space-y-4">
      <SupervisorNotificationsNewItemsBanner userId={access.userId} />
      <div>
        <h1 className="text-lg font-semibold">Notifications</h1>
        <p className="text-xs text-zinc-500 mt-0.5">
          {unread} unread · {total} total
        </p>
      </div>
      <InboxList items={items} nowMs={getRequestNow()} />
    </div>
  )
}
