// lib/employees/bulk-movements.ts
//
// Pure model for the employee masterlist's restricted, movement-coupled bulk
// action (PR-B2). The allowlist, legality matrix, and per-type field
// requirements live here so the dialog (client) and the server action + RPC
// (server) share one source of truth. No React / Supabase imports.
import {
  EMPLOYEE_ASSIGNABLE_STATUSES,
  EMPLOYEE_INACTIVE_STATUSES,
} from '@/lib/employee-statuses'

/** Hard cap on rows per bulk apply (movement-coupled => heavier than a plain
 *  status flip). Enforced in the dialog, the server action, AND the RPC. */
export const BULK_MOVEMENT_CAP = 200

/** Fixed replies for a failed bulk apply / undo RPC (house rule h34): the database's own text (including the 55000 "changed during the
 *  call" refusal) never reaches the screen; the server logs the SQLSTATE instead. "Reload" covers the 55000 case (a guard or movement
 *  changed mid-call, nothing was written) and any other failure alike. */
export const BULK_APPLY_FAILED_MESSAGE = "Couldn't apply the movement — a guard may have changed while you were working. Reload the page and try again."
/** The misfiled-guards apply fans out one RPC per target store and reports a failed group as { ok: true } with each of its guards in skipped[]
 *  carrying BULK_APPLY_FAILED_MESSAGE (partial successes stay in the same result). True when any group failed that way. */
export function hasFailedApplyGroup(result: { skipped?: ReadonlyArray<{ reason: string }> }): boolean {
  return result.skipped?.some((s) => s.reason === BULK_APPLY_FAILED_MESSAGE) ?? false
}
export const BULK_UNDO_FAILED_MESSAGE = "Couldn't undo the movement — a guard may have changed while you were working. Reload the page and try again."
/** SQLSTATE 55P03 (lock timeout) out of the bulk apply / undo RPC: another change is holding one of the stores in the batch, the call waited its bounded
 *  5 s and rolled the WHOLE batch back (nothing applied, nothing undone). Fixed text, no reload needed: the page is unchanged. */
export const BULK_APPLY_BUSY_MESSAGE = "A store in this batch is being updated by someone else right now. Nothing was applied — try again in a moment."
export const BULK_UNDO_BUSY_MESSAGE = "A store in this batch is being updated by someone else right now. Nothing was undone — try again in a moment."
/** The fixed reply for a failed bulk RPC: 55P03 -> "busy, try again", anything else (incl. 55000 "changed during the call") -> the reload text. */
export function bulkRpcFailureMessage(kind: 'apply' | 'undo', code: string | null | undefined): string {
  if (code === '55P03') return kind === 'apply' ? BULK_APPLY_BUSY_MESSAGE : BULK_UNDO_BUSY_MESSAGE
  return kind === 'apply' ? BULK_APPLY_FAILED_MESSAGE : BULK_UNDO_FAILED_MESSAGE
}

/** One row of `bulk_undo_guard_movement_rows` (one per movement id, in array order). */
export type UndoRow = {
  o_movement_id: string
  o_undone: boolean
  o_skip_reason: string | null
  o_unassigned: boolean | null
  o_closed_store_id: string | null
  /** The movement's guard (R1-F2): the movement row is deleted by the undo, so this is the only place the guard id survives. */
  o_guard_id?: string | null
}

/** The skip reasons folded into `keptMovedOn` that carry their own sentence (everything but `guard_moved`). */
export const SPECIFIC_KEPT_REASONS = ['prior_store_missing', 'episode_unproven', 'provenance_unverified', 'linked_request'] as const
export type SpecificKeptReason = (typeof SPECIFIC_KEPT_REASONS)[number]

