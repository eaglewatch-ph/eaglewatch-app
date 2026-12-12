'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { applyEmployeeSearchFilter } from '@/lib/employees/search-filter'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { statusesForTier } from '@/lib/employees/tiers'
import { parseEmployeeFilter, type EmployeeListFilter, applyCohortFilter } from '@/lib/employees/list-filter'
import { applyExperienceBandFilter } from '@/lib/experience/band-filter'
import {
  BULK_MOVEMENT_CAP, bulkRpcFailureMessage, isBulkMovementType, requiresEndDate, requiresReason,
  requiresTargetDetachment, describeSkipReason, statusForBulkMovement,
  formatGuardLabel, undoMovesForToken, type BulkMovementType, type AppliedMoveRow, type BulkUndoOutcome,
} from '@/lib/employees/bulk-movements'
import { parseUndoToken, runBulkUndoRows } from '@/lib/employees/bulk-undo-rows'
import { verifyReassignMoves, verifyStatusMoves } from '@/lib/employees/verify-reassign'
import type { BulkSelection, BulkResult, SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { listFlaggedEmployeeIds } from '@/lib/awol/rehire-flag'
import { listExpiredMedicalIds } from '@/lib/medical/expiry-flag'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

const TERMINAL = EMPLOYEE_INACTIVE_STATUSES as readonly string[]

/**
 * Re-resolve the employee filter to its matching, BULK-ELIGIBLE (non-terminal)
 * ids, server-side, mirroring page.tsx's applyFilters EXACTLY plus a terminal
 * exclusion. Returns ids only — no id-array filter is used (no URL truncation).
 */
async function resolveEmployeeBulkRows(f: EmployeeListFilter): Promise<string[]> {
  const supabase = await createClient()

  // Eligible status set = (tier ? tier statuses : all) minus terminal, further
  // narrowed by an explicit status filter. Applied as a single .in('status').
  const tierStatuses = f.tier ? (statusesForTier(f.tier) as readonly string[]) : null
  let eligible: string[] | null = tierStatuses ? tierStatuses.filter((s) => !TERMINAL.includes(s)) : null
  if (f.status) {
    if (TERMINAL.includes(f.status)) return []          // terminal status filter ⇒ nothing eligible
    eligible = eligible ? eligible.filter((s) => s === f.status) : [f.status]
  }
  if (eligible && eligible.length === 0) return []      // empty eligible set ⇒ nothing

  // buildQ constructs the ENTIRE query chain fresh each call — PostgREST
  // builders are single-use with .range(), which fetchAllRows applies itself
  // (below); .order('id') gives offset paging a stable total order. Read path
  // mirrors page.tsx — the view exposes effective_detachment_id (Bug ③
  // Option-2). Writes elsewhere in this file stay on `employees`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buildQ = (): any => {
    // Unconditional cohort narrowing — the view stopped excluding head office
    // itself (migration 20260915190000). The office cohort never reaches here
    // (list/page.tsx reports 0 bulk-eligible for it), but a bulk engine that
    // re-resolves ids server-side must never be able to resolve MORE than the
    // table showed, so the predicate is applied rather than assumed.
    let q: any = applyCohortFilter(
      (supabase as any).from('v_employees_with_effective_detachment').select('id'),
      f.cohort,
    )
    if (eligible) {
      q = q.in('status', eligible)
    } else {
      q = q.not('status', 'in', `(${TERMINAL.join(',')})`)  // no tier/status filter ⇒ exclude terminal
    }
    if (f.det)  q = q.eq('effective_detachment_id', f.det)
    if (f.code) q = q.or(`guard_code.ilike.%${f.code}%,previous_guard_codes.cs.{${f.code}}`)
    if (f.reapplied) q = q.not('previous_guard_codes', 'eq', '{}')
    // Experience-band facet — previously MISSING here while page.tsx applied it,
    // so "Select all N matching" with a band filter resolved MORE ids than the
    // N shown. The view exposes experience_* columns for exactly this predicate.
    if (f.band) q = applyExperienceBandFilter(q, f.band)
    // f.workforce needs no predicate: bulk eligibility already excludes the 5
    // terminal statuses unconditionally (the eligible-status logic above), which
    // is precisely what workforce=active means.
    // Same shared candidate filter as the list page and the export (accent-folded
    // name, guard code, exact previous code) so membership can never diverge.
    q = applyEmployeeSearchFilter(q, f.q)
    return q.order('id', { ascending: true })
  }

  // fetchAllRows pages past the PostgREST max-rows=1000 ceiling — a single
  // await here silently truncated "Select all N matching" to 1,000 ids.
  const rows = await fetchAllRows<{ id: string }>(buildQ)
  let ids = rows.map((r) => r.id)

  // rehiredAwol facet: intersect with the bounded flagged-id set — the same
  // listFlaggedEmployeeIds set list/page.tsx uses for its badge + facet +
  // bulk count, so bulk selection can never disagree with the table. Loader
  // failure → empty (a bulk action must never over-select).
  if (f.rehiredAwol) {
    try {
      const flagged = await listFlaggedEmployeeIds(supabase as any)
      ids = ids.filter((id) => flagged.has(id))
    } catch {
      ids = []
    }
  }

  // medicalExpired facet: same contract, same set the page + export use, so
  // bulk selection can never disagree with the table. Applied AFTER the AWOL
  // filter so both active facets intersect, matching the page's AND semantics.
  if (f.medicalExpired) {
    try {
      const expired = await listExpiredMedicalIds(supabase as any)
      ids = ids.filter((id) => expired.has(id))
    } catch {
      ids = []
    }
  }

  return ids
}

