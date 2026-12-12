'use client'
import { useState } from 'react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const PAGE_SIZE_OPTIONS = [10, 15, 25, 50, 100]
const DEFAULT_PAGE_SIZE = 15

type OverrideRow = {
  cell_date: string
  cell_hour_start: string
  original_value: string | null
  override_value: string
  reason: string | null
  edited_at: string
}

// Single source of truth for the desktop table cells AND the mobile card slots.
const COLUMNS: RTColumn<OverrideRow>[] = [
  { id: 'date', label: 'Date', card: 'primary',
    render: (o) => <span className="whitespace-nowrap">{o.cell_date}</span> },
  { id: 'hour', label: 'Hour', card: 'field', cardLabel: 'Hour',
    render: (o) => <span className="font-mono">{String(o.cell_hour_start).slice(0, 5)}</span> },
  { id: 'original', label: 'Original', tdClassName: 'text-gray-500', card: 'field', cardLabel: 'Original',
    render: (o) => <>{o.original_value ?? '—'}</> },
  { id: 'override', label: 'Override', tdClassName: 'text-gray-900 font-medium', card: 'field', cardLabel: 'Override',
    render: (o) => <span className="font-medium text-gray-900">{o.override_value}</span> },
  { id: 'reason', label: 'Reason', tdClassName: 'text-gray-700', card: 'field', cardLabel: 'Reason',
    render: (o) => <>{o.reason}</> },
  { id: 'edited', label: 'Edited', tdClassName: 'text-xs text-gray-500', card: 'secondary',
    render: (o) => <span className="whitespace-nowrap text-xs text-gray-500"><PhtDateTime value={o.edited_at} preset="monthDay" /></span>,
    cardRender: (o) => <span className="text-[11px] text-gray-500">Edited <PhtDateTime value={o.edited_at} preset="monthDay" /></span> },
]

/** Override audit trail — responsive (cards <md, table md+) + client pagination
 *  with a rows-per-page selector (edits accumulate over a period). */
export default function OverrideAuditTrail({ overrides }: { overrides: OverrideRow[] }) {
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  if (overrides.length === 0) return null

  const pages = Math.max(1, Math.ceil(overrides.length / pageSize))
  const safePage = Math.min(page, pages - 1)
  const rows = overrides.slice(safePage * pageSize, safePage * pageSize + pageSize)
  const from = safePage * pageSize + 1
  const to = safePage * pageSize + rows.length
  const showRowsSelect = overrides.length > PAGE_SIZE_OPTIONS[0]

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-gray-900 uppercase tracking-wide">
          Override audit trail
          <span className="ml-2 font-normal normal-case text-gray-500">
            {overrides.length === 1 ? '1 override' : `${overrides.length} overrides`}
          </span>
        </h2>
        {showRowsSelect && (
          <label className="flex items-center gap-2 text-xs text-gray-500">
            Rows
            <select
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value)); setPage(0) }}
              className={cn('rounded-md border border-gray-300 px-2 py-1 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_SELECT_MD)}
            >
              {PAGE_SIZE_OPTIONS.map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      <ResponsiveTable
        columns={COLUMNS}
        rows={rows}
        rowKey={(o) => `${o.cell_date}-${o.cell_hour_start}-${o.edited_at}`}
      />

      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <span className="mr-auto text-gray-500">Showing {from}–{to} of {overrides.length}</span>
          <button
            disabled={safePage === 0}
            onClick={() => setPage((p) => p - 1)}
            className={cn('rounded border border-gray-200 bg-white px-2 py-1 disabled:opacity-40', TAP_MD)}
          >
            Prev
          </button>
          <span className="text-gray-500">Page {safePage + 1} / {pages}</span>
          <button
            disabled={safePage >= pages - 1}
            onClick={() => setPage((p) => p + 1)}
            className={cn('rounded border border-gray-200 bg-white px-2 py-1 disabled:opacity-40', TAP_MD)}
          >
            Next
          </button>
        </div>
      )}
    </div>
  )
}
