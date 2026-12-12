// The ONE rule for "this SA payroll DMC can no longer be edited". Used by the SA
// payroll page (greys the grid) and by saveCellOverride (refuses server-side), so
// the screen and the server cannot drift.
//
// Locked = approved, or pending AND submitted (waiting for review). A draft
// (pending, never submitted) and a denied DMC stay editable. The SA can withdraw
// their own pending submission (withdrawPayrollSubmission) to edit again;
// approved records stay frozen.

export type DmcLockState = { review_status?: string | null; submitted_at?: string | null }

export function isDmcLocked(row: DmcLockState | null | undefined): boolean {
  if (!row) return false
  return row.review_status === 'approved' || (row.review_status === 'pending' && !!row.submitted_at)
}

export const DMC_APPROVED_LOCK_MESSAGE = "This payroll is approved and can't be changed."
export const DMC_SUBMITTED_LOCK_MESSAGE = 'This payroll is submitted — withdraw it to make changes.'

/** null when the DMC is editable. */
export function dmcLockedMessage(row: DmcLockState | null | undefined): string | null {
  if (!isDmcLocked(row)) return null
  return row!.review_status === 'approved' ? DMC_APPROVED_LOCK_MESSAGE : DMC_SUBMITTED_LOCK_MESSAGE
}
