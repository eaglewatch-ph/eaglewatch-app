// lib/quick-file/available-types.ts
// Pure helpers — which movement/request types a given audience may file, and
// which types may be filed against a permanently-out (terminal) guard record.
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'
import { STATUS_LABELS } from '@/lib/employees'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import type { EmployeeStatus } from '@/types/master-lists'

export type Audience = 'admin' | 'supervisor'
export type TypeOption = { value: string; label: string }

// Not manually filable from any quick-file surface (auto-derived sweep status).
export const NON_FILABLE_MOVEMENT_TYPES = new Set(['awol_unverified'])

// The movement types a SUPERVISOR may file directly (allow-list). Mirrors the
// pre-unification supervisor roster menu (constants.ts `optionsFor` minus
// `SUPERVISOR_HIDDEN` and minus the request-virtual keys, which are now the
// Request tab). Everything NOT in this set is admin-only — notably the AO
// family (assignment_order/for_interview/for_ojt), enrollment (new_guard),
// terminal HR states (resigned/dismissed/deceased/awol_permanent), suspension,
// the AWOL lifecycle past confirmation, and on_vacation_leave (supervisors go
// through the VL *request* workflow, not a direct movement). An allow-list is
// used deliberately: this is a permission boundary, and the server enforces it
// too (see `canSupervisorFileMovement` + lib/movements/submit.ts).
export const SUPERVISOR_FILABLE_MOVEMENT_TYPES = new Set([
  'on_sick_leave',
  'on_emergency_leave',
  'on_educational_leave',
  'on_paternity_leave',
  'on_maternity_leave',
  'on_201_completion_leave',
  'on_training_leave',
  'under_investigation',
  'awol_confirmed',
  'on_duty_borrowed',
  'request_back_to_duty',
  'backout',
])

/** Server-safe guard: may a supervisor file this movement type directly? */
export function canSupervisorFileMovement(movementType: string): boolean {
  return SUPERVISOR_FILABLE_MOVEMENT_TYPES.has(movementType)
}

// ── Terminal-status guard rule ──────────────────────────────────────────────
// A guard whose `employees.status` is one of EMPLOYEE_INACTIVE_STATUSES
// (`dismissed/backout/resigned/awol_permanent/deceased`) is PERMANENTLY OUT.
// Owner decision (2026-08-12): a returning guard is re-enrolled as a NEW guard
// with a NEW guard code, so the old terminal record must never go operational
// again. That puts `assignment_order` in the BLOCKED column too — re-enrol
// first, then file the AO against the new (non-terminal) record.
//
// This is an ALLOW-list on purpose: deny-by-default means a movement type added
// later is blocked against terminal records until someone makes an explicit
// call (the unit test asserts the two sets partition MOVEMENT_LABEL, so adding
// a type fails the suite rather than silently picking a side).
//
// Terminal → terminal stays ALLOWED deliberately: re-recording or correcting an
// exit, or marking a resigned guard deceased, are real admin corrections
// (7 such rows exist). `dismissed → for_interview` is a real re-enrolment
// pattern too (seen on a real record).
export const TERMINAL_FILABLE_MOVEMENT_TYPES = new Set([
  // Exit corrections — re-record or amend how the guard left.
  'resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent',
  // Re-enrolment — the only route back for a returning guard.
  'new_guard', 'for_interview', 'for_ojt',
])

/**
 * Server-safe guard: is `movementType` blocked because the guard's record is
 * terminal? False for every non-terminal status (the common case), so callers
 * can invoke it unconditionally.
 */
export function isMovementBlockedForTerminalGuard(
  movementType: string,
  guardStatus: string | null | undefined,
): boolean {
  if (!isPermanentOutStatus(guardStatus)) return false
  return !TERMINAL_FILABLE_MOVEMENT_TYPES.has(movementType)
}

/** User-facing message for a blocked filing. Shared by every caller so the
 *  server action, the importer, and any future surface word it identically. */
export function terminalGuardBlockMessage(
  movementType: string,
  guardStatus: string | null | undefined,
): string {
  const move = MOVEMENT_LABEL[movementType] ?? movementType
  const status = guardStatus
    ? (STATUS_LABELS[guardStatus as EmployeeStatus] ?? guardStatus)
    : 'permanently out'
  return `Cannot file ${move}: this guard's record is ${status} (permanently out). A returning guard must be re-enrolled as a new guard with a new guard code first — file New Guard / For Interview / For OJT against them, then file this movement on the new record.`
}

// The movement type each guard-request type turns into when the cron
// materializes it on `start_date`. Mirrors the CASE in
// `materialize_one_request()` (migration
// 20260812170000_block_materialize_for_terminal_guards.sql) — keep the two in
// sync. Typed as an exhaustive Record so adding a `RequestType` is a compile
// error here rather than a silent gap.
export const REQUEST_TYPE_TO_MOVEMENT_TYPE: Record<RequestType, string> = {
  vacation_leave: 'on_vacation_leave',
  swap_day_off: 'swap_day_off',
  consecutive_day_off: 'consecutive_day_off',
  transfer: 'assignment_order',
}

/**
 * Server-safe guard: is this REQUEST blocked because the subject guard's record
 * is terminal? A request is only ever worth filing/approving if the movement it
 * will eventually become is filable — so this defers to the movement rule
 * rather than keeping a second list.
 *
 * All four request types currently map to BLOCKED movement types, which is what
 * lets the SQL side state the rule as a flat "no request type materializes
 * against a terminal record". The unit test asserts that, so a future request
 * type mapping to an ALLOWED movement type fails the suite and sends whoever
 * added it back to the migration.
 */
export function isRequestBlockedForTerminalGuard(
  requestType: RequestType,
  guardStatus: string | null | undefined,
): boolean {
  return isMovementBlockedForTerminalGuard(
    REQUEST_TYPE_TO_MOVEMENT_TYPE[requestType],
    guardStatus,
  )
}

/** User-facing message for a blocked request. Worded to read correctly at all
 *  three surfaces that use it (filing, approval, materialize-now). */
export function terminalGuardRequestBlockMessage(
  requestType: RequestType,
  guardStatus: string | null | undefined,
): string {
  const label = REQUEST_TYPE_LABEL[requestType] ?? requestType
  const status = guardStatus
    ? (STATUS_LABELS[guardStatus as EmployeeStatus] ?? guardStatus)
    : 'permanently out'
  return `This guard's record is ${status} (permanently out), so a ${label} request cannot be filed or materialized against it. A returning guard must be re-enrolled as a new guard with a new guard code first.`
}

export function availableMovementTypes(audience: Audience): TypeOption[] {
  return Object.entries(MOVEMENT_LABEL)
    .filter(([v]) => !NON_FILABLE_MOVEMENT_TYPES.has(v))
    .filter(([v]) => audience === 'admin' || SUPERVISOR_FILABLE_MOVEMENT_TYPES.has(v))
    .map(([value, label]) => ({ value, label }))
}

const REQUEST_TYPES: TypeOption[] = [
  { value: 'vacation_leave', label: REQUEST_TYPE_LABEL.vacation_leave },
  { value: 'swap_day_off', label: REQUEST_TYPE_LABEL.swap_day_off },
  { value: 'consecutive_day_off', label: REQUEST_TYPE_LABEL.consecutive_day_off },
  { value: 'transfer', label: REQUEST_TYPE_LABEL.transfer },
]

// Both audiences may file the same four; the server enforces scope.
export function availableRequestTypes(_audience: Audience): TypeOption[] {
  return REQUEST_TYPES
}
