// lib/dashboard/actions/owner-announcement.ts
//
// Server action wrapper around the `post_owner_announcement` RPC (added
// in migration 20260527000000 + hardened in 20260527000100). The RPC
// serializes concurrent calls via pg_advisory_xact_lock, then deactivates
// any active row and inserts the new one in a single transaction —
// avoiding the gap the partial unique index alone leaves open.
//
// Section D3 of V3 Admin Dashboard Phase 2.

'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'

interface AnnouncementRow {
  id: string
  message: string
  active: boolean
  created_at: string
  created_by: string | null
}

/**
 * Posts a new owner announcement. The RPC handles the
 * advisory lock + UPDATE+INSERT transaction safely.
 *
 * RLS gating: the existing `owner_announcements_write_super_admin`
 * policy fires inside the RPC via `auth.uid()`, so a non-super_admin
 * call returns an RLS "permission denied" error which we map to a
 * user-facing message. No client-side role check is needed (and would
 * be redundant — the DB is the source of truth).
 */
// authz-ok: delegates — post_owner_announcement RPC is security invoker, so RLS policy
// owner_announcements_write_super_admin (requires super_admin in both USING and WITH CHECK,
// supabase/migrations/20260528020000_fix_owner_announcements_with_check.sql) fires as the caller.
export async function postOwnerAnnouncement(
  message: string,
  active: boolean = true,
): Promise<{ ok: true; data: AnnouncementRow } | { error: string }> {
  const trimmed = message.trim()
  if (!trimmed) return { error: 'Message cannot be empty.' }
  if (trimmed.length > 280) {
    return { error: 'Message must be 280 characters or fewer.' }
  }

  const supabase = await createClient()

  // Rate limit: 45/hr per super_admin. Resolve the user to key the bucket
  // so per-user quota applies even though RLS gates the actual write.
  const { data: { user } } = await supabase.auth.getUser()
  if (user) {
    const limit = await gate('owner_announcement_post', `user:${user.id}`, {
      userId: user.id,
      resourceType: 'owner_announcement',
    })
    if (!limit.allowed) return rateLimitError(limit, 'owner_announcement_post')
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('post_owner_announcement', {
    p_message: trimmed,
    p_active: active,
  })

  if (error) {
    const msg = String(error.message || '')
    if (msg.includes('permission denied')) {
      return { error: 'You must be a super_admin to post announcements.' }
    }
    return { error: 'Failed to post announcement. Try again.' }
  }

  return { ok: true, data: data as AnnouncementRow }
}

/**
 * Marks an owner announcement as inactive. Used from the Announcement
 * History view's per-row "Mark inactive" button. Idempotent — calling
 * on an already-inactive row is a no-op.
 *
 * Auth: gated by RLS (`owner_announcements_write_super_admin`). Non-
 * super_admin callers receive a "permission denied" error which we map
 * to a user-facing message.
 *
 * Note: this does NOT use the post_owner_announcement RPC because that
 * helper exists to handle the one-active-row UPSERT race. A pure
 * deactivate is just an UPDATE and doesn't need the advisory lock.
 */
// authz-ok: delegates — the same owner_announcements_write_super_admin RLS policy
// (super_admin required in both USING and WITH CHECK) gates this UPDATE.
export async function deactivateOwnerAnnouncement(
  id: string,
): Promise<{ ok: true } | { error: string; message?: string; retryAfter?: number }> {
  if (!id) return { error: 'Missing announcement id.' }

  const supabase = await createClient()

  // Rate limit: 45/hr per super_admin. Distinct bucket from post so a
  // super-admin can deactivate a stale banner even right after posting
  // their daily quota.
  const { data: { user } } = await supabase.auth.getUser()
  if (user) {
    const limit = await gate('owner_announcement_modify', `user:${user.id}`, {
      userId: user.id,
      resourceType: 'owner_announcement',
      resourceId: id,
    })
    if (!limit.allowed) return rateLimitError(limit, 'owner_announcement_modify')
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('owner_announcements')
    .update({ active: false })
    .eq('id', id)
    .eq('active', true)

  if (error) {
    const msg = String(error.message || '')
    if (msg.includes('permission denied') || msg.toLowerCase().includes('row-level security')) {
      return { error: 'You must be a super_admin to deactivate announcements.' }
    }
    return { error: 'Failed to deactivate announcement. Try again.' }
  }

  // The list view + the broadcast banner both read from owner_announcements;
  // revalidate both routes so the change shows up immediately.
  revalidatePath('/dashboard/admin/owner-announcements')
  revalidatePath('/dashboard/admin')
  return { ok: true }
}
