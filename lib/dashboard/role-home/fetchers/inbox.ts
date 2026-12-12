import { createClient } from '@/lib/supabase/server'

export type InboxSummary = { unread: number; latest: { id: string; title: string; body: string; createdAt: string }[] }

/** Unread, not-dismissed supervisor notifications for the viewer — the same
 *  rows the portal bell and tab badge count (RLS-scoped to recipient_user_id = auth.uid()). */
export async function getInboxForViewer(viewerUserId: string): Promise<InboxSummary> {
  if (!viewerUserId) return { unread: 0, latest: [] }
  const supabase = await createClient()
  const [countRes, listRes] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('supervisor_notifications').select('id', { count: 'exact', head: true })
      .eq('recipient_user_id', viewerUserId).is('read_at', null).is('dismissed_at', null),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('supervisor_notifications').select('id, title, body, created_at')
      .eq('recipient_user_id', viewerUserId).is('read_at', null).is('dismissed_at', null)
      .order('created_at', { ascending: false }).limit(3),
  ])
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return {
    unread: countRes.count ?? 0,
    latest: (listRes.data ?? []).map((r: any) => ({ id: r.id, title: r.title ?? 'Notification', body: r.body ?? '', createdAt: r.created_at })),
  }
}
