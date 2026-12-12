'use client'

import { useEffect, useState } from 'react'

export const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const
export const DEFAULT_PAGE_SIZE = 10

// Local-state paginator paired with the existing client tables. Returns the
// current slice and the controls component; sections render the controls
// below their table.
//
// `initialPage` (1-indexed) exists for deep links that must land on the page
// holding a specific row — the 201 Files tab's roster-chip `?guard=` link
// computes which page the highlighted guard falls on and seeds it here.
export function usePagination<T>(
  rows: T[],
  defaultPageSize: number = DEFAULT_PAGE_SIZE,
  initialPage: number = 1,
) {
  const [pageSize, setPageSize] = useState<number>(defaultPageSize)
  const [page, setPage] = useState(initialPage)
  const totalRows = rows.length
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize))
  useEffect(() => { if (page > totalPages) setPage(totalPages) }, [page, totalPages])

  const start = (page - 1) * pageSize
  const slice = rows.slice(start, start + pageSize)
  return { slice, page, setPage, pageSize, setPageSize, totalPages, totalRows, start }
}

export default function TablePagination({
  page, setPage, pageSize, setPageSize, totalPages, totalRows, start, pageSizeOptions = PAGE_SIZE_OPTIONS,
}: {
  page: number
  setPage: (n: number) => void
  pageSize: number
  setPageSize: (n: number) => void
  totalPages: number
  totalRows: number
  start: number
  /** Rows-per-page choices. `null` hides the select (fixed-size tables). Default: PAGE_SIZE_OPTIONS. */
  pageSizeOptions?: readonly number[] | null
}) {
  if (totalRows === 0) return null
  const showingFrom = start + 1
  const showingTo = Math.min(totalRows, start + pageSize)
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 mt-2 text-xs text-gray-600">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>
          Showing <span className="tabular-nums font-semibold text-gray-800">{showingFrom}</span>–
          <span className="tabular-nums font-semibold text-gray-800">{showingTo}</span> of{' '}
          <span className="tabular-nums font-semibold text-gray-800">{totalRows}</span>
        </span>
        {pageSizeOptions && (
          <label className="flex items-center gap-1.5">
            <span className="text-gray-500">Rows per page:</span>
            <select
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1) }}
              className="border border-gray-300 rounded px-1.5 py-0.5 bg-white text-base md:text-xs"
            >
              {pageSizeOptions.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {/* Prev/Next are real 44px targets on touch (they shrink back to the
          compact desktop size at md), and the group spans the row on a phone so
          it lands under the "Showing …" line instead of being squeezed beside
          it. */}
      <div className="flex w-full items-center justify-between gap-1 md:w-auto md:justify-end">
        <button
          onClick={() => setPage(Math.max(1, page - 1))}
          disabled={page === 1}
          className="min-h-[44px] px-3.5 py-1 border border-gray-300 rounded bg-white disabled:opacity-40 md:min-h-0 md:px-2 touch-manipulation"
        >
          Prev
        </button>
        <span className="px-2 text-gray-600 tabular-nums">Page {page} of {totalPages}</span>
        <button
          onClick={() => setPage(Math.min(totalPages, page + 1))}
          disabled={page === totalPages}
          className="min-h-[44px] px-3.5 py-1 border border-gray-300 rounded bg-white disabled:opacity-40 md:min-h-0 md:px-2 touch-manipulation"
        >
          Next
        </button>
      </div>
    </div>
  )
}
