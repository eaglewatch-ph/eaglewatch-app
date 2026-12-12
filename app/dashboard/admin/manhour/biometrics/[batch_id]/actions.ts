// app/dashboard/admin/manhour/biometrics/[batch_id]/actions.ts
'use server'

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { isAdminRole } from '@/lib/roles'
import { logAuditEvent, resolveAuditContext, AUDIT_ACTIONS } from '@/lib/audit-log'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'

type Result<T = void> = { ok: true; data?: T } | { ok: false; error: string }

export async function resolveBioViolation(
  violationId: string,
  action: 'acknowledge' | 'exempt' | 'edit_time',   // an escalation is link_biometric_violation_ias (createIASFromBioViolation): the table refuses any other write of status 'escalated'
  notes: string,
): Promise<Result> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
  // classification is read-only here. Key is 'manhour' — every caller of this
  // file sits under /dashboard/admin/manhour/biometrics/[batch_id].
  await requireAdmin()
  const editGate = await requireSectionEdit('manhour')
  if (!editGate.ok) return { ok: false, error: editGate.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  const statusByAction: Record<typeof action, string> = {
    acknowledge: 'acknowledged',
    exempt: 'exempt',
    edit_time: 'pending',           // edit_time keeps status pending until re-detected
  }
  // The union is compile-time only: a server-action payload may carry the removed 'escalate_to_ias' or junk, which would write resolved_action with no status change (R3-B5).
  if (!Object.hasOwn(statusByAction, action)) return { ok: false, error: 'That action is not supported.' }

  const { error } = await (supabase as any)
    .from('biometric_violations')
    .update({
      status: statusByAction[action],
      resolved_action: action,
      reviewer_id: user.id,
      reviewed_at: new Date().toISOString(),
      reviewer_notes: notes || null,
    })
    .eq('id', violationId)
  if (error) return { ok: false, error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.biometric.resolve,
    resourceType: 'biometric_violation',
    resourceId: violationId,
    metadata: { action, notes },
  })
  return { ok: true }
}

// `editBioTime` was removed here. It was born unwired in the Plan C commit
// (05b501b8, 2026-05-27) alongside its four siblings and never had a single
// caller — scaffolding for an "edit the actual scan time" UI that was never
// built. Same class as revokeSignToken / setGuardPosition. Dead
// permission-sensitive code is a trap: it is a live POST endpoint (every
// 'use server' export compiles to one with a stable id) that no UI, and
// therefore no reviewer, ever exercises. Note resolveBioViolation's
// `edit_time` action label is a status transition and did NOT call this.

