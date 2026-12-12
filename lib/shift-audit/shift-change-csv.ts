// lib/shift-audit/shift-change-csv.ts - CSV rows for the Shift-time changes export (one line per changed field).
// Every cell goes through toCsv -> escapeCsvCell (formula-injection safe); no clock reads.
import { toCsv, type CsvColumn } from '@/lib/csv'
import { phtIso } from '@/lib/datetime/pht'
import { CHANGER_KIND_LABELS, SHIFT_FEED_SCAN_CAP, type ShiftChangeRow } from './shift-change-feed'

export const SHIFT_CSV_CAP_NOTE =
  `Note: this date range holds more than ${SHIFT_FEED_SCAN_CAP.toLocaleString('en-PH')} changes, so only the newest ` +
  `${SHIFT_FEED_SCAN_CAP.toLocaleString('en-PH')} were exported. Narrow the dates to export older ones.`

type CsvRow = {
  when: string; detachment: string; code: string; client: string; changedBy: string; changerType: string
  field: string; from: string; to: string; reviewedBy: string; reviewedAt: string
}

const COLUMNS: CsvColumn<CsvRow>[] = [
  { header: 'When (PHT)', accessor: (r) => r.when },
  { header: 'Detachment', accessor: (r) => r.detachment },
  { header: 'Detachment ID', accessor: (r) => r.code },
  { header: 'Client', accessor: (r) => r.client },
  { header: 'Changed by', accessor: (r) => r.changedBy },
  { header: 'Changer type', accessor: (r) => r.changerType },
  { header: 'Shift field', accessor: (r) => r.field },
  { header: 'From', accessor: (r) => r.from },
  { header: 'To', accessor: (r) => r.to },
  { header: 'Reviewed by', accessor: (r) => r.reviewedBy },
  { header: 'Reviewed at', accessor: (r) => r.reviewedAt },
]

export function buildShiftChangesCsv(rows: ShiftChangeRow[], truncated: boolean): string {
  const out: CsvRow[] = []
  for (const r of rows) {
    for (const c of r.changes) {
      out.push({
        when: phtIso(r.changedAt), detachment: r.detachmentName, code: r.detachmentCode ?? '', client: r.clientName ?? '',
        changedBy: r.changer.name, changerType: CHANGER_KIND_LABELS[r.changer.kind],
        field: c.label, from: c.from, to: c.to,
        reviewedBy: r.review?.reviewerName ?? '', reviewedAt: r.review ? phtIso(r.review.reviewedAt) : '',
      })
    }
  }
  if (truncated) {
    out.push({ when: '', detachment: SHIFT_CSV_CAP_NOTE, code: '', client: '', changedBy: '', changerType: '', field: '', from: '', to: '', reviewedBy: '', reviewedAt: '' })
  }
  return toCsv(COLUMNS, out)
}
