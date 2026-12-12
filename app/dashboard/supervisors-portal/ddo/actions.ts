'use server'

import { revalidatePath } from 'next/cache'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { ROLE_CHECK_RETRY } from '@/lib/soundoff/soundoff-inspection-routes'

/** A supervisor flags that a detachment's roster changed and asks an admin to
 *  regenerate its DDO. Detachment scope is enforced here (app-layer), then the
 *  insert (RLS: requested_by = caller) + an admin notification + audit. Dedups to
 *  one open request per detachment. */
export async function requestDdoRegen(
  detachmentId: string,
  reason: string,
): Promise<{ ok: true; already?: boolean } | { error: string }> {
  const access = await requireSupervisorOrAdmin()

  // RBAC v2: role gate proves supervisor-or-admin; requireSectionEdit narrows
  // WHICH admin, keyed to this page's section (reports-supervisor).
  // Supervisors pass through requireSectionEdit untouched — admins only.
  const rbacGate = await requireSectionEdit('reports-supervisor')
  if (!rbacGate.ok) return { error: rbacGate.error }

  // A failed scope read leaves detachmentIds [] because nothing was read: "could not verify" (retryable), never "not assigned" (#2672).
  if (access.readFailed) return { ...ROLE_CHECK_RETRY }
  if (!detachmentId || !access.detachmentIds.includes(detachmentId)) {
    return { error: "You don't have access to this detachment." }
  }
  const trimmed = (reason ?? '').trim().slice(0, 1000)

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not signed in.' }

  // Dedup: one open request per detachment.
  const { data: existing } = await (supabase as any)
    .from('ddo_regen_requests')
    .select('id')
    .eq('detachment_id', detachmentId)
    .eq('status', 'open')
    .limit(1)
    .maybeSingle()
  if (existing) return { ok: true, already: true }

  const { data: det } = await (supabase as any)
    .from('detachments').select('name').eq('id', detachmentId).maybeSingle()
  const detName = det?.name ?? 'a detachment'

  const { data: inserted, error } = await (supabase as any)
    .from('ddo_regen_requests')
    .insert({ detachment_id: detachmentId, requested_by: user.id, reason: trimmed, status: 'open' })
    .select('id')
    .single()
  if (error) {
    // Unique partial index (one open request per detachment) lost a race — treat as already-requested.
    if ((error as { code?: string }).code === '23505') return { ok: true, already: true }
    return { error: error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.ddo.regen_request,
    resourceType: 'ddo_regen_requests',
    resourceId: inserted.id as string,
    metadata: { detachment_id: detachmentId, reason: trimmed },
  }).catch(() => {})

  await notifyAdmins({
    allFailed: 'queue',
    type: 'ddo.regen_request',
    priority: 'medium',
    detachmentId,
    resourceType: 'ddo_regen_requests',
    resourceId: inserted.id as string,
    title: 'DDO regeneration requested',
    body: `A supervisor flagged a roster change at ${detName} and requested a fresh Duty Detail Order.`,
    payload: { detachment_id: detachmentId, reason: trimmed },
  }, { detachmentId }).catch(() => {})

  revalidatePath('/dashboard/supervisors-portal/ddo')
  return { ok: true }
}
