'use client'

import { useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface MiniColumn<T> {
  key: string
  label: string
  render: (row: T) => React.ReactNode
  className?: string
}

interface Props<T> {
  rows: T[]
  columns: MiniColumn<T>[]
  emptyMessage: React.ReactNode
  pageSize?: number
  /** Optional caption rendered above the table (e.g., "Last 30 days"). */
  caption?: string
  /** Leave the row count off the caption (the rows are not known: still loading, or the load failed). */
  hideCount?: boolean
}

export default function MiniIncidentTable<T>({
  rows,
  columns,
  emptyMessage,
  pageSize = 5,
  caption,
  hideCount,
}: Props<T>) {
  const [page, setPage] = useState(1)
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const start = (safePage - 1) * pageSize
  const pageRows = rows.slice(start, start + pageSize)

  return (
    <div className="mt-3 border border-gray-200 rounded-lg overflow-hidden bg-white">
      {caption && (
        <div className="px-3 py-1.5 text-[11px] font-medium text-gray-500 bg-gray-50 border-b border-gray-200 uppercase tracking-wide">
          {caption} {!hideCount && <span className="font-normal text-gray-400">· {rows.length}</span>}
        </div>
      )}
      <table className="w-full text-xs border-collapse">
        <thead className="bg-gray-50 border-b border-gray-200">
          <tr>
            {columns.map((c) => (
              <th
                key={c.key}
                className={`px-3 py-2 text-left font-semibold text-gray-600 whitespace-nowrap ${c.className ?? ''}`}
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pageRows.length > 0 ? (
            pageRows.map((row, i) => (
              <tr key={start + i} className="hover:bg-gray-50/60 transition-colors">
                {columns.map((c) => (
                  <td
                    key={c.key}
                    className={`px-3 py-2 border-b border-gray-100 text-gray-700 ${c.className ?? ''}`}
                  >
                    {c.render(row)}
                  </td>
                ))}
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={columns.length} className="px-3 py-4 text-center text-gray-400 text-xs">
                {emptyMessage}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {rows.length > pageSize && (
        <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-gray-500 border-t border-gray-200 bg-gray-50">
          <span>
            {start + 1}–{Math.min(start + pageSize, rows.length)} of {rows.length}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={safePage === 1}
              className={cn(TAP_MD, 'px-2 py-0.5 rounded border border-gray-200 text-gray-600 hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors')}
            >
              ← Prev
            </button>
            <span className="tabular-nums">
              Page {safePage} of {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={safePage >= totalPages}
              className={cn(TAP_MD, 'px-2 py-0.5 rounded border border-gray-200 text-gray-600 hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed transition-colors')}
            >
              Next →
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