/**
 * Server re-count of bulk-eligible rows for the confirm dialog (commit-time).
 * Gated like its sibling `bulkApplyEmployeeMovement` below (Deployment edit, the
 * same gate as every other movement write) — this had NO gate at all, and `employees` RLS is `USING (true)`, so any signed-in guard could
 * call it directly. A narrow filter (a detachment plus a guard_code fragment)
 * resolves to 0 or 1, which confirms facts about a specific named individual
 * (e.g. "is guard code X currently assigned to detachment Y") to anyone with
 * a session. Throws (rather than a discriminated result) to match this
 * function's existing `Promise<number>` signature — the caller
 * (BulkMovementDialog) fails closed on a rejection (Apply blocked, Retry
 * offered).
 */
export async function recountEmployeeBulkFilter(filter: SerializedFilter): Promise<number> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) throw new Error(gate.error)
  return (await resolveEmployeeBulkRows(parseEmployeeFilter(filter))).length
}

export type BulkApplyInput = {
  movementType: string
  effectiveDate: string
  reason: string | null
  detachmentId: string | null
  expectedReturn: string | null
  selection: BulkSelection
}

/**
 * Apply ONE allowlisted movement type to a selection via the atomic RPC.
 * ids-mode = explicit picks; filter-mode = re-resolved from the filter minus
 * excludedIds (always terminal-excluded). Returns {applied, skipped[], undo}.
 * Gated on Deployment edit (not HR edit), like every other movement write
 * (adminSubmitMovement etc.); the re-count and undo share the gate.
 */
