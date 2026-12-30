'use server';

import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { createClient } from '@/lib/supabase/server';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { validateTemporaryPostFields } from '@/lib/detachment-posts/validate-fields';
import { writeFailure, thrownFailure } from '@/lib/supabase/action-failure';

type Result = { ok?: true; error?: string; uncertain?: true };

type PostInput = {
  detachmentId: string;
  post_code: string;
  post_name: string;
  shift_filter: 'DS' | 'NS' | 'BOTH';
  command_role: 'dc' | 'adc' | null;
  days_active: string[];
  post_type: 'permanent' | 'temporary';
  area_id?: string | null;
  ds_start?: string | null;
  ds_end?: string | null;
  ns_start?: string | null;
  ns_end?: string | null;
};

export async function createDetachmentPost(input: PostInput): Promise<Result> {
  try {
    if (!input.days_active || input.days_active.length === 0) {
      return { error: 'At least one day must be active.' };
    }
    // Server-side enforcement of the explicit-fields rule for TEMPORARY
    // posts — this is a server action, directly POSTable, so the client-side
    // disabled-Save check alone is not a gate. See lib/detachment-posts/validate-fields.ts.
    const fieldsCheck = validateTemporaryPostFields(input);
    if (!fieldsCheck.ok) return { error: fieldsCheck.error };
    await requireAdmin();
    // Role gate + the clients classification axis: a read-only-clients admin
    // passes requireAdmin() but must not mutate.
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // Find the next display_order (max + 10) for this detachment.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: maxRow } = await (supabase as any).from('detachment_posts')
      .select('display_order')
      .eq('detachment_id', input.detachmentId)
      .order('display_order', { ascending: false }).limit(1).maybeSingle();
    const nextOrder = ((maxRow?.display_order ?? 0) + 10);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: inserted, error } = await (supabase as any).from('detachment_posts').insert({
      detachment_id:  input.detachmentId,
      post_code:      input.post_code,
      post_name:      input.post_name,
      display_order:  nextOrder,
      shift_filter:   input.shift_filter,
      command_role:   input.command_role,
      days_active:    input.days_active,
      post_type:      input.post_type,
      is_active:      true,
      area_id:    input.area_id ?? null,
      ds_start:   input.ds_start ?? null,
      ds_end:     input.ds_end ?? null,
      ns_start:   input.ns_start ?? null,
      ns_end:     input.ns_end ?? null,
    }).select('id').single();
    if (error) {
      if (error.code === '23505') {
        // UNIQUE (detachment_id, post_code) — a deactivated post keeps its
        // code (soft delete, not a real delete), so the collision can be
        // with a row nobody can see in the active list. Look it up so the
        // admin isn't left staring at a raw Postgres constraint message.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { data: existing } = await (supabase as any).from('detachment_posts')
          .select('is_active')
          .eq('detachment_id', input.detachmentId)
          .eq('post_code', input.post_code)
          .maybeSingle();
        const deactivatedNote = existing?.is_active === false ? ', including by a deactivated post' : '';
        return { error: `Post code ${input.post_code} is already used at this site${deactivatedNote}.` };
      }
      return { error: error.message };
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.pool_change,
      resourceType: 'detachment_posts',
      resourceId: inserted.id,
      metadata: { action: 'create', after: input, post_id: inserted.id },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${input.detachmentId}/posts`);
    return { ok: true };
  } catch (e: unknown) {
    const err = e as { digest?: string; message?: string };
    if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: err?.message ?? 'Failed to create post' };
  }
}

type PostPatch = Partial<Omit<PostInput, 'detachmentId'>>;

export async function updateDetachmentPost(id: string, patch: PostPatch, expectedUpdatedAt: string): Promise<Result> {
  try {
    // `is_active` is deliberately NOT part of PostPatch — there is no
    // reactivation UI anywhere (grep confirms no caller of
    // updateDetachmentPost passes it) and no product rule for one;
    // deactivateDetachmentPost() is the sole sanctioned path, with its own
    // optimistic lock and audit trail. This is a server action — directly
    // POSTable — so strip a smuggled `is_active` at runtime too, past the
    // TS type: without this, a raw POST could silently reactivate a
    // deactivated post (reviving a stale post_code, an old area assignment,
    // and every downstream DAR/IDOF check that reads is_active) through a
    // generic "update" call that was never meant to do that.
    const { is_active: _ignoredIsActive, ...safePatch } = patch as PostPatch & { is_active?: unknown };
    if (safePatch.days_active !== undefined && safePatch.days_active.length === 0) {
      return { error: 'At least one day must be active, or use Deactivate.' };
    }
    await requireAdmin();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: before } = await (supabase as any).from('detachment_posts')
      .select('*').eq('id', id).maybeSingle();
    if (!before) return { error: 'Post not found' };

    // I4: select '*' so audit-log `after` reflects the true post-UPDATE state
    // (including any trigger-normalized values like the bumped updated_at), not
    // the optimistic local merge.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: after, error } = await (supabase as any).from('detachment_posts')
      .update(safePatch as any)
      .eq('id', id)
      .eq('updated_at', expectedUpdatedAt)
      .select('*').single();
    if (error) {
      if (error.code === 'PGRST116') {
        // Row not found via the .eq('updated_at') filter → concurrent edit
        return { error: 'Another admin edited this post. Refresh and try again.' };
      }
      return { error: error.message };
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.pool_change,
      resourceType: 'detachment_posts',
      resourceId: id,
      metadata: { action: 'update', post_id: id, before, after },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${before.detachment_id}/posts`);
    return { ok: true };
  } catch (e: unknown) {
    const err = e as { digest?: string; message?: string };
    if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: err?.message ?? 'Failed to update post' };
  }
}

export async function deactivateDetachmentPost(id: string, expectedUpdatedAt: string): Promise<Result> {
  // `wrote` is set immediately before the update is issued: an exception after that point may follow a committed
  // update, so it is reported uncertain (the caller repaints once).
  let wrote = false;
  try {
    await requireAdmin();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: before } = await (supabase as any).from('detachment_posts')
      .select('*').eq('id', id).maybeSingle();
    if (!before) return { error: 'Post not found' };

    // I2: optimistic lock — prevents concurrent EDIT-then-DEACTIVATE from
    // dropping the edit silently. Matches updateDetachmentPost's pattern.
    wrote = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: after, error, status } = await (supabase as any).from('detachment_posts')
      .update({ is_active: false, command_role: null }) // the role goes back to the site (#635)
      .eq('id', id)
      .eq('updated_at', expectedUpdatedAt)
      .select('*').single();
    if (error) {
      if (error.code === 'PGRST116') {
        return { error: 'Another admin edited this post. Refresh and try again.' };
      }
      return writeFailure(error, status, { verb: 'Deactivate', done: 'deactivated', refused: 'Could not deactivate the post — try again.' });
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.pool_change,
      resourceType: 'detachment_posts',
      resourceId: id,
      metadata: { action: 'deactivate', post_id: id, before, after },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${before.detachment_id}/posts`);
    return { ok: true };
  } catch (e: unknown) {
    return thrownFailure(e, { verb: 'Deactivate', done: 'deactivated', wrote });
  }
}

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
