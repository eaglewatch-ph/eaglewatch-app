'use server'
// Admin-facing nudge actions — thin gate over lib/accessibility/nudge.ts core.
import { revalidatePath } from 'next/cache'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { isKindDisabled } from '@/lib/notifications/dispatch'
import { runAccessibilityNudge } from '@/lib/accessibility/nudge'
import { NUDGE_KIND, canNudge, nudgedAgo } from '@/lib/accessibility/overdue'
import type { NudgeSkip } from '@/lib/accessibility/overdue'

export type NudgeResult =
  | { ok: true; applied: number; skipped: NudgeSkip[]; failed: number }
  | { ok: false; error: string }

/** Bulk "Nudge all overdue" or a narrowed set. */
export async function nudgeOverdueUsers(input: { userIds: string[] | 'all' }): Promise<NudgeResult> {
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!gate.access.isAdmin) return { ok: false, error: 'Forbidden — admin only.' }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (await isKindDisabled('personal', NUDGE_KIND)) {
    return { ok: false, error: 'The accessibility nudge notification is disabled in Notification Settings.' }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  try {
    const r = await runAccessibilityNudge(sb, {
      userIds: input.userIds, actorUserId: gate.access.userId,
      source: input.userIds === 'all' ? 'bulk' : 'row',
    })
    revalidatePath('/dashboard/admin/deployment/accessibility')
    return { ok: true, ...r }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Nudge failed' }
  }
}

/** Per-row nudge — friendly throttle message instead of a silent skip. */
/** Per-row nudge for ONE guard — `userIds` is that guard's full linked-account
 *  list (OverdueRow.accountIds); the throttle spans all of them. */
export async function nudgeOneOverdueUser(userIds: string[]): Promise<NudgeResult> {
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!gate.access.isAdmin) return { ok: false, error: 'Forbidden — admin only.' }
  if (userIds.length === 0) return { ok: false, error: 'No account to nudge.' }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (await isKindDisabled('personal', NUDGE_KIND)) {
    return { ok: false, error: 'The accessibility nudge notification is disabled in Notification Settings.' }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = createAdminClient() as any
  const now = Date.now()
  const { data: last } = await sb.from('notifications')
    .select('created_at').eq('kind', NUDGE_KIND).in('recipient_id', userIds)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (last?.created_at && !canNudge(last.created_at, new Date(now).toISOString())) {
    return { ok: false, error: `Already nudged ${nudgedAgo(last.created_at, now)} — wait 24h between nudges.` }
  }
  try {
    const r = await runAccessibilityNudge(sb, { userIds, actorUserId: gate.access.userId, source: 'row' })
    revalidatePath('/dashboard/admin/deployment/accessibility')
    return { ok: true, ...r }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Nudge failed' }
  }
}
