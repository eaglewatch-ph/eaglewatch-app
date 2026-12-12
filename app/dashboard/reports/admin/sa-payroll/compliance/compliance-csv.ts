// app/dashboard/reports/admin/sa-payroll/compliance/compliance-csv.ts
//
// The Compliance CSV: row type + column defs. PLAIN and CLIENT-IMPORTED (ComplianceMatrix hands the columns to
// ListExportMenu, whose `field` functions never cross the server→client boundary). Its only imports are type-only or
// client-safe (formatPhtDateTime) — NO `server-only`, nothing that reaches the scan. The server maps the on-screen
// view into ComplianceCsvRow (toComplianceCsvRows in compliance-load.ts) and returns plain data; every cell is escaped
// by lib/dashboard/csv-export → escapeCsvCell.

import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { ObligationStatus } from '@/lib/sa-payroll/obligations'

export type ComplianceCsvRow = {
  saName: string
  /** period_code */
  period: string
  periodStart: string
  periodEnd: string
  status: ObligationStatus | 'pre-data'
  /** '' for statuses that are not owed; 'unknown' when the scan did not answer for that cell. */
  openDuties: number | 'unknown' | ''
  onDutyNow: 'yes' | ''
  /** `payroll_periods.dmc_submission_date`, '' when the period carries none. */
  deadline: string
  /** Whole PHT days past the deadline (positive); '' when the cell is not overdue. */
  daysOverdue: number | ''
  /** '' | ISO instant of the last refused Submit. */
  lastRefusedSubmit: string
  /** Open duties counted at that refusal; '' when unknown or no refusal. */
  refusedOpenCount: number | ''
  /** false = the refusal read failed or no admin client: the cell says "Refusals unknown", never blank. */
  refusalsKnown: boolean
  /** '' | ISO instant of the last "unsubmitted" reminder. */
  lastReminder: string
  /** false = the reminder (or twin-id) read failed: the cell says "Unknown", never "never reminded". */
  remindersKnown: boolean
  /** Whole PHT days since the SA's last sound-off; '' = none on record; 'unknown' = the read failed. */
  daysSinceLastSoundoff: number | '' | 'unknown'
  /** Waiting SA correction requests whose target falls in this cell's period (0 = none); 'unknown' = the read failed or no admin client. */
  correctionRequestsWaiting: number | 'unknown'
}

function lastRefusedText(r: ComplianceCsvRow): string {
  if (!r.lastRefusedSubmit) return r.refusalsKnown ? '' : 'Refusals unknown'
  const when = formatPhtDateTime(r.lastRefusedSubmit, 'medium')
  return r.refusedOpenCount === '' ? when : `${when} (${r.refusedOpenCount} open)`
}

export const COMPLIANCE_CSV_COLUMNS: ColumnDef<ComplianceCsvRow>[] = [
  { label: 'Security Assistant', field: 'saName' },
  { label: 'Period', field: 'period' },
  { label: 'Period start', field: 'periodStart' },
  { label: 'Period end', field: 'periodEnd' },
  { label: 'Status', field: 'status' },
  { label: 'Open duties', field: 'openDuties' },
  { label: 'On duty now', field: 'onDutyNow' },
  { label: 'DMC deadline', field: 'deadline' },
  { label: 'Days overdue', field: 'daysOverdue' },
  { label: 'Last refused Submit', field: lastRefusedText },
  { label: 'Last reminder', field: (r) => (r.lastReminder ? formatPhtDateTime(r.lastReminder, 'medium') : r.remindersKnown ? '' : 'Unknown') },
  { label: 'Days since last sound-off', field: 'daysSinceLastSoundoff' },
  { label: 'Correction requests waiting', field: 'correctionRequestsWaiting' },
]
