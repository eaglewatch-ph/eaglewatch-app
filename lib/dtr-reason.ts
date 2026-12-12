// Reason code constants for DMC cell + sound-off edits. Kept in its own
// file (no server-only imports) so it can be used from client components
// without dragging next/headers into the browser bundle.

export const REASON_CODES = [
  'no_soundoff_submitted',
  'incorrect_soundoff_data',
  'schedule_change',
  'absence_no_show',
  'duplicate_or_system_error',
  'other',
] as const

export type ReasonCode = (typeof REASON_CODES)[number]

export const REASON_LABELS: Record<ReasonCode, string> = {
  no_soundoff_submitted:    'No sound-off submitted',
  incorrect_soundoff_data:  'Incorrect sound-off data (wrong time, store, or shift)',
  schedule_change:          'Schedule / assignment change (reassignment, coverage, swap)',
  absence_no_show:          'Absence / no-show',
  duplicate_or_system_error:'Duplicate or system error',
  other:                    'Other (specify below)',
}
