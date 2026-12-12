// app/dashboard/admin/anomalies/closed-store-active-guards/actions.ts
'use server'

// No revalidatePath in the reassign / undo actions: the list's onApplied / undo handler
// refreshes (useSafeRefresh) on success, and the reassign dialog repaints once on a rejection
// (one render per click).
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { getClosedStoresWithActiveGuards } from '@/lib/dashboard/closed-stores-active-guards'
import { BULK_MOVEMENT_CAP, bulkRpcFailureMessage, describeSkipReason, formatGuardLabel, type AppliedMoveRow, type BulkUndoOutcome } from '@/lib/employees/bulk-movements'
import { parseUndoToken, runBulkUndoRows } from '@/lib/employees/bulk-undo-rows'
import { verifyReassignMoves } from '@/lib/employees/verify-reassign'
import { getCoverageForDetachments, coverageFiguresOf } from '@/lib/detachments/coverage'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { partitionEligible, isActiveDetachmentStatus } from '../guards-terminated-detachment/reassign-eligibility'

export type ReassignInput = {
  guardIds: string[]
  detachmentId: string
  effectiveDate: string
  reason: string | null
}

/**
 * Bulk-reassign guards who are stranded on a closed-store detachment to ONE active
 * detachment, by filing an Assignment Order per guard via the atomic RPC. Re-scopes
 * the submitted ids to the live closed-store set server-side (a tampered request can't
 * AO arbitrary guards). Returns {applied, skipped[], undo}.
 */
export async function bulkReassignClosedStoreGuards(input: ReassignInput): Promise<BulkResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }

  const effectiveDate = input.effectiveDate
  if (!effectiveDate) return { ok: false, error: 'An effective date is required.' }
  if (!input.detachmentId) return { ok: false, error: 'Pick a target detachment.' }
  const reason = input.reason?.trim() || null

  const supabase = await createClient()

  // Target must be ACTIVE (defense beyond the active-only picker).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: target } = await (supabase as any)
    .from('detachments').select('id, status').eq('id', input.detachmentId).maybeSingle()
  if (!target) return { ok: false, error: 'Target detachment not found.' }
  if (!isActiveDetachmentStatus((target as { status: string | null }).status)) {
    return { ok: false, error: 'Target detachment is not active.' }
  }

  // Re-scope: only ids currently on a closed-store detachment are eligible.
  const eligibleRows = await getClosedStoresWithActiveGuards(supabase)
  const eligibleSet = new Set(eligibleRows.map((r) => r.id))
  const { eligible, dropped } = partitionEligible(input.guardIds, eligibleSet)

  if (eligible.length === 0) {
    return { ok: true, applied: 0, skipped: dropped.map((id) => ({ id, reason: 'No longer on a closed-store detachment' })) }
  }
  if (eligible.length > BULK_MOVEMENT_CAP) {
    return { ok: false, error: `Too many guards (${eligible.length}). Reassign in batches of ≤ ${BULK_MOVEMENT_CAP}.` }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('bulk_apply_guard_movement', {
    p_guard_ids: eligible,
    p_movement_type: 'assignment_order',
    p_effective_date: effectiveDate,
    p_reason: reason,
    p_detachment_id: input.detachmentId,
    p_expected_return: null,
  })
  if (error) {
    console.error('[bulk-apply-movement] rpc failed', { source: 'closed-store-active-guards', code: error.code, error })
    return { ok: false, error: bulkRpcFailureMessage('apply', error.code) }
  }

  type Out = { o_guard_id: string; o_movement_id: string | null; o_applied: boolean; o_skip_reason: string | null; o_episode_closed_id: string | null }
  const rows = (data ?? []) as Out[]
  const applied = rows.filter((r) => r.o_applied && r.o_movement_id)
  const skippedRaw = rows.filter((r) => !r.o_applied)

  // Post-apply verification. bulk_apply_guard_movement is SECURITY INVOKER, so
  // an RLS-filtered (0-row) `UPDATE employees` can leave an orphaned AO while
  // still returning o_applied=true. Re-read the "applied" guards and confirm
  // they ACTUALLY moved to the target; anything that didn't becomes a warning
  // (never a silent success). `moved` is the honest applied count; the undo
  // token still covers EVERY inserted AO (moved + notMoved) so undo also cleans
  // up the orphans.
  const appliedMoves: AppliedMoveRow[] = applied.map((r) => ({
    guardId: r.o_guard_id, movementId: r.o_movement_id as string, episodeClosedId: r.o_episode_closed_id,
  }))
  const { moved, notMoved, warnings } = await verifyReassignMoves(supabase, appliedMoves, input.detachmentId)

  // Resolve names for skipped guards (chunked; never raw 100+ .in()).
  const skippedNames = new Map<string, string>()
  if (skippedRaw.length > 0) {
    const nameRows = await selectInChunks<{ id: string; full_name: string | null; guard_code: string | null }>(
      skippedRaw.map((r) => r.o_guard_id),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('employees').select('id, full_name, guard_code').in('id', chunk),
    )
    for (const n of nameRows) {
      const label = formatGuardLabel(n.full_name, n.guard_code)
      if (label) skippedNames.set(n.id, label)
    }
  }

  const skipped = [
    ...skippedRaw.map((r) => ({ id: r.o_guard_id, reason: describeSkipReason(r.o_skip_reason ?? 'skipped'), label: skippedNames.get(r.o_guard_id) })),
    ...dropped.map((id) => ({ id, reason: 'No longer on a closed-store detachment' })),
  ]

  await logAuditEvent({
    action: AUDIT_ACTIONS.movement.bulk_apply,
    resourceType: 'guard_movement_report',
    metadata: {
      source: 'closed-store-offboarding',
      movement_type: 'assignment_order',
      effective_date: effectiveDate,
      detachment_id: input.detachmentId,
      applied: moved.length,
      skipped: skipped.length,
      not_moved: notMoved.length,
      not_moved_ids: notMoved.map((r) => r.guardId),
      movement_ids: appliedMoves.map((r) => r.movementId),
    },
  })

  return {
    ok: true,
    applied: moved.length,
    skipped: skipped.length > 0 ? skipped : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    undo: appliedMoves.length > 0
      ? {
          token: JSON.stringify({ movementIds: appliedMoves.map((r) => r.movementId), episodeIds: appliedMoves.map((r) => r.episodeClosedId) }),
          label: `Undo reassign of ${moved.length} guard${moved.length === 1 ? '' : 's'}`,
        }
      : undefined,
  }
}

