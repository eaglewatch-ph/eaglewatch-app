'use client'

import { useId } from 'react'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const

// The pager every Manage Users table shares: range text, Rows per page, Prev / Page / Next.
// `page` must already be clamped to 1..pageCount by the caller.
export default function TablePager({
  total,
  page,
  pageSize,
  onPageSize,
  onPage,
}: {
  total: number
  page: number
  pageSize: number
  onPageSize: (n: number) => void
  onPage: (p: number) => void
}) {
  const selectId = useId()
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const start = (page - 1) * pageSize
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-gray-500">
      <div>
        {total === 0 ? '0' : `${start + 1}–${Math.min(start + pageSize, total)}`} of {total}
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={selectId}>Rows per page</label>
        <select
          id={selectId}
          value={pageSize}
          onChange={(e) => onPageSize(Number(e.target.value))}
          className={cn(TAP_SELECT_MD, 'border border-gray-300 rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500')}
        >
          {PAGE_SIZE_OPTIONS.map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => onPage(Math.max(1, page - 1))}
          disabled={page <= 1}
          className={cn(TAP_MD, 'px-2 py-1 border border-gray-300 rounded-md disabled:opacity-40 hover:bg-gray-50')}
        >
          ‹ Prev
        </button>
        <span className="tabular-nums">
          Page {page} of {pageCount}
        </span>
        <button
          type="button"
          onClick={() => onPage(Math.min(pageCount, page + 1))}
          disabled={page >= pageCount}
          className={cn(TAP_MD, 'px-2 py-1 border border-gray-300 rounded-md disabled:opacity-40 hover:bg-gray-50')}
        >
          Next ›
        </button>
      </div>
    </div>
  )
}
