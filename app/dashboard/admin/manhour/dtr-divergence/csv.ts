// CSV shape + row mapping for the DTR ↔ Sound-off divergence report. Shared by
// the page (column defs + display labels) and the on-demand export action
// (row mapping) so the two never drift. No server-only deps → safe to import
// from both the server component and the 'use server' action.
import { formatPhtTimeIso } from '@/lib/datetime/pht'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { DayoffDivergenceRow } from '@/lib/soundoff/divergence-load'
import type { DivergenceKind } from '@/lib/soundoff/divergence'

export const CONFLICT_LABEL: Record<DivergenceKind, string> = {
  worked_but_dayoff_cell: 'Worked but marked day-off',
  dayoff_but_present_cell: 'Day-off but marked present',
}

export const STATUS_LABEL: Record<string, string> = {
  day_off: 'Day-off',
  present: 'Present',
}

// Flattened, string-key-only row for CSV export — no functions cross the
// server -> client boundary into ListExportMenu (RSC serialization trap).
export type CsvRow = {
  guardName: string
  detachmentName: string
  workDate: string
  cellStatus: string
  conflict: string
  timeIn: string
  timeOut: string
  hoursWorked: string
}

export const CSV_COLUMNS: ColumnDef<CsvRow>[] = [
  { label: 'Guard', field: 'guardName' },
  { label: 'Detachment', field: 'detachmentName' },
  { label: 'Date', field: 'workDate' },
  { label: 'DTR status', field: 'cellStatus' },
  { label: 'Conflict', field: 'conflict' },
  { label: 'Time in', field: 'timeIn' },
  { label: 'Time out', field: 'timeOut' },
  { label: 'Hours', field: 'hoursWorked' },
]

export function toCsvRow(r: DayoffDivergenceRow): CsvRow {
  return {
    guardName: r.guardName,
    detachmentName: r.detachmentName ?? '',
    workDate: r.workDate,
    cellStatus: STATUS_LABEL[r.cellStatus] ?? r.cellStatus,
    conflict: CONFLICT_LABEL[r.kind],
    timeIn: r.timeIn ? formatPhtTimeIso(r.timeIn) : '',
    timeOut: r.timeOut ? formatPhtTimeIso(r.timeOut) : '',
    hoursWorked: r.hoursWorked != null ? String(r.hoursWorked) : '',
  }
}
