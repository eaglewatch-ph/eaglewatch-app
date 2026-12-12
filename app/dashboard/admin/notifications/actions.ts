// app/dashboard/admin/notifications/actions.ts
'use server';

import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';
import { requireAdmin } from '@/lib/auth';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';

export async function acknowledgeNotification(id: string): Promise<{ ok?: true; error?: string }> {
  try {
    await requireAdmin();
    const supabase = await createClient();
    const { data: { user } } = await (supabase as any).auth.getUser();

    const { error } = await (supabase as any).from('admin_notifications')
      .update({
        status: 'acknowledged',
        acknowledged_at: new Date().toISOString(),
        acknowledged_by: user?.id ?? null,
      })
      .eq('id', id)
      .eq('status', 'unread');
    if (error) return { error: error.message };

    void logAuditEvent({
      action: AUDIT_ACTIONS.admin_notification.acknowledge,
      resourceType: 'admin_notifications',
      resourceId: id,
      metadata: {},
    }).catch(() => {});

    revalidatePath('/dashboard/admin/notifications');
    return { ok: true };
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Acknowledge failed' };
  }
}

export async function acknowledgeNotifications(ids: string[]): Promise<{ ok?: true; error?: string }> {
  if (!ids.length) return { ok: true };
  try {
    await requireAdmin();
    const supabase = await createClient();
    const { data: { user } } = await (supabase as any).auth.getUser();

    const { error } = await (supabase as any).from('admin_notifications')
      .update({
        status: 'acknowledged',
        acknowledged_at: new Date().toISOString(),
        acknowledged_by: user?.id ?? null,
      })
      .in('id', ids)
      .eq('status', 'unread');
    if (error) return { error: error.message };

    // Also mark as read for the actor (acknowledging implies read)
    if (user?.id) {
      const readRows = ids.map(id => ({
        notification_id: id,
        user_id: user.id,
        read_at: new Date().toISOString(),
      }));
      // soft: Supabase queries resolve with { error } rather than throwing, so
      // ignore any read-upsert error — the ack already succeeded. (Don't chain
      // .catch on the builder: PostgrestBuilder is a PromiseLike with no .catch.)
      await (supabase as any)
        .from('admin_notification_reads')
        .upsert(readRows, { onConflict: 'notification_id,user_id' });
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.admin_notification.acknowledge,
      resourceType: 'admin_notifications',
      resourceId: ids[0],
      metadata: { count: ids.length, ids },
    }).catch(() => {});

    // No revalidatePath: every caller router.refresh()es on success (one render per click).
    return { ok: true };
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Acknowledge failed' };
  }
}