/** One guard whose undo was skipped, with the reason, so the toast can say which guard needs which action (#251). `name` is null when it could not be looked up. */
export type UndoKeptGuard = { guardId: string | null; name: string | null; reason: 'guard_moved' | SpecificKeptReason }
/** How many skipped guards the outcome names (the rest are only counted in `keptMovedOn`): the server looks up and returns this many names, the toast shows them. */
export const UNDO_KEPT_GUARDS_CAP = 5

/** What an undo server action returns. `keptClosed` is present only when some rows were refused because the old store has closed: its
 *  `token` (same {movementIds, episodeIds} shape as the apply token, for ONLY those rows) is what the "Undo without a store" confirm sends back. */
export type BulkUndoOutcome = {
  ok: boolean
  error?: string
  undone?: number
  keptClosed?: { token: string; count: number }
  /** Rows left as they are because the person's security licence is expired / missing and the undo cannot be proven (rev 5, F2: nothing was
   *  written for them, the batch did not abort). `token` (same shape) is what an "Undo with a reason" confirm sends back for ONLY those rows. */
  licenceBlocked?: { token: string; count: number }
  /** Rows left as they are because the guard has moved on since the movement was applied, the movement was edited since, or a newer live movement of
   *  the guard exists (#1752: nothing was written for them; no retry token, they can only be undone one at a time). */
  keptMovedOn?: number
  /** Of `keptMovedOn`, the rows whose skip reason is NOT the generic `guard_moved`, counted per reason (#213): the single undo refuses these too, so
   *  the toast must not tell the user to "undo them one at a time". Absent when every kept row is a plain `guard_moved`. */
  keptReasons?: Partial<Record<SpecificKeptReason, number>>
  /** The first UNDO_KEPT_GUARDS_CAP of the `keptMovedOn` rows, each with its guard and its own reason (#251); `keptMovedOn` stays the full count. */
  keptGuards?: UndoKeptGuard[]
  /** Rows the confirm path undid WITHOUT a store (the guard now has no store and needs a new one). */
  unassigned?: number
}

/** Pure summary of the rows API's answer. `undone` counts o_undone rows, `kept` the store_closed rows left untouched (flag off), and
 *  `unassigned` the rows undone without a store (flag on). Episode ids stay paired with their movement by the INPUT arrays. */
export function summarizeUndoRows(
  rows: readonly UndoRow[],
  movementIds: readonly string[],
  episodeIds: readonly (string | null)[],
): {
  undone: number
  keptClosed: { movementIds: string[]; episodeIds: (string | null)[] }
  licenceBlocked: { movementIds: string[]; episodeIds: (string | null)[] }
  /** Movement ids skipped as `guard_moved` (#1752); never counted as undone, never retried in bulk. */
  keptMovedOn: string[]
  /** Per-reason counts of the keptMovedOn rows other than `guard_moved` (#213). */
  keptReasons: Partial<Record<SpecificKeptReason, number>>
  /** The same rows as keptMovedOn with their guard id and reason (#251). */
  keptRows: { movementId: string; guardId: string | null; reason: UndoKeptGuard['reason'] }[]
  unassigned: { movementId: string; closedStoreId: string | null; guardId: string | null }[]
} {
  const episodeOf = new Map<string, string | null>()
  movementIds.forEach((id, i) => episodeOf.set(id, episodeIds[i] ?? null))
  const keptClosed = { movementIds: [] as string[], episodeIds: [] as (string | null)[] }
  const licenceBlocked = { movementIds: [] as string[], episodeIds: [] as (string | null)[] }
  const keptMovedOn: string[] = []
  const keptReasons: Partial<Record<SpecificKeptReason, number>> = {}
  const keptRows: { movementId: string; guardId: string | null; reason: UndoKeptGuard['reason'] }[] = []
  const unassigned: { movementId: string; closedStoreId: string | null; guardId: string | null }[] = []
  let undone = 0
  for (const r of rows) {
    if (r.o_undone) {
      undone += 1
      if (r.o_unassigned) unassigned.push({ movementId: r.o_movement_id, closedStoreId: r.o_closed_store_id ?? null, guardId: r.o_guard_id ?? null })
    } else if (r.o_skip_reason === 'store_closed') {
      keptClosed.movementIds.push(r.o_movement_id)
      keptClosed.episodeIds.push(episodeOf.get(r.o_movement_id) ?? null)
    } else if (r.o_skip_reason === 'licence_blocked') {
      // Never counted as undone: nothing was written for the row (a blocked person whose undo the provenance ledger cannot prove).
      licenceBlocked.movementIds.push(r.o_movement_id)
      licenceBlocked.episodeIds.push(episodeOf.get(r.o_movement_id) ?? null)
    } else if (r.o_skip_reason === 'guard_moved' || r.o_skip_reason === 'prior_store_missing' || r.o_skip_reason === 'episode_unproven' || r.o_skip_reason === 'provenance_unverified' || r.o_skip_reason === 'linked_request') {
      // The guard moved on (or the record was edited, or a newer movement follows), or the database could not PROVE the undo (#2900 PR 3: the prior store, the exit's episode, a held report, a completed back-to-duty request that links to the order): nothing was written for the row.
      keptMovedOn.push(r.o_movement_id)
      keptRows.push({ movementId: r.o_movement_id, guardId: r.o_guard_id ?? null, reason: r.o_skip_reason })
      if (r.o_skip_reason !== 'guard_moved') keptReasons[r.o_skip_reason] = (keptReasons[r.o_skip_reason] ?? 0) + 1
    }
  }
  return { undone, keptClosed, licenceBlocked, keptMovedOn, keptReasons, keptRows, unassigned }
}

