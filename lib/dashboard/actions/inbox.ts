// lib/dashboard/actions/inbox.ts
// Server actions for the dashboard Action Inbox card: list unread notifications
// and acknowledge them. Lives under `lib/dashboard/actions/` so future
// per-card server actions land in the same subtree.
'use server'
import { createClient } from '@/lib/supabase/server'
import { getAdminUserId } from '@/lib/dashboard/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { inboxItemHref } from '@/lib/dashboard/inbox-href'
import { optedOutKinds } from '@/lib/notifications/kind-opt-out'

export type InboxItem = {
  id: string
  type: string
  priority: 'critical' | 'high' | 'medium' | 'low'
  title: string
  body: string
  detachment_id: string | null
  resource_type: string | null
  resource_id: string | null
  href: string                                          // derived at server-action layer
  created_at: string
}

/** The admin's unread Action Inbox rows. STRICT: null = the list could not be read (returned error, status 0, rejected request); [] = read fine, nothing to do.
 *  The inbox is a secondary widget, so a failed read must not crash the dashboard, but it must not look like "nothing to do" either: the card shows an
 *  "Inbox unavailable" line for null. The role gate stays OUTSIDE the try so an authorization denial still throws (h13). Constant log text only (h14). */
export async function getInboxItems(): Promise<InboxItem[] | null> {
  await getAdminUserId() // role gate
  try {
    const supabase = await createClient()
    // Reads v_notification_center (admin source) so the list drops exactly what the bell count drops: optional kinds this admin switched off (M3).
    const { data, error, status } = await (supabase as any)
      .from('v_notification_center')
      .select('id, key, priority, title, body, detachment_id, resource_type, resource_id, created_at')
      .eq('source', 'admin')
      .eq('status', 'unread')
      .order('created_at', { ascending: false })
      .limit(100)
    if (error || status === 0) {
      console.error('[dashboard/inbox] getInboxItems: list read failed')
      return null
    }
    return (data ?? []).map(({ key, ...r }: any) => ({
      ...r,
      type: key,
      href: inboxItemHref({ resource_type: r.resource_type, resource_id: r.resource_id }),
    })) as InboxItem[]
  } catch {
    console.error('[dashboard/inbox] getInboxItems: list read failed')
    return null
  }
}

/** Optional kinds the signed-in admin switched off (minus the ones the notification registry marks mandatory), so the Action Inbox card can drop live (realtime) rows of these kinds and never show what the
 *  filtered list hides. STRICT: null = the preferences could not be read (returned error, status 0, rejected request); [] = read fine, nothing switched
 *  off (including "no preferences row yet"). The card treats null as "verify against the filtered list" (inbox-live.ts). The role gate stays OUTSIDE the
 *  try so an authorization denial still throws (h13). Constant log text only (h14). */
export async function getInboxHiddenKinds(): Promise<string[] | null> {
  const userId = await getAdminUserId() // role gate
  try {
    const supabase = await createClient()
    const { data, error, status } = await (supabase as any)
      .from('user_notification_preferences').select('prefs').eq('user_id', userId).maybeSingle()
    if (error || status === 0) {
      console.error('[dashboard/inbox] getInboxHiddenKinds: preferences read failed')
      return null
    }
    const switchedOff = optedOutKinds(data?.prefs)
    if (switchedOff.length === 0) return []
    // A kind the registry marks mandatory is never hidden by a personal switch (the view applies the same rule: r.mandatory). An unseeded kind has
    // no row here, so it stays switchable, exactly like the view's COALESCE(r.mandatory, false). A failed registry read is UNKNOWN, not 'none'.
    const reg = await (supabase as any).from('notification_registry').select('key')
      .eq('source', 'admin').eq('mandatory', true).in('key', switchedOff) as
      { data: { key: string }[] | null; error?: unknown; status?: number }
    if (reg.error || reg.status === 0 || !Array.isArray(reg.data)) {
      console.error('[dashboard/inbox] getInboxHiddenKinds: registry read failed')
      return null
    }
    const mandatory = new Set(reg.data.map((r) => r.key))
    return switchedOff.filter((k) => !mandatory.has(k))
  } catch {
    console.error('[dashboard/inbox] getInboxHiddenKinds: preferences read failed')
    return null
  }
}

export async function acknowledgeNotification(
  id: string,
): Promise<{ ok: true } | { error: string }> {
  const userId = await getAdminUserId()
  // Self-scoped ack write, one click per notification.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId: userId, resourceType: 'admin_notifications',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('admin_notifications')
    .update({
      status: 'acknowledged',
      acknowledged_at: new Date().toISOString(),
      acknowledged_by: userId,
    })
    .eq('id', id)
  if (error) return { error: error.message }
  return { ok: true }
}

// Bulk-ack a specific list of notifications by id. Used by:
//   - "Clear all visible" button (post-priority-filter)
//   - "Ack N in group" buttons
//   - Single-item ack (the existing acknowledgeNotification stays for back-compat)
// Idempotent on rows already in 'acknowledged' (UPDATE matches by id; no-op).
export async function acknowledgeNotifications(
  ids: string[],
): Promise<{ ok: true; cleared: number } | { error: string }> {
  if (ids.length === 0) return { ok: true, cleared: 0 }
  const userId = await getAdminUserId()
  // ONE unit per bulk operation, not one per id — the same accounting as
  // training_bulk_nudge: a legitimate "clear all visible" click must not be
  // able to exhaust the bucket by itself.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId: userId, resourceType: 'admin_notifications',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('admin_notifications')
    .update({
      status: 'acknowledged',
      acknowledged_at: new Date().toISOString(),
      acknowledged_by: userId,
    })
    .in('id', ids)
  if (error) return { error: error.message }
  // Supabase v2 .update().in() returns count via the data array length when
  // .select() is chained; without .select() we rely on the no-error path
  // and trust the caller's id list length.
  return { ok: true, cleared: (data as unknown[] | null)?.length ?? ids.length }
}

// Undo counterpart for bulk-ack. Flips status back to 'unread' for the
// specified ids. Idempotent: rows already in 'unread' are no-ops.
export async function restoreNotifications(
  ids: string[],
): Promise<{ ok: true; restored: number } | { error: string }> {
  if (ids.length === 0) return { ok: true, restored: 0 }
  const userId = await getAdminUserId()                                    // RLS gate
  // Undo counterpart of the bulk ack — ONE unit per operation, same accounting.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId: userId, resourceType: 'admin_notifications',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('admin_notifications')
    .update({
      status: 'unread',
      acknowledged_at: null,
      acknowledged_by: null,
    })
    .in('id', ids)
  if (error) return { error: error.message }
  return { ok: true, restored: (data as unknown[] | null)?.length ?? ids.length }
}
