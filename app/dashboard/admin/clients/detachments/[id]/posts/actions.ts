'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { createClient } from '@/lib/supabase/server';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';

type Result = { ok?: true; error?: string };

export async function moveDetachmentPost(id: string, direction: 'up' | 'down'): Promise<Result> {
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: cur } = await (supabase as any).from('detachment_posts')
      .select('id, detachment_id, display_order').eq('id', id).maybeSingle();
    if (!cur) return { error: 'Post not found' };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).rpc('detachment_posts_swap_order', {
      p_id: id,
      p_direction: direction,
    });
    if (error) return { error: error.message ?? 'Move failed' };

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.pool_change,
      resourceType: 'detachment_posts',
      resourceId: id,
      metadata: { action: 'move', direction, post_id: id },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${cur.detachment_id}/posts`);
    return { ok: true };
  } catch (e: unknown) {
    const err = e as { digest?: string; message?: string };
    if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: err?.message ?? 'Failed to move post' };
  }
}