export async function bulkApplyEmployeeMovement(input: BulkApplyInput): Promise<BulkResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('deployment')
  if (!gate.ok) return { ok: false, error: gate.error }

  const { movementType, effectiveDate, selection } = input
  if (!isBulkMovementType(movementType)) return { ok: false, error: `Movement type not allowed: ${movementType}` }
  const mt = movementType as BulkMovementType
  if (!effectiveDate) return { ok: false, error: 'Effective date is required.' }
  const reason = input.reason?.trim() || null
  if (requiresReason(mt) && !reason) return { ok: false, error: 'A reason is required for this movement type.' }
  if (requiresTargetDetachment(mt) && !input.detachmentId) return { ok: false, error: 'A target detachment is required for an Assignment Order.' }
  const expectedReturn = requiresEndDate(mt) ? input.expectedReturn : null
  if (requiresEndDate(mt) && !expectedReturn) return { ok: false, error: 'An end date is required for this movement type.' }
  if (expectedReturn && expectedReturn < effectiveDate) return { ok: false, error: 'End date must be on or after the effective date.' }

  let ids: string[]
  if (selection.mode === 'ids') {
    ids = selection.ids
  } else {
    const rows = await resolveEmployeeBulkRows(parseEmployeeFilter(selection.filter))
    const excluded = new Set(selection.excludedIds)
    ids = rows.filter((id) => !excluded.has(id))
  }
  if (ids.length === 0) return { ok: true, applied: 0 }
  if (ids.length > BULK_MOVEMENT_CAP) {
    return { ok: false, error: `Too many guards (${ids.length}). Refine the filter to ≤ ${BULK_MOVEMENT_CAP}.` }
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('bulk_apply_guard_movement', {
    p_guard_ids: ids,
    p_movement_type: mt,
    p_effective_date: effectiveDate,
    p_reason: reason,
    p_detachment_id: requiresTargetDetachment(mt) ? input.detachmentId : null,
    p_expected_return: expectedReturn,
  })
  if (error) {
    console.error('[bulk-apply-movement] rpc failed', { code: error.code, error })
    return { ok: false, error: bulkRpcFailureMessage('apply', error.code) }
  }

  type Out = { o_guard_id: string; o_movement_id: string | null; o_applied: boolean; o_skip_reason: string | null; o_episode_closed_id: string | null }
  const rows = (data ?? []) as Out[]
  const applied = rows.filter((r) => r.o_applied && r.o_movement_id)
  const skippedRaw = rows.filter((r) => !r.o_applied)

  // Post-apply verification. bulk_apply_guard_movement is SECURITY INVOKER, so an
  // RLS-filtered (0-row) `UPDATE employees` can leave an orphaned movement while
  // still returning o_applied=true. Re-read the "applied" guards and confirm the
  // column this movement was supposed to change ACTUALLY changed — detachment_id
  // for an assignment order, status for every other type — and turn anything that
  // didn't into a warning (never a silent success). `moved` is the honest applied
  // count; the undo token still covers EVERY inserted movement (moved + notMoved)
  // so undo also cleans up the orphans.
  const appliedMoves: AppliedMoveRow[] = applied.map((r) => ({
    guardId: r.o_guard_id, movementId: r.o_movement_id as string, episodeClosedId: r.o_episode_closed_id,
  }))
  const { moved, notMoved, warnings } = mt === 'assignment_order'
    ? await verifyReassignMoves(supabase, appliedMoves, input.detachmentId as string)
    : await verifyStatusMoves(supabase, appliedMoves, statusForBulkMovement(mt))

  // Resolve guard names for the skipped list — the result dialog shows the
  // label instead of a raw UUID. Chunked per the 100+-UUID .in() rule.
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
  const skipped = skippedRaw.map((r) => ({
    id: r.o_guard_id,
    reason: describeSkipReason(r.o_skip_reason ?? 'skipped'),
    label: skippedNames.get(r.o_guard_id),
  }))

  await logAuditEvent({
    action: AUDIT_ACTIONS.movement.bulk_apply,
    resourceType: 'guard_movement_report',
    metadata: {
      movement_type: mt, effective_date: effectiveDate,
      detachment_id: requiresTargetDetachment(mt) ? input.detachmentId : null,
      applied: moved.length, skipped: skipped.length,
      not_moved: notMoved.length,
      not_moved_ids: notMoved.map((r) => r.guardId),
      movement_ids: appliedMoves.map((r) => r.movementId),
    },
  })

  // The undo token covers EVERY inserted movement (moved + notMoved) so undo also
  // deletes the orphaned rows — but drops the captured episode id for notMoved
  // offboarding orphans, whose episode was never actually closed, so undo can't
  // delete a still-open live episode (see undoMovesForToken).
  const undoMoves = undoMovesForToken(appliedMoves, notMoved)

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return {
    ok: true,
    applied: moved.length,
    skipped: skipped.length > 0 ? skipped : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    undo: undoMoves.length > 0
      ? {
          token: JSON.stringify({
            movementIds: undoMoves.map((r) => r.movementId),
            episodeIds: undoMoves.map((r) => r.episodeClosedId),
          }),
          label: `Undo movement for ${moved.length} guard${moved.length === 1 ? '' : 's'}`,
        }
      : undefined,
  }
}

/** Reverse a bulk apply: revert status + repair offboarding episodes + delete
 *  the inserted rows. Token is the JSON {movementIds, episodeIds} from apply
 *  (travels in the POST body — safe, not a URL). */
export async function bulkUndoEmployeeMovement(token: string, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
  return undoWithGates(token, false, licenceOverrideReason)
}

/** "Undo without a store": re-runs the undo for ONLY the movements the first undo refused because their old store has closed (the token from
 *  that result's keptClosed), restoring each guard to their prior status with NO store. Same gates as the plain undo; the flag is sent only here. */
export async function bulkUndoEmployeeMovementWithoutStore(token: string, licenceOverrideReason?: string): Promise<BulkUndoOutcome> {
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
  // No revalidatePath: every caller repaints once (router.refresh / the safe refresh) from the result.
  return runBulkUndoRows({ supabase, token: parsed, unassignIfStoreClosed, licenceOverrideReason, logSource: 'employees-list' })
}
