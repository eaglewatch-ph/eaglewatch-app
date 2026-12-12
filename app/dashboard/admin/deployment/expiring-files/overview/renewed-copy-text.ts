// app/dashboard/admin/deployment/expiring-files/overview/renewed-copy-text.ts
//
// Plain-text vocabulary of the "Renewed guards" Copy column, its export and the scan note under View. Pure (no server or client imports),
// shared by RenewedSection, the CSV export and the tests. One state per row, no badges; "promise" never appears (owner wording: due date).
import { formatShortDatePHT } from '@/lib/datetime/pht'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { hasHardCopy } from './renewed-sort'

/** The slice of a doc201_copy_status row the Copy text reads (CopyStatusRow satisfies it). */
export type RenewedCopyTextFields = Pick<CopyStatusRow,
  'hard_receipt_id' | 'hard_received_on' | 'possession' | 'collected_by_name' | 'deadline' | 'due_date'>

export const NO_HARD_COPY = 'No hard copy'
export const PAST_DUE_DATE = 'Past due date'

/**
 * The paper original, as ONE state in this precedence:
 *   Received <date>  ->  With <supervisor> (+ " · due <date>", or " · past due date" when late)  ->  Past due date (<date>)
 *   ->  Due <date>  ->  No hard copy.
 */
export function renewedCopyText(row: RenewedCopyTextFields): string {
  if (hasHardCopy(row)) {
    return row.hard_received_on ? `Received ${formatShortDatePHT(row.hard_received_on)}` : 'Received'
  }
  if (row.possession === 'with_supervisor') {
    const who = row.collected_by_name?.trim() || 'supervisor'
    if (row.deadline === 'overdue') return `With ${who} · past due date`
    return row.deadline === 'due' && row.due_date ? `With ${who} · due ${formatShortDatePHT(row.due_date)}` : `With ${who}`
  }
  if (row.deadline === 'overdue') return row.due_date ? `${PAST_DUE_DATE} (${formatShortDatePHT(row.due_date)})` : PAST_DUE_DATE
  if (row.deadline === 'due' && row.due_date) return `Due ${formatShortDatePHT(row.due_date)}`
  return NO_HARD_COPY
}

/** Tone of the Copy text: amber/red when the paper original still owes HR something. */
export function renewedCopyTone(row: RenewedCopyTextFields): 'ok' | 'warn' | 'bad' {
  if (hasHardCopy(row)) return 'ok'
  if (row.deadline === 'overdue') return 'bad'
  return 'warn'
}

/**
 * The muted note under View when the CURRENT record's scan is not current (the old Soft badge, kept beside the scan it describes).
 * null = nothing to say (a current scan, a scan awaiting approval, or no copy information at all).
 */
export function renewedCurrentScanNote(row: Pick<CopyStatusRow, 'soft_state'> | null | undefined): string | null {
  switch (row?.soft_state) {
    case 'old': return 'Current scan: old'
    case 'unverified': return 'Current scan: unverified'
    case 'none': return 'No current scan'
    default: return null
  }
}