export async function bulkAcknowledgeClean(batchId: string): Promise<Result<{ count: number }>> {
  // See resolveBioViolation for why this pairing and this section key.
  await requireAdmin()
  const editGate = await requireSectionEdit('manhour')
  if (!editGate.ok) return { ok: false, error: editGate.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  // "Clean" = guards in this batch with NO live violation anywhere in the period.
  // The action logs an audit row; it does not write to biometric_violations.
  // Violations are period-scoped (batch-agnostic, matching the reconcile queue),
  // so a guard with a violation from a prior same-period batch isn't counted clean.
  const { data: batch } = await (supabase as any)
    .from('biometric_import_batches')
    .select('detachment_id, period_start, period_end')
    .eq('id', batchId).maybeSingle()
  if (!batch) return { ok: false, error: 'Batch not found.' }

  const { data: events } = await (supabase as any)
    .from('biometric_scan_events')
    .select('guard_id')
    .eq('import_batch_id', batchId)
  const guardIds = new Set<string>((events ?? []).map((e: any) => e.guard_id))

  const { data: violations } = await (supabase as any)
    .from('biometric_violations')
    .select('guard_id')
    .eq('detachment_id', batch.detachment_id)
    .gte('work_date', batch.period_start).lte('work_date', batch.period_end)
    .neq('status', 'auto_resolved')
  for (const v of violations ?? []) guardIds.delete(v.guard_id)

  await logAuditEvent({
    action: AUDIT_ACTIONS.biometric.bulk_ack,
    resourceType: 'biometric_import_batch',
    resourceId: batchId,
    metadata: { clean_guard_count: guardIds.size },
  })
  return { ok: true, data: { count: guardIds.size } }
}

export async function publishViolations(batchId: string): Promise<Result> {
  // See resolveBioViolation for why this pairing and this section key.
  await requireAdmin()
  const editGate = await requireSectionEdit('manhour')
  if (!editGate.ok) return { ok: false, error: editGate.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  // One database function does the whole publish in a single transaction (site row, then batch lock; batch flipped to
  // 'published'; the site's pending violations of the period resolved, escalated ones kept; the period scope is
  // batch-agnostic to match the reconcile queue). A failure leaves the batch ready, so Publish can be pressed again.
  // The audit row is written by the database in that transaction. The function is service-role only (no session can pick the ip, user agent or actor a row
  // records), so it is called through the admin client with the signed-in admin's id and the audit context the server read (the McDonald's commit's pattern);
  // the function itself checks that actor may edit Manhour. A failed session read resolves to 'anonymous', which the function refuses: refuse first.
  const { actor, ip, userAgent } = await resolveAuditContext()
  const actorRole = actor.role ?? 'system'
  if (!isAdminRole([actorRole]) || actor.id !== user.id) return { ok: false, error: 'Publish failed. Nothing was changed; try again.' }
  const audit = { actor_email: actor.email ?? null, actor_role: actorRole, ip, user_agent: userAgent }
  const { error, status } = await (createAdminClient() as any).rpc('publish_biometric_batch', { p_batch_id: batchId, p_actor: user.id, p_audit: audit })
  if (error) {
    // A database refusal (P0001 carries the function's own wording: moved site, not ready, not found) changed nothing.
    if (isDefiniteRefusal(error, status)) return { ok: false, error: userFacingDbError(error, 'Publish failed. Nothing was changed; try again.') }
    // Anything else (a dropped connection) may be a lost response after the commit, so the batch decides: published = it went through.
    const { data: after, error: readErr } = await (supabase as any)
      .from('biometric_import_batches')
      .select('status')
      .eq('id', batchId)
      .maybeSingle()
    if (!readErr && after?.status === 'ready') {
      return { ok: false, error: 'Publish failed. The batch is still ready; try again.' }
    }
    if (readErr || after?.status !== 'published') {
      return { ok: false, error: 'Publish failed and the outcome could not be confirmed. Reload and check the batch before trying again: it may already be published.' }
    }
    // published: it went through. No audit here: the biometric.publish_batch event is written by the database in the publish's own
    // transaction (trigger on biometric_import_batches), under the reviewer whose call made the change. An app-side row could be lost
    // with a dropped connection, or name the wrong reviewer when someone else's publish is what the re-read saw.
  }

  return { ok: true }
}

export async function rerunReconciliation(batchId: string): Promise<Result<{ inserted: number; updated: number; obsoleted: number; skipped?: string }>> {
  // See resolveBioViolation for why this pairing and this section key.
  await requireAdmin()
  const editGate = await requireSectionEdit('manhour')
  if (!editGate.ok) return { ok: false, error: editGate.error }
  try {
    const { reconcileDARForBatch } = await import('@/lib/biometrics/reconcile-dar-run')
    const r = await reconcileDARForBatch(batchId)
    // no revalidatePath — ReconcileQueue.onRerun router.refresh()es on ran, { ok:false } and rejection; a skipped run wrote nothing (one render per click).
    if (!r.ran) return { ok: true, data: { inserted: 0, updated: 0, obsoleted: 0, skipped: r.reason } }
    await logAuditEvent({
      action: AUDIT_ACTIONS.biometric.rerun_reconciliation,
      resourceType: 'biometric_import_batch',
      resourceId: batchId,
      metadata: { inserted: r.inserted, updated: r.updated, obsoleted: r.obsoleted },
    })
    return { ok: true, data: r }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Re-run failed' }
  }
}

export async function mapUnmappedScan(
  unmappedId: string,
  opts: { employeeId: string | null; shift: 'DS' | 'NS' | null; action: 'map' | 'ignore' },
): Promise<Result> {
  // See resolveBioViolation for why this pairing and this section key.
  await requireAdmin()
  const editGate = await requireSectionEdit('manhour')
  if (!editGate.ok) return { ok: false, error: editGate.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }

  if (opts.action === 'ignore') {
    const { error } = await (supabase as any)
      .from('biometric_unmapped_scans')
      .update({ resolution_status: 'ignored', resolved_by: user.id, resolved_at: new Date().toISOString() })
      .eq('id', unmappedId)
    return error ? { ok: false, error: error.message } : { ok: true }
  }

  if (!opts.employeeId) return { ok: false, error: 'employeeId required for "map" action.' }
  const { error } = await (supabase as any)
    .from('biometric_unmapped_scans')
    .update({
      resolution_status: 'mapped',
      resolved_to_employee_id: opts.employeeId,
      resolved_to_shift: opts.shift,
      resolved_by: user.id,
      resolved_at: new Date().toISOString(),
    })
    .eq('id', unmappedId)
  return error ? { ok: false, error: error.message } : { ok: true }
}