/** Toast text after an undo that skipped guards who have moved on (#1752). With some rows undone it leads with that count. `reasons` (#213)
 *  names the rows kept for a specific reason (held, prior store missing, ...): each gets its own sentence, and the generic "undo them one at a
 *  time" advice covers only the rest, since the single undo refuses the specific ones too. */
export function undoMovedOnMessage(undone: number, kept: number, reasons?: Partial<Record<SpecificKeptReason, number>>): string {
  const specific = SPECIFIC_KEPT_REASONS.flatMap((code) => {
    const n = reasons?.[code] ?? 0
    return n > 0 ? [{ code, n }] : []
  })
  const generic = kept - specific.reduce((sum, r) => sum + r.n, 0)
  const parts: string[] = []
  if (generic > 0) parts.push(`${generic} not undone: the guard has moved on or the movement was edited since — undo them one at a time`)
  for (const { code, n } of specific) {
    const sentence = describeSkipReason(code)
    parts.push(`${n} not undone: ${sentence.charAt(0).toLowerCase()}${sentence.slice(1)}`)
  }
  const skipped = parts.join('. ')
  return undone > 0 ? `${undone} undone. ${skipped}` : skipped
}

/** One line per skipped guard naming the guard and what to do (the reason's own advice), then "and N more" when `total` skipped rows exceed the listed ones (#251). */
export function undoMovedOnGuardLines(guards: readonly UndoKeptGuard[], total: number): string[] {
  const lines = guards.map((g) => `${g.name ?? 'A guard'}: ${describeSkipReason(g.reason)}`)
  if (total > guards.length) lines.push(`and ${total - guards.length} more`)
  return lines
}

/** Toast text after an undo that left some guards on the closed store. */
export function undoKeptClosedMessage(undone: number, kept: number): string {
  return `${undone} undone, ${kept} kept because the old store has closed`
}

/** What the "Undo without a store" confirm reports (R1-F4). `unassigned` is the ONLY count of guards left without a store; the rest of
 *  `undone` went back onto a store (it reopened between the first undo and the confirm); no undone row means nothing happened and the toast
 *  must not claim a success. `tone` picks the toast level. */
