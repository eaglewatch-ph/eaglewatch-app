// Pure core for report reassignment (UIR + Critical Incident). No Supabase /
// React imports so it's trivially unit-testable.

/** Reuse the program-wide bulk ceiling. */
export const REASSIGN_CAP = 200

export type ReassignRow = {
  id: string
  detachment_id: string | null
  sa_id?: string | null
}

export type ReassignTarget = {
  detachmentId?: string
  saId?: string
  /**
   * Resolved `employees.user_id` for the target SA (`saId`) — the
   * `profiles.id` that should become the new case owner (`assigned_to`).
   * There is no `profiles.employee_id`, so the caller must resolve this via
   * `employees.user_id` before building the patch — this function stays
   * pure and does no I/O.
   *
   * - Omit/`undefined` when `saId` is not supplied (detachment-only move) —
   *   ownership is never touched.
   * - `null` means the target employee has no login (`user_id IS NULL`):
   *   ownership cannot transfer, so `assigned_to` is left as-is. Writing
   *   null would strip the current owner and leave the case unowned, which
   *   is strictly worse than doing nothing.
   * - A string transfers ownership to that user.
   */
  assignedTo?: string | null
  /**
   * Who is performing the reassignment (the acting admin's `profiles.id`)
   * and when — the audit trail for `assigned_to`. Stamped onto the patch
   * ONLY when ownership actually transfers (i.e. `assigned_to` is written):
   * these columns describe the ownership, so they move only when it moves.
   * Leaving them out when `assignedTo` is null/undefined avoids a false
   * record — the columns would otherwise keep saying "assigned by X at T0"
   * for an owner that reassignment just changed out from under them.
   * Caller sources both the same way `applyAssignment`
   * (assign-actions.ts) does: `access.userId` and `new Date().toISOString()`.
   */
  assignedBy?: string
  assignedAt?: string
}

/**
 * Partition rows (current DB state) into the ids that will actually change vs
 * the ones to skip (target equals current on every supplied field = no-op).
 * A row is "changed" if AT LEAST ONE supplied target field differs.
 */
export function partitionReassign(
  rows: ReassignRow[],
  target: ReassignTarget,
): { changedIds: string[]; skipped: number } {
  const changedIds: string[] = []
  for (const row of rows) {
    const detChanges = target.detachmentId !== undefined && row.detachment_id !== target.detachmentId
    const saChanges = target.saId !== undefined && (row.sa_id ?? null) !== target.saId
    if (detChanges || saChanges) changedIds.push(row.id)
  }
  return { changedIds, skipped: rows.length - changedIds.length }
}

/**
 * The DB patch for a reassignment. Only supplied fields are written.
 *
 * Ownership follows the reassignment: when `saId` is supplied AND the
 * target employee's resolved `assignedTo` (their `user_id`) is a real
 * value, `assigned_to` is included so the receiving SA can read the case
 * under Critical Incident RLS (which scopes reads to `submitted_by` /
 * `assigned_to`) and not just see it via their payroll duty ledger. This
 * restores an invariant already true for all 31 currently-owned incidents
 * on prod (`assigned_to`'s user always equals `sa_id`'s employee).
 * `submitted_by` is immutable and untouched either way, so the original
 * filer never loses access.
 *
 * Whenever `assigned_to` is actually written, `assigned_by`/`assigned_at`
 * are stamped alongside it (when supplied) so the audit trail — "who made
 * the current owner the owner, and when" — stays true rather than stale.
 * The admin branch of the `ci_guard_ownership` trigger does not derive
 * these columns itself (only the non-admin branch does), so a reassign
 * write that skips them would silently leave the PREVIOUS owner's
 * assigned_by/assigned_at standing next to the NEW assigned_to.
 *
 * A detachment-only reassign (`saId` not supplied) never touches
 * `assigned_to`/`assigned_by`/`assigned_at`. A target employee with no
 * login (`assignedTo === null`) also never touches any of the three — see
 * `ReassignTarget.assignedTo`.
 */
export function buildReassignPatch(target: ReassignTarget): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (target.detachmentId !== undefined) patch.detachment_id = target.detachmentId
  if (target.saId !== undefined) {
    patch.sa_id = target.saId
    if (target.assignedTo) {
      patch.assigned_to = target.assignedTo
      if (target.assignedBy !== undefined) patch.assigned_by = target.assignedBy
      if (target.assignedAt !== undefined) patch.assigned_at = target.assignedAt
    }
  }
  return patch
}
