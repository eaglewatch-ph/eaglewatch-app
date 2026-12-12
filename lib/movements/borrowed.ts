// Pure helpers for the Borrowed-loan lifecycle (Spec B B2). No React/Supabase —
// safe to import from both server and client components.
//
// A loan row carries `expected_return` (date; the LAST day on loan) and
// `returned_at` (timestamptz; null while active). Derived state:
//   active   = not returned and today <= expected_return
//   overdue  = not returned and today  > expected_return (the window between the
//              date passing and the nightly auto-return cron; also a tripwire if
//              the cron ever fails)
//   returned = returned_at set
//
// All date math anchors at noon UTC so the calendar-day difference is stable
// across timezones (CLAUDE.md #5). Callers pass `todayYmd` = todayPHT().

import { isPermanentOutStatus } from '@/lib/employee-statuses'

/**
 * Should a RETURNED loan offer "Review placement" (#1907)? The loan is closed, but the guard may never have been moved back: the nightly
 * job and Return now stamp the loan without moving a guard who is on leave, has other open loans or was moved by an order meanwhile.
 * Whether a return moved the guard is stored since 20261125120000: `return_status_audit_id` names the status-history row the return wrote,
 * so a loan WITH a link was restored by its own return and offers the shortcut only when the guard has no detachment now (the store-closed
 * unassign path links the flip but leaves the guard unplaced). A loan WITHOUT a link is a stamp-only return (or one from before the link,
 * which is not derivable), so it falls back to where the guard is NOW: still `borrowed`, or not at the loan's prior detachment (the
 * shortcut is only a link, and the Assignment Order form makes the admin choose). Never for an unreturned loan, a guard whose state is
 * unknown, or a guard who has permanently left (no Assignment Order can be filed).
 */
export function needsPlacementReview(
  loan: { returned_at: string | null; prior_detachment_id: string | null; return_status_audit_id: number | string | null },
  guard: { status: string | null; detachmentId: string | null } | undefined,
): boolean {
  if (!loan.returned_at || !guard || isPermanentOutStatus(guard.status)) return false
  if (loan.return_status_audit_id != null) return !guard.detachmentId
  if (guard.status === 'borrowed') return true
  return !!loan.prior_detachment_id && guard.detachmentId !== loan.prior_detachment_id
}

export type BorrowedRowLite = { returned_at: string | null; expected_return: string | null }
export type BorrowedDerivedState = 'active' | 'overdue' | 'returned'

/** Whole calendar days from `fromYmd` to `toYmd` (positive when toYmd is later). */
function dayDiff(fromYmd: string, toYmd: string): number {
  const a = new Date(fromYmd + 'T12:00:00Z').getTime()
  const b = new Date(toYmd + 'T12:00:00Z').getTime()
  return Math.round((b - a) / 86_400_000)
}

export function deriveBorrowedState(row: BorrowedRowLite, todayYmd: string): BorrowedDerivedState {
  if (row.returned_at) return 'returned'
  if (row.expected_return && dayDiff(row.expected_return, todayYmd) > 0) return 'overdue'
  return 'active'
}

export function isLoanOverdue(row: BorrowedRowLite, todayYmd: string): boolean {
  return !row.returned_at && !!row.expected_return && dayDiff(row.expected_return, todayYmd) > 0
}

/** Visual urgency bucket for the countdown badge (drives color, not data).
 *  returned → neutral/gray; overdue → red; soon (last day or 1 day left) →
 *  amber; else normal. Keyed off the same date math as deriveBorrowedState. */
export function borrowedUrgency(row: BorrowedRowLite, todayYmd: string): 'returned' | 'overdue' | 'soon' | 'normal' {
  if (row.returned_at) return 'returned'
  if (!row.expected_return) return 'normal'
  const d = dayDiff(todayYmd, row.expected_return) // days from today to the return date
  if (d < 0) return 'overdue'
  if (d <= 1) return 'soon' // today (last day) or 1 day left
  return 'normal'
}

/** Short countdown label for the Borrowed tab / pills. */
export function returnCountdownLabel(row: BorrowedRowLite, todayYmd: string): string {
  if (row.returned_at) return 'Returned'
  if (!row.expected_return) return '—'
  const d = dayDiff(todayYmd, row.expected_return) // days from today to the return date
  if (d > 1) return `${d} days left`
  if (d === 1) return '1 day left'
  if (d === 0) return 'Last day'
  return `Overdue ${Math.abs(d)}d`
}

/** The Out Guards header line pointing at overdue borrowed loans. Null for zero (never "0 … overdue"); the link keeps the
 *  detachment filter so the Borrowed tab opens on the same site. */
export function borrowedOverdueNotice(count: number, det: string | null): { text: string; href: string } | null {
  if (count <= 0) return null
  return {
    text: `${count} borrowed ${count === 1 ? 'guard' : 'guards'} overdue →`,
    href: `/dashboard/admin/deployment/guard-movement/borrowed?filter=overdue${det ? `&det=${encodeURIComponent(det)}` : ''}`,
  }
}