export function undoWithoutStoreResult(u: Pick<BulkUndoOutcome, 'undone' | 'unassigned'>): { tone: 'success' | 'info'; text: string } {
  const unassigned = u.unassigned ?? 0
  const undone = u.undone ?? 0
  const withStore = Math.max(undone - unassigned, 0)
  const guards = (n: number) => `${n} guard${n === 1 ? '' : 's'}`
  if (unassigned > 0) {
    return {
      tone: 'success',
      text: `${guards(unassigned)} restored without a store — reassign them.` + (withStore > 0 ? ` ${guards(withStore)} went back to their store.` : ''),
    }
  }
  if (withStore > 0) return { tone: 'success', text: `${guards(withStore)} undone and back on their store (it has reopened).` }
  return { tone: 'info', text: 'Nothing was undone — those guards changed since the list loaded. The list has been refreshed.' }
}

export type BulkMovementType =
  | 'resigned' | 'dismissed' | 'backout'
  | 'assignment_order'
  | 'suspended' | 'under_investigation'
  | 'on_vacation_leave' | 'on_sick_leave' | 'on_emergency_leave'
  | 'on_training_leave' | 'on_201_completion_leave'

export type BulkMovementGroupId = 'offboarding' | 'assignment' | 'discipline' | 'leave'

export type BulkMovementGroup = {
  id: BulkMovementGroupId
  label: string
  types: { value: BulkMovementType; label: string }[]
}

/** The ONLY transitions exposed in bulk (user-locked). Grouped for the picker. */
export const BULK_MOVEMENT_GROUPS: BulkMovementGroup[] = [
  { id: 'offboarding', label: 'Offboarding', types: [
    { value: 'resigned',  label: 'Resigned' },
    { value: 'dismissed', label: 'Dismissed' },
    { value: 'backout',   label: 'Back-out' },
  ] },
  { id: 'assignment', label: 'Assignment Order', types: [
    { value: 'assignment_order', label: 'Assignment Order → On Duty' },
  ] },
  { id: 'discipline', label: 'Discipline', types: [
    { value: 'suspended',           label: 'Suspended' },
    { value: 'under_investigation', label: 'Under Investigation' },
  ] },
  { id: 'leave', label: 'Leave', types: [
    { value: 'on_vacation_leave',      label: 'Vacation Leave' },
    { value: 'on_sick_leave',          label: 'Sick Leave' },
    { value: 'on_emergency_leave',     label: 'Emergency Leave' },
    { value: 'on_training_leave',      label: 'Training Leave' },
    { value: 'on_201_completion_leave', label: '201 Completion Leave' },
  ] },
]

export const BULK_MOVEMENT_TYPES: BulkMovementType[] =
  BULK_MOVEMENT_GROUPS.flatMap((g) => g.types.map((t) => t.value))

export function isBulkMovementType(t: string): t is BulkMovementType {
  return (BULK_MOVEMENT_TYPES as readonly string[]).includes(t)
}

export function labelForBulkMovement(t: BulkMovementType): string {
  for (const g of BULK_MOVEMENT_GROUPS) {
    const hit = g.types.find((x) => x.value === t)
    if (hit) return hit.label
  }
  return t
}

/** employees.status written on apply. Mirrors
 *  lib/movements/status-transitions.ts:statusForMovement for the allowlist. */
export function statusForBulkMovement(t: BulkMovementType): string {
  return t === 'assignment_order' ? 'on_duty' : t
}

// Mirror lib/movements/payload.ts:REQUIRES_END for the allowlisted types.
const REQUIRES_END_DATE = new Set<BulkMovementType>([
  'suspended', 'under_investigation',
  'on_vacation_leave', 'on_sick_leave', 'on_emergency_leave',
  'on_training_leave', 'on_201_completion_leave',
])
export function requiresEndDate(t: BulkMovementType): boolean {
  return REQUIRES_END_DATE.has(t)
}

