// app/dashboard/admin/anomalies/misfiled-guards/actions.ts
'use server'

// No revalidatePath in the reassign / undo actions: the list's onApplied / undo handler
// refreshes (useSafeRefresh) on success, and the reassign dialog repaints once on a rejection
// (one render per click).
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { todayPHT } from '@/lib/datetime/pht'
import { getMisfiledGuards } from '@/lib/dashboard/misfiled-guards'
import { BULK_MOVEMENT_CAP, bulkRpcFailureMessage, describeSkipReason, type AppliedMoveRow, type BulkUndoOutcome } from '@/lib/employees/bulk-movements'
import { parseUndoToken, runBulkUndoRows } from '@/lib/employees/bulk-undo-rows'
import { verifyReassignMoves } from '@/lib/employees/verify-reassign'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { partitionEligible, groupByTarget } from './reassign-plan'

type RpcOut = {
  o_guard_id: string
  o_movement_id: string | null
  o_applied: boolean
  o_skip_reason: string | null
  o_episode_closed_id: string | null
}

/**
 * Reassign misfiled guards' HOME detachment to the store they actually cover, by
 * filing an Assignment Order per guard via the atomic `bulk_apply_guard_movement`
 * RPC. Unlike the terminated-detachment tool, each guard's target is already
 * known (their dominant recent sound-off store), so no picker — the submitted
 * ids are re-scoped to the live misfiled set server-side (a tampered request
 * can't AO arbitrary guards or invent a target) and fanned out one RPC call per
 * target store. Every applied move is re-read to confirm the detachment actually
 * changed (the RPC is SECURITY INVOKER; an RLS-filtered UPDATE can leave an
 * orphaned AO), and the undo token covers every inserted AO.
 */
export async function reassignMisfiledGuards(input: {
  guardIds: string[]
  reason?: string | null
}): Promise<BulkResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const supabase = await createClient()

  // Re-scope: only guards still flagged misfiled are eligible, and their target
  // comes from the server-resolved view (never the client).
  const rows = await getMisfiledGuards(supabase)
  const targetById = new Map<string, string>(rows.map((r) => [r.id, r.actual_detachment_id]))
  const { eligible, dropped } = partitionEligible(input.guardIds, new Set(targetById.keys()))

  const skipped: { id: string; reason: string; label?: string }[] = dropped.map((id) => ({
    id,
    reason: 'No longer filing at the wrong store',
  }))

  if (eligible.length === 0) {
    return { ok: true, applied: 0, skipped: skipped.length ? skipped : undefined }
  }
  if (eligible.length > BULK_MOVEMENT_CAP) {
    return { ok: false, error: `Too many guards (${eligible.length}). Reassign in batches of ≤ ${BULK_MOVEMENT_CAP}.` }
  }

  const effectiveDate = todayPHT()
  const reason = input.reason?.trim() || 'Home reassigned to actual worksite (misfiled-guards report)'
  const { groups } = groupByTarget(eligible, targetById)

  const appliedMoves: AppliedMoveRow[] = []
  const warnings: { id: string; reason: string; label?: string }[] = []

  // One RPC call per target store; verify each group's moves before counting.
  for (const [detachmentId, ids] of groups) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('bulk_apply_guard_movement', {
      p_guard_ids: ids,
      p_movement_type: 'assignment_order',
      p_effective_date: effectiveDate,
      p_reason: reason,
      p_detachment_id: detachmentId,
      p_expected_return: null,
    })
    if (error) {
      console.error('[bulk-apply-movement] rpc failed', { source: 'misfiled-guards', code: error.code, error })
      for (const id of ids) skipped.push({ id, reason: bulkRpcFailureMessage('apply', error.code) })
      continue
    }
    const out = (data ?? []) as RpcOut[]
    const groupMoves: AppliedMoveRow[] = []
    for (const r of out) {
      if (r.o_applied && r.o_movement_id) {
        groupMoves.push({ guardId: r.o_guard_id, movementId: r.o_movement_id, episodeClosedId: r.o_episode_closed_id })
      } else {
        skipped.push({ id: r.o_guard_id, reason: describeSkipReason(r.o_skip_reason ?? 'skipped') })
      }
    }
    // Confirm the detachment actually changed for this group's target. Anything
    // in `warnings` got an AO but didn't land (orphaned move) — surfaced loudly.
    const { warnings: groupWarnings } = await verifyReassignMoves(supabase, groupMoves, detachmentId)
    appliedMoves.push(...groupMoves)
    warnings.push(...groupWarnings)
  }

  const movedCount = appliedMoves.length - warnings.length

  await logAuditEvent({
    action: AUDIT_ACTIONS.movement.bulk_apply,
    resourceType: 'guard_movement_report',
    metadata: {
      source: 'misfiled-guards-anomaly',
      movement_type: 'assignment_order',
      effective_date: effectiveDate,
      targets: groups.size,
      applied: movedCount,
      skipped: skipped.length,
      warnings: warnings.length,
      movement_ids: appliedMoves.map((r) => r.movementId),
    },
  })

  return {
    ok: true,
    applied: movedCount,
    skipped: skipped.length > 0 ? skipped : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    undo: appliedMoves.length > 0
      ? {
          token: JSON.stringify({
            movementIds: appliedMoves.map((r) => r.movementId),
            episodeIds: appliedMoves.map((r) => r.episodeClosedId),
          }),
          label: `Undo reassign of ${movedCount} guard${movedCount === 1 ? '' : 's'}`,
        }
      : undefined,
  }
}

/** Reverse a reassign (revert home + delete the inserted AO rows). */
export async function undoReassignMisfiled(token: string, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  return undoWithGates(token, false, licenceOverrideReason)
}

/** "Undo without a store": re-runs the undo for ONLY the movements the first undo refused because their old store has closed (the token from
 *  that result's keptClosed), restoring each guard to their prior status with NO store. Same gates as the plain undo; the flag is sent only here. */
export async function undoReassignMisfiledWithoutStore(token: string, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  return undoWithGates(token, true, licenceOverrideReason) // the reason only for rows that need BOTH answers (store closed and licence refused)
}

async function undoWithGates(token: string, unassignIfStoreClosed: boolean, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }
  const limit = await rateGate('default_server_action', `user:${gate.access.userId}`, { userId: gate.access.userId })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  const parsed = parseUndoToken(token)
  if (!parsed) return { ok: false, error: 'Invalid undo token' }
  if (parsed.movementIds.length === 0) return { ok: true }

  const supabase = await createClient()
  // No revalidatePath: every caller repaints once (the safe refresh) from the result.
  return runBulkUndoRows({ supabase, token: parsed, unassignIfStoreClosed, licenceOverrideReason, logSource: 'misfiled-guards', auditMeta: { source: 'misfiled-guards-anomaly' } })
}
