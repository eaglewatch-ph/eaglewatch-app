// lib/employees/verify-reassign.ts
//
// Post-apply verification for every caller of the SECURITY INVOKER RPC
// `bulk_apply_guard_movement`: the two anomaly reassign tools (closed-store +
// terminated-detachment) AND the employee masterlist bulk-movement tool. The RPC
// INSERTs a movement row and then runs `UPDATE employees ... WHERE id = g`.
// Because the UPDATE runs under the CALLER's RLS, a policy (or a trigger, or a
// vanished row) can silently filter it to 0 rows while the INSERT still succeeds
// and the RPC still returns `o_applied = true` — leaving an orphaned movement and
// the guard unchanged. The RPC gives no way to detect that, so after it returns
// we RE-READ the affected guards and confirm the ONE column that movement was
// supposed to change actually changed:
//   - assignment_order  → `detachment_id` landed on the target (verifyReassignMoves)
//   - every other type  → `status` landed on the target (verifyStatusMoves)
// Each branch's `UPDATE employees` is a single statement, so checking that one
// column fully detects the 0-row case. Anything that didn't change comes back as
// a warning the caller surfaces instead of reporting a silent success.
//
// Server-only in practice (chunked Supabase read) but no `next/headers` import,
// so it stays importable from the 'use server' actions. The split/partition
// logic is pure + unit-tested in `bulk-movements.ts`.
import { selectInChunks } from '@/lib/supabase/chunked-in'
import {
  partitionAppliedMoves,
  formatGuardLabel,
  MOVE_NOT_VERIFIED_REASON,
  STATUS_NOT_VERIFIED_REASON,
  type AppliedMoveRow,
} from './bulk-movements'

/** A guard whose reassign could not be verified (orphaned AO). Shape matches
 *  `BulkResult.skipped[]` so the result dialog renders it the same way. */
export type ReassignWarning = { id: string; reason: string; label?: string }

export type VerifiedReassign = {
  /** guards whose re-read column now equals the target (real, verified changes). */
  moved: AppliedMoveRow[]
  /** guards the RPC claimed but whose column did NOT change (orphaned movement). */
  notMoved: AppliedMoveRow[]
  /** `notMoved` rendered for the UI (id + reason + best-effort name label). */
  warnings: ReassignWarning[]
}

/**
 * Shared core. Re-read the guards `bulk_apply_guard_movement` reported as applied
 * and confirm the ONE column its `UPDATE employees` was supposed to change
 * (`field`) actually landed on `targetValue`. Returns the moved / notMoved split
 * plus ready-to-render `warnings` (carrying `reason`) for the notMoved set. A
 * guard that can't be re-read (RLS-hidden or vanished) is conservatively treated
 * as NOT moved so it surfaces as a warning rather than a false success. `field`
 * is a fixed column literal — never user input.
 */
async function verifyAppliedField(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  applied: AppliedMoveRow[],
  field: 'detachment_id' | 'status',
  targetValue: string,
  reason: string,
): Promise<VerifiedReassign> {
  if (applied.length === 0) return { moved: [], notMoved: [], warnings: [] }

  // Chunked re-read (never a raw 100+ UUID `.in()`; see CLAUDE.md).
  const rows = await selectInChunks<Record<string, string | null>>(
    applied.map((r) => r.guardId),
    // Both possible `field` values are selected rather than interpolating the
    // one in play: the two together are narrower than the union of what the
    // interpolation could produce, and a literal is what lets
    // `lint:employee-columns` actually check this read instead of reporting it
    // as a runtime-built select it has to skip.
    (chunk) => supabase.from('employees')
      .select('id, detachment_id, status, full_name, guard_code').in('id', chunk),
  )
  const byId = new Map(rows.map((r) => [r.id as string, r]))
  const valueById = new Map<string, string | null>(rows.map((r) => [r.id as string, r[field]]))

  const { moved, notMoved } = partitionAppliedMoves(applied, valueById, targetValue)
  const warnings: ReassignWarning[] = notMoved.map((r) => {
    const rec = byId.get(r.guardId)
    const label = rec ? formatGuardLabel(rec.full_name, rec.guard_code) || undefined : undefined
    return { id: r.guardId, reason, label }
  })

  return { moved, notMoved, warnings }
}

/**
 * Assignment-order verifier — the two anomaly reassign tools AND the masterlist
 * bulk tool's AO branch: confirm each guard's `detachment_id` actually landed on
 * `targetDetachmentId`.
 */
export async function verifyReassignMoves(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  applied: AppliedMoveRow[],
  targetDetachmentId: string,
): Promise<VerifiedReassign> {
  return verifyAppliedField(supabase, applied, 'detachment_id', targetDetachmentId, MOVE_NOT_VERIFIED_REASON)
}

/**
 * Status verifier — the masterlist bulk tool's non-AO branch (offboarding /
 * discipline / leave): confirm each guard's `status` actually landed on
 * `targetStatus` (== `statusForBulkMovement(type)`).
 */
export async function verifyStatusMoves(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  applied: AppliedMoveRow[],
  targetStatus: string,
): Promise<VerifiedReassign> {
  return verifyAppliedField(supabase, applied, 'status', targetStatus, STATUS_NOT_VERIFIED_REASON)
}
