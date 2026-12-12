// lib/doc201/license-history.ts
//
// The WORDING and shape rules for the licence history block on the employee 201 Documents tab (doc201_license_changes). Pure: no
// React, no Supabase, safe in a server or client component. Dates are rendered by the component with PhtDate / PhtDateTime.

/** The fixed texts (h34: a failed read says this, never an exception text). */
export const LICENSE_HISTORY_EMPTY = 'No licence changes recorded yet.'
export const LICENSE_HISTORY_UNAVAILABLE = 'Licence history unavailable'

/** doc201_license_changes.writer -> the "How" column. 'other' = a change that did not come through a 201 writer path. */
export const LICENSE_WRITER_LABELS: Record<string, string> = {
  apply_renewal: 'Renewal approved',
  manual_record_write: '201 record edited',
  manual_license_write: 'Licence date edited',
  import: 'Excel import',
  other: 'Changed without the 201 screens',
  ledger_backfill: 'On file when tracking started',
  ledger_write: 'Changed (screen not recorded)',
}

const UNKNOWN_WRITER = LICENSE_WRITER_LABELS.ledger_write

/** A writer code this build does not know (a newer writer) reads as an unrecorded source, never as the raw code. */
export const licenseWriterLabel = (writer: string): string => LICENSE_WRITER_LABELS[writer] ?? UNKNOWN_WRITER

export type LicenseChange =
  | { kind: 'changed'; from: string; to: string }
  | { kind: 'set'; to: string }
  | { kind: 'cleared' }
  | { kind: 'none' }

/** The "Change" column: "<old> → <new>", "set to <new>" (no old value: first licence, or a copied ledger row), or "cleared". */
export function licenseChange(oldExpiry: string | null, newExpiry: string | null): LicenseChange {
  if (newExpiry) return oldExpiry ? { kind: 'changed', from: oldExpiry, to: newExpiry } : { kind: 'set', to: newExpiry }
  return oldExpiry ? { kind: 'cleared' } : { kind: 'none' }
}

export const licenseHistoryTitle = (count: number): string => (count > 0 ? `Licence history (${count})` : 'Licence history')
