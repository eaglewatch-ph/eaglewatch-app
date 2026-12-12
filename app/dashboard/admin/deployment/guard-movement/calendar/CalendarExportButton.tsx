'use client'

// app/dashboard/admin/deployment/guard-movement/calendar/CalendarExportButton.tsx
//
// Exports the calendar's FILTERED rows (period + guard + detachment + types
// all applied) as CSV, generated client-side from the in-memory rows via the
// canonical lib/csv.ts serializer.

import { toCsv, type CsvColumn } from '@/lib/csv'
import { download } from '@/lib/share-or-download'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { statusPill } from '@/components/admin/queue-page/tokens'
import type { Row } from '@/lib/movements/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const columns: CsvColumn<Row>[] = [
  { header: 'Guard',           accessor: (r) => r.guard_name },
  { header: 'Guard Code',      accessor: (r) => r.guard_code },
  { header: 'Movement Type',   accessor: (r) => MOVEMENT_LABEL[r.movement_type] ?? r.movement_type },
  { header: 'Detachment',      accessor: (r) => r.detachment_name },
  { header: 'Effective Date',  accessor: (r) => r.effective_date },
  { header: 'Expected Return', accessor: (r) => r.expected_return ?? '' },
  { header: 'Status',          accessor: (r) => statusPill(r.review_status).label },
]

interface Props {
  rows: Row[]
  start: string
  end: string
}

export default function CalendarExportButton({ rows, start, end }: Props) {
  function exportCsv() {
    const csv = toCsv(columns, rows)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    download(blob, `guard-movements-calendar-${start}-to-${end}.csv`)
  }

  return (
    <button
      type="button"
      onClick={exportCsv}
      disabled={rows.length === 0}
      className={cn(TAP_MD, 'rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed')}
    >
      Export CSV
    </button>
  )
}
