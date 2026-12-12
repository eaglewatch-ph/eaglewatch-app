'use server'
// app/dashboard/supervisors-portal/notifications/actions.ts

import { revalidatePath } from 'next/cache'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'

type Result = { ok?: true; error?: string }

/** markAllNotificationsRead takes this: the header bell calls it from whatever
 *  portal page is open, and revalidating makes the action's response re-render
 *  THAT page (root CLAUDE.md), so the bell passes { revalidate: false } — its
 *  list and the shared unread count already reflect the write, and the inbox
 *  page reads fresh on its next visit (force-dynamic). The single-row actions
 *  below never revalidate. */
type WriteOpts = { revalidate?: boolean }

// authz-ok: self-scoped — the explicit recipient_user_id = caller filter (RLS alone would let an admin write anyone's row via supervisor_notifications_admin_all) plus the column GRANT to (read_at, dismissed_at) leave no section-wide data for a classification to gate
export async function markNotificationRead(id: string): Promise<Result> {
  try {
    const access = await requireSupervisorOrAdmin()
    const supabase = await createClient()
    // RLS lets an ADMIN update every row (supervisor_notifications_admin_all),
    // so the recipient filter is what keeps an admin who opens the portal
    // bell from marking a supervisor's notification read. UPDATE is limited
    // to (read_at, dismissed_at) by the column-level GRANT.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('supervisor_notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', id)
      .eq('recipient_user_id', access.userId)
      .is('read_at', null)
    if (error) return { error: error.message }
    // no revalidatePath — InboxList router.refresh()es (one render per click); the header bell updates
    // its own list and the shared unread count client-side.
    return { ok: true }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Failed to mark read' }
  }
}

// authz-ok: self-scoped — the explicit recipient_user_id = caller filter (RLS alone would let an admin write anyone's row via supervisor_notifications_admin_all) plus the column GRANT to (read_at, dismissed_at) leave no section-wide data for a classification to gate
export async function markNotificationDismissed(id: string): Promise<Result> {
  try {
    const access = await requireSupervisorOrAdmin()
    const supabase = await createClient()
    // Same recipient filter as markNotificationRead — RLS alone would let an
    // admin dismiss another user's row.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('supervisor_notifications')
      .update({ dismissed_at: new Date().toISOString() })
      .eq('id', id)
      .eq('recipient_user_id', access.userId)
    if (error) return { error: error.message }
    // no revalidatePath — InboxList router.refresh()es (one render per click).
    return { ok: true }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Failed to dismiss' }
  }
}

// authz-ok: self-scoped — RLS restricts the rows to recipient_user_id = auth.uid() and the column GRANT to (read_at, dismissed_at), so there is no section-wide data for a classification to gate
export async function markAllNotificationsRead(opts: WriteOpts = {}): Promise<Result> {
  try {
    const access = await requireSupervisorOrAdmin()
    const supabase = await createClient()
    // RLS lets an admin update every row, so the recipient filter is what
    // limits this to the caller's own notifications.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('supervisor_notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('recipient_user_id', access.userId)
      .is('read_at', null)
      .is('dismissed_at', null)
    if (error) return { error: error.message }
    if (opts.revalidate !== false) revalidatePath('/dashboard/supervisors-portal/notifications')
    return { ok: true }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Failed to mark all read' }
  }
}
