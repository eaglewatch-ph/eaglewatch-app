// app/dashboard/reports/admin/sa-payroll/open-duties/open-duties-csv.ts
//
// The Open duties CSV: row type + column defs. PLAIN and CLIENT-IMPORTED (OpenDutiesClient hands the columns to
// ListExportMenu, whose `field` functions never cross the server→client boundary). Its only imports are type-only
// or client-safe (formatPhtDateTime, open-duty-shared) — NO `server-only`, nothing that reaches the scan.
// The server maps view rows into OpenDutyCsvRow (toOpenDutyCsvRows in open-duty-view.ts) and returns plain data;
// every cell is escaped by lib/dashboard/csv-export → escapeCsvCell.

import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { OPEN_DUTY_KIND_LABEL, type OpenDutyKind } from '@/lib/sa-payroll/open-duty-shared'

export type OpenDutyCsvRow = {
  saName: string
  /** Period codes the duty falls in, "; "-joined. */
  periods: string
  kind: OpenDutyKind
  /** The sound-off instant (ISO); the column renders it in PHT. */
  at: string
  workDate: string
  ageHours: number
  /** DMC status per period, "; "-joined in the same order as `periods`. */
  periodStatus: string
  soundoffPath: string
  likelyPartner: string
  /** PHT date (YYYY-MM-DD) a correction request for this sound-off was filed and is still waiting; '' = none waiting; 'unknown' = the read failed. */
  fixRequested: string
}

export const OPEN_DUTY_CSV_COLUMNS: ColumnDef<OpenDutyCsvRow>[] = [
  { label: 'Security Assistant', field: 'saName' },
  { label: 'Period(s)', field: 'periods' },
  { label: 'Problem', field: (r) => OPEN_DUTY_KIND_LABEL[r.kind] },
  { label: 'Time (PHT)', field: (r) => formatPhtDateTime(r.at, 'medium') },
  { label: 'Work date', field: 'workDate' },
  { label: 'Age (hours)', field: 'ageHours' },
  { label: 'Period status', field: 'periodStatus' },
  { label: 'Sound-off', field: 'soundoffPath' },
  { label: 'Likely late End / its Start', field: 'likelyPartner' },
  { label: 'Fix requested', field: 'fixRequested' },
]