const REQUIRES_REASON = new Set<BulkMovementType>([
  'resigned', 'dismissed', 'backout', 'suspended', 'under_investigation',
])
export function requiresReason(t: BulkMovementType): boolean {
  return REQUIRES_REASON.has(t)
}

export function requiresTargetDetachment(t: BulkMovementType): boolean {
  return t === 'assignment_order'
}

const TERMINAL = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)
const ASSIGNABLE = new Set<string>(EMPLOYEE_ASSIGNABLE_STATUSES)
// A guard goes on leave from an on/around-duty state - never from another leave,
// AWOL, discipline, or in-process (not yet started).
const LEAVE_LEGAL_FROM = new Set<string>([
  'on_duty', 'issued_assignment_order',
  'reserve', 'floating', 'quarantine', 'on_lockdown', 'no_transportation',
])

/** Is filing `type` legal for a guard currently in `currentStatus`?
 *  Terminal sources are never legal (also excluded from selection entirely). */
export function isLegalBulkTransition(currentStatus: string, type: BulkMovementType): boolean {
  if (TERMINAL.has(currentStatus)) return false
  switch (type) {
    case 'assignment_order':
      return ASSIGNABLE.has(currentStatus)
    case 'on_vacation_leave':
    case 'on_sick_leave':
    case 'on_emergency_leave':
    case 'on_training_leave':
    case 'on_201_completion_leave':
      return LEAVE_LEGAL_FROM.has(currentStatus)
    case 'suspended':
    case 'under_investigation':
      return currentStatus !== type
    case 'resigned':
    case 'dismissed':
    case 'backout':
      return true
  }
}

/** Human-readable reason copy for a skip_reason code returned by the RPC. */
export function describeSkipReason(code: string): string {
  if (code === 'terminal') return 'Already separated (terminal status)'
  if (code === 'no_detachment') return 'No current detachment — file individually'
  if (code === 'duplicate') return 'Duplicate of an existing movement'
  if (code === 'blocking_tag') return 'Has an unresolved blocking non-conforming tag'
  if (code === 'not_found') return 'Employee not found'
  if (code === 'store_closed') return 'Store has closed — pick an active detachment'
  if (code === 'licence_expired') return 'Security licence expired — file this one individually with a reason'
  if (code === 'licence_missing') return 'No licence expiry date on file — file this one individually with a reason'
  if (code === 'guard_moved') return 'The guard has moved on or the movement was edited since — undo it one at a time'
  if (code === 'prior_store_missing') return 'The store this guard came from can no longer be confirmed — reassign the guard instead'
  if (code === 'episode_unproven') return 'The exit record this undo would reopen cannot be proven — undo it one at a time'
  if (code === 'provenance_unverified') return 'Held for a super-admin check — it cannot be undone yet; a super admin can clear it under Guard Movement → Held movements'
  if (code === 'linked_request') return 'A completed back-to-duty request links to this order — cancel it one at a time so the request is reopened'
  if (code === 'licence_blocked') return "Security licence expired and the undo cannot be proven — file this one individually with a reason"
  if (code.startsWith('illegal:')) return `Not allowed from "${code.slice('illegal:'.length)}"`
  return code
}

/** Human row identity, e.g. "DELA CRUZ, J. (90003)". Name preferred; code in
 *  parens when both present; code alone when the name is missing; '' when
 *  neither is known (caller falls back to the raw id). Shared by the skip list
 *  and the post-apply "did not move" warning list. */
export function formatGuardLabel(fullName: string | null, guardCode: string | null): string {
  if (fullName) return guardCode ? `${fullName} (${guardCode})` : fullName
  return guardCode || ''
}

/** One guard the RPC reported it applied (an AO was inserted). `movementId` +
 *  `episodeClosedId` are carried through so the undo token can reverse EVERY
 *  created row — including an orphaned AO whose employee didn't actually move. */
export type AppliedMoveRow = { guardId: string; movementId: string; episodeClosedId: string | null }

