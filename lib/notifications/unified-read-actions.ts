'use server'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { invalidateBellCache } from './bell-cache'

export type UnifiedItem = { source: 'admin' | 'personal' | 'supervisor'; id: string }

async function uid() {
  const sb = await createClient()
  const { data: { user } } = await (sb as any).auth.getUser()
  return { sb, userId: user?.id as string | undefined }
}

function group(items: UnifiedItem[]) {
  const g: Record<string, string[]> = { admin: [], personal: [], supervisor: [] }
  for (const it of items) g[it.source]?.push(it.id)
  return g
}

export async function markReadUnified(
  items: UnifiedItem[],
  // Default true. Pass false when the caller router.refresh()es on success.
  opts: { revalidate?: boolean } = {},
): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin(); const { sb, userId } = await uid(); if (!userId) return { error: 'No session' }
    const g = group(items); const now = new Date().toISOString()
    if (g.admin.length) {
      const rows = g.admin.map(id => ({ notification_id: id, user_id: userId, read_at: now }))
      const { error } = await (sb as any).from('admin_notification_reads').upsert(rows, { onConflict: 'notification_id,user_id' })
      if (error) return { error: error.message }
    }
    if (g.personal.length) { const { error } = await (sb as any).from('notifications').update({ read_at: now }).in('id', g.personal); if (error) return { error: error.message } }
    // RLS lets an ADMIN update every supervisor_notifications row
    // (supervisor_notifications_admin_all), so the recipient filter keeps the
    // admin inbox from marking another supervisor's notification read.
    // `notifications` needs none: its only policies are own-row (recipient_id = auth.uid()).
    if (g.supervisor.length) { const { error } = await (sb as any).from('supervisor_notifications').update({ read_at: now }).in('id', g.supervisor).eq('recipient_user_id', userId); if (error) return { error: error.message } }
    invalidateBellCache(userId)
    if (opts.revalidate !== false) revalidatePath('/dashboard/admin/notifications')
    return { ok: true }
  } catch (e: any) { if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e; return { error: e?.message ?? 'failed' } }
}

export async function markUnreadUnified(items: UnifiedItem[]): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin(); const { sb, userId } = await uid(); if (!userId) return { error: 'No session' }
    const g = group(items)
    if (g.admin.length) { const { error } = await (sb as any).from('admin_notification_reads').delete().eq('user_id', userId).in('notification_id', g.admin); if (error) return { error: error.message } }
    if (g.personal.length) { const { error } = await (sb as any).from('notifications').update({ read_at: null }).in('id', g.personal); if (error) return { error: error.message } }
    if (g.supervisor.length) { const { error } = await (sb as any).from('supervisor_notifications').update({ read_at: null }).in('id', g.supervisor).eq('recipient_user_id', userId); if (error) return { error: error.message } }
    invalidateBellCache(userId)
    // No revalidatePath: every caller router.refresh()es on success (one render per click).
    return { ok: true }
  } catch (e: any) { if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e; return { error: e?.message ?? 'failed' } }
}