/** Reverse a bulk reassign (revert status + delete the inserted AO rows). */
export async function undoBulkReassignClosedStore(token: string, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  return undoWithGates(token, false, licenceOverrideReason)
}

/** "Undo without a store": re-runs the undo for ONLY the movements the first undo refused because their old store has closed (the token from
 *  that result's keptClosed), restoring each guard to their prior status with NO store. Same gates as the plain undo; the flag is sent only here. */
export async function undoBulkReassignClosedStoreWithoutStore(token: string, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  return undoWithGates(token, true, licenceOverrideReason) // the reason only for rows that need BOTH answers (store closed and licence refused)
}

async function undoWithGates(token: string, unassignIfStoreClosed: boolean, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }

  const parsed = parseUndoToken(token)
  if (!parsed) return { ok: false, error: 'Invalid undo token' }
  if (parsed.movementIds.length === 0) return { ok: true }

  const supabase = await createClient()
  // No revalidatePath: every caller repaints once (the safe refresh) from the result.
  return runBulkUndoRows({ supabase, token: parsed, unassignIfStoreClosed, licenceOverrideReason, logSource: 'closed-store-active-guards', auditMeta: { source: 'closed-store-offboarding' } })
}

// pooledWith = the main's name when the target is a sub-detachment: the figures are then the POOL's
// (admin-only dialog, spec §6.2/§8) and reassigning into the sub raises the pool's on-duty.
export type TargetCoverage = { authorized: number; onDuty: number; pooledWith: string | null } | null

/** Current authorized (IDOF) + on-duty headcount for the target detachment, so
 *  the dialog can project post-reassign coverage. null when no IDOF (untracked). */
export async function getReassignTargetCoverage(detachmentId: string): Promise<TargetCoverage> {
  await requireAdmin()
  if (!detachmentId) return null
  const supabase = await createClient()
  const map = await getCoverageForDetachments(supabase, [detachmentId], getRequestTodayPHT())
  const entry = map.get(detachmentId)
  if (!entry) return null
  const f = coverageFiguresOf(entry)
  if (f.authorized <= 0) return null
  return { authorized: f.authorized, onDuty: f.onDuty, pooledWith: entry.kind === 'pooled' ? entry.mainName : null }
}