/** Reason surfaced when `bulk_apply_guard_movement` reported a guard as applied
 *  but a post-apply re-read shows their `detachment_id` did NOT change — a
 *  0-row employees UPDATE (the RPC is SECURITY INVOKER, so an RLS policy can
 *  silently filter the UPDATE while the AO INSERT still succeeds), a
 *  trigger-reverted change, or the row vanishing. The AO exists but the guard
 *  is still on the old (closed/terminated) detachment: an orphaned order that
 *  must be reviewed, never reported as a silent success. */
export const MOVE_NOT_VERIFIED_REASON =
  'Assignment order was filed but the guard’s detachment did not change — verify manually'

/** Reason surfaced when `bulk_apply_guard_movement` reported a NON-assignment
 *  movement (offboarding / discipline / leave) as applied but a post-apply
 *  re-read shows the guard’s `status` did NOT change to the expected value —
 *  the same 0-row `UPDATE employees` case as {@link MOVE_NOT_VERIFIED_REASON}
 *  (SECURITY INVOKER RPC + RLS-filtered UPDATE), but on the `status` column that
 *  these types flip instead of `detachment_id`. The movement row exists but the
 *  guard is still in the old status: verify manually, never a silent success. */
export const STATUS_NOT_VERIFIED_REASON =
  'The movement was filed but the guard’s status did not change — verify manually'

/**
 * Split the guards the RPC claims it applied into those whose fresh re-read
 * value ACTUALLY landed on `targetValue` (`moved`) vs those that did not
 * (`notMoved`) — the orphaned-movement case. Field-agnostic: `currentValueById`
 * is a re-read of the ONE column the applied movement was supposed to change,
 * keyed by guard id — `detachment_id` for an assignment order, `status` for
 * every other bulk type. A guard ABSENT from the map (couldn't be re-read) is
 * treated as NOT moved (fail safe → warn). Pure so it is unit-tested; the DB
 * read lives in the caller.
 */
export function partitionAppliedMoves(
  applied: AppliedMoveRow[],
  currentValueById: Map<string, string | null>,
  targetValue: string,
): { moved: AppliedMoveRow[]; notMoved: AppliedMoveRow[] } {
  const moved: AppliedMoveRow[] = []
  const notMoved: AppliedMoveRow[] = []
  for (const r of applied) {
    if (currentValueById.has(r.guardId) && currentValueById.get(r.guardId) === targetValue) {
      moved.push(r)
    } else {
      notMoved.push(r)
    }
  }
  return { moved, notMoved }
}

/**
 * Build the move set carried in the undo token from the RPC's claimed-applied
 * rows. The token must still cover EVERY inserted movement (moved + notMoved) so
 * undo also deletes the orphaned movement rows — BUT it must NOT reverse an
 * episode that was never actually closed. For an orphaned OFFBOARDING movement,
 * the 0-row `UPDATE employees` meant the terminal transition never happened, so
 * the employment-episode close trigger never fired and the guard's episode is
 * still open — yet the RPC captured that open episode's id in `episodeClosedId`.
 * Passing it to `bulk_undo_guard_movement` would `DELETE ... WHERE exit_reason IS
 * NULL` and destroy the guard's LIVE episode. Nulling `episodeClosedId` for every
 * notMoved row makes undo skip the episode block for those rows (a harmless no-op
 * for AO / leave / discipline, which never carry an episode id); moved rows keep
 * theirs so a real offboarding undo still reopens the episode it closed. Pure.
 */
export function undoMovesForToken(
  appliedMoves: AppliedMoveRow[],
  notMoved: AppliedMoveRow[],
): AppliedMoveRow[] {
  const notMovedIds = new Set(notMoved.map((r) => r.guardId))
  return appliedMoves.map((r) =>
    notMovedIds.has(r.guardId) ? { ...r, episodeClosedId: null } : r,
  )
}
