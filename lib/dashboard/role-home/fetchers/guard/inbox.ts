import { renderPersonalNotif, personalNotifHref } from '@/lib/notifications/render-personal'
import { digestStoresFromPayload, dqDigestPreview } from '@/lib/store-shifts/dq-digest-copy'

export type GuardInbox = { unread: number; latest: { id: string; title: string; body: string; href: string | null }[] }

/** Unread personal notifications for the viewer (notifications.recipient_id).
 *  The notifications table stores kind+payload, not title+body columns; title/body
 *  are derived via renderPersonalNotif (mirrors NotificationCard.tsx). */
export async function getGuardInbox(supabase: unknown, viewerUserId: string): Promise<GuardInbox> {
  if (!viewerUserId) return { unread: 0, latest: [] }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const [countRes, listRes] = await Promise.all([
    sb.from('notifications').select('id', { count: 'exact', head: true })
      .eq('recipient_id', viewerUserId).is('read_at', null),
    sb.from('notifications').select('id, kind, payload, created_at')
      .eq('recipient_id', viewerUserId).is('read_at', null)
      .order('created_at', { ascending: false }).limit(3),
  ])
  return {
    unread: countRes.count ?? 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    latest: ((listRes.data ?? []) as any[]).map((r) => {
      const rendered = renderPersonalNotif(r.kind, r.payload, {})
      const { title } = rendered
      // The card list clips its subtext to one line and collapses newlines, so a multi-line list body (the Ask-SAs
      // digest's "• store (shift)" lines) would run together: preview a digest as its comma-separated stores instead.
      const digest = r.kind === 'store_shifts.dq_confirm_post' ? digestStoresFromPayload(r.payload) : null
      const body = digest && digest.length > 1 ? dqDigestPreview(digest) : rendered.body
      // Guard-role deep link (isAdmin/isSupervisor false): non-null for the
      // guard-actionable kinds (doc nudge/decision, training, arrival,
      // accessibility); null falls back to a non-link row in CardItemList.
      return { id: r.id, title, body, href: personalNotifHref(r.kind, r.payload, null, null, false, false) }
    }),
  }
}
