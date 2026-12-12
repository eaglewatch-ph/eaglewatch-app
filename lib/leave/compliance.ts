// lib/leave/compliance.ts
//
// Pure helpers for Request Back-to-Duty (RBTD) compliance math. Used by the
// supervisor form, the admin review screen, and downstream reports. No DB
// dependencies — fully unit-tested.

export type CompliantLeaveType = 'sick' | 'emergency' | 'paternity' | 'maternity'

export type RbtdViolationInput = {
  textedSupv: boolean
  calledSupv: boolean
  thirdDayActualCount: number
  leaveDurationDays: number
  /** Accepts any string for ergonomics — the helper only acts on SL/EL.
   *  Anything not in CompliantLeaveType is treated as "not compliance-relevant". */
  leaveType: string | null | undefined
  proofPresented: boolean
}

/** SL/EL only: 1 third-day update required per full 3 days of leave.
 *  Under 3 days = 0. Pat/Mat callers are expected to skip this check. */
export function requiredThirdDayUpdates(durationDays: number): number {
  if (durationDays < 3) return 0
  return Math.floor(durationDays / 3)
}

/** RBTD Tab 2 (Initial / Policy Screening) is only mandatory for these four
 *  leave types. For everything else the supervisor may leave it blank.
 *
 *  Note: for Pat/Mat the screening still applies (text/call/proof criteria
 *  matter — supervisor still must verify the guard notified them), but the
 *  3rd-day-update sub-rule inside countRbtdViolations is skipped because
 *  Pat/Mat leaves are scheduled in advance and don't require ongoing check-ins. */
export function isComplianceScreeningRequired(
  leaveType: string | null | undefined,
): boolean {
  return (
    leaveType === 'sick' ||
    leaveType === 'emergency' ||
    leaveType === 'paternity' ||
    leaveType === 'maternity'
  )
}

/** Map a guard_movement_reports.movement_type to a CompliantLeaveType (or
 *  'other'). Centralised here so the parent form + Tab 2 + Tab 3 + payload
 *  builder all use the same mapping. */
export function mapLeaveTypeForCompliance(
  movementType: string | null | undefined,
): CompliantLeaveType | 'other' {
  switch (movementType) {
    case 'on_sick_leave':      return 'sick'
    case 'on_emergency_leave': return 'emergency'
    case 'on_paternity_leave': return 'paternity'
    case 'on_maternity_leave': return 'maternity'
    default:                   return 'other'
  }
}

/** Four criteria, each missing one = 1 violation. Cap at 4.
 *  - Missing text → 1
 *  - Missing call → 1
 *  - 3rd-day actual < required → 1 (SL/EL only; ANY shortfall = 1, not per-update)
 *  - No proof presented → 1
 */
export function countRbtdViolations(input: RbtdViolationInput): number {
  let count = 0
  if (!input.textedSupv) count++
  if (!input.calledSupv) count++

  if (input.leaveType === 'sick' || input.leaveType === 'emergency') {
    const required = requiredThirdDayUpdates(input.leaveDurationDays)
    if (required > 0 && input.thirdDayActualCount < required) count++
  }

  if (!input.proofPresented) count++
  return count
}
