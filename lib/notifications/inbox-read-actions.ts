'use server'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { invalidateBellCache } from './bell-cache'

async function uid() {
  const sb = await createClient()
  const { data: { user } } = await (sb as any).auth.getUser()
  return { sb, userId: user?.id as string | undefined }
}

export async function markRead(ids: string[]): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin(); const { sb, userId } = await uid(); if (!userId) return { error: 'No session' }
    const rows = ids.map(id => ({ notification_id: id, user_id: userId, read_at: new Date().toISOString() }))
    const { error } = await (sb as any).from('admin_notification_reads').upsert(rows, { onConflict: 'notification_id,user_id' })
    if (error) return { error: error.message }
    invalidateBellCache(userId)
    // No revalidatePath: every caller router.refresh()es on success (one render per click). (Sole caller is markAllRead.)
    return { ok: true }
  } catch (e: any) { if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e; return { error: e?.message ?? 'failed' } }
}

export async function markUnread(ids: string[]): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin(); const { sb, userId } = await uid(); if (!userId) return { error: 'No session' }
    const { error } = await (sb as any).from('admin_notification_reads')
      .delete().eq('user_id', userId).in('notification_id', ids)
    if (error) return { error: error.message }
    invalidateBellCache(userId)
    revalidatePath('/dashboard/admin/notifications'); return { ok: true }
  } catch (e: any) { if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e; return { error: e?.message ?? 'failed' } }
}

/** Mark every currently-unread admin notification read for me (clears badge). */
export async function markAllRead(): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin(); const { sb, userId } = await uid(); if (!userId) return { error: 'No session' }
    const { data: rows } = await (sb as any).from('v_admin_inbox')
      .select('id').eq('read_by_me', false).eq('status', 'unread').eq('archived', false)
    const ids = (rows ?? []).map((r: any) => r.id)
    if (!ids.length) return { ok: true }
    return await markRead(ids)
  } catch (e: any) { if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e; return { error: e?.message ?? 'failed' } }
}

export async function unacknowledgeNotification(id: string): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin(); const { sb } = await uid()
    const { error } = await (sb as any).from('admin_notifications')
      .update({ status: 'unread', acknowledged_at: null, acknowledged_by: null })
      .eq('id', id).eq('status', 'acknowledged')
    if (error) return { error: error.message }
    const { logAuditEvent, AUDIT_ACTIONS } = await import('@/lib/audit-log')
    void logAuditEvent({ action: AUDIT_ACTIONS.admin_notification.unacknowledge,
      resourceType: 'admin_notifications', resourceId: id, metadata: {} }).catch(() => {})
    // No revalidatePath: every caller router.refresh()es on success (one render per click).
    return { ok: true }
  } catch (e: any) { if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e; return { error: e?.message ?? 'failed' } }
}
