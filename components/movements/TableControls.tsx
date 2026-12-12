'use client'

import { useUrlParams } from '@/lib/use-url-params'
import SortIndicator from '@/components/admin/queue-page/SortIndicator'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import type { SortState } from '@/lib/movements/sort-state'

export type { SortDir, SortState } from '@/lib/movements/sort-state'

/** Header look: the default is today's uppercase label (Queue, Borrowed, roster);
 *  `normalCase` is the Out Guards / New Guards / Records look (`text-xs font-medium
 *  text-gray-500`, labels as written). */
function thLook(normalCase: boolean): string {
  return normalCase ? 'font-medium text-gray-500' : 'font-semibold text-gray-500 uppercase tracking-wide'
}

function nextSortParam(current: SortState, key: string): string | null {
  if (!current || current.key !== key) return `${key}:asc`
  if (current.dir === 'asc') return `${key}:desc`
  return null
}

export function SortableTh({
  label,
  sortKey,
  currentSort,
  className = '',
  onSort,
  paramName = 'sort',
  leading,
  normalCase = false,
}: {
  label: string
  sortKey: string
  currentSort: SortState
  className?: string
  /** When provided, the column sorts CLIENT-SIDE: the click just hands the key
   *  to the parent (which holds sort in React state), with no URL navigation or
   *  server round-trip. Used by the all-rows-client tracker. When omitted, the
   *  header falls back to URL-driven server sorting (queue / records / roster). */
  onSort?: (sortKey: string) => void
  /** URL param name for the sort key — defaults to 'sort'. Prefixed callers
   *  (e.g. the supervisors-portal Records tab, which shares one URL with a
   *  sibling Requests table) pass `${paramPrefix}sort` so the two tables'
   *  sort state never collide. */
  paramName?: string
  /** Optional control rendered inside the <th> before the sort button (e.g. a select-all checkbox). */
  leading?: React.ReactNode
  /** Opt-in: label in normal case (default keeps the uppercase look). */
  normalCase?: boolean
}) {
  const { writeParams } = useUrlParams()
  const active = currentSort?.key === sortKey
  const ariaSort = active ? (currentSort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'

  function handleClick() {
    if (onSort) { onSort(sortKey); return }
    const next = nextSortParam(currentSort, sortKey)
    writeParams((sp) => {
      if (next === null) sp.delete(paramName)
      else sp.set(paramName, next)
    })
  }

  // TAP_MD: every live consumer (Records, Tracker, New Guards, the
  // supervisors-portal Requests table) pairs this table with a `cards`
  // view via `useTableView`, which SSRs 'table' — so a phone renders these
  // headers on the first paint and again whenever the user picks Table.
  // Measured 24px in WebKit at iPhone-13 size in BOTH DOM states. Only the
  // header row grows; from `md` up nothing changes.
  const sortButton = (
    <button
      type="button"
      onClick={handleClick}
      title={`Sort by ${label}`}
      className={`group/sort -mx-1.5 px-1.5 py-1 inline-flex items-center gap-1 rounded cursor-pointer transition-colors hover:bg-gray-100 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${active ? 'text-gray-900' : ''}`}
    >
      {label}
      <SortIndicator active={active} dir={currentSort?.dir ?? null} />
    </button>
  )

  return (
    <th aria-sort={ariaSort} className={`${normalCase ? 'px-2' : 'px-3'} py-2.5 text-left text-xs ${thLook(normalCase)} ${className}`}>
      {leading ? (
        <span className="inline-flex items-center gap-2">
          {leading}
          {sortButton}
        </span>
      ) : sortButton}
    </th>
  )
}

export function PlainTh({
  label,
  className = '',
  normalCase = false,
}: {
  label: string
  className?: string
  /** Opt-in: label in normal case (default keeps the uppercase look). */
  normalCase?: boolean
}) {
  return (
    <th className={`${normalCase ? 'px-2' : 'px-3'} py-2.5 text-left text-xs ${thLook(normalCase)} ${className}`}>
      {label}
    </th>
  )
}

export function Pagination({
  page,
  totalPages,
  setPage,
  hidden = false,
  pageSize,
  setPageSize,
  totalRows,
  pageSizeOptions = [10, 20, 50, 100, 250],
  showControlsOnSinglePage = false,
}: {
  page: number
  totalPages: number
  setPage: (p: number) => void
  hidden?: boolean
  // When provided, renders a page-size selector + total-row count. Optional so
  // existing callers (guard movement, etc.) keep their previous layout.
  pageSize?: number
  setPageSize?: (n: number) => void
  totalRows?: number
  pageSizeOptions?: number[]
  // Keep the footer (Showing-X-of-Y + per-page selector) visible even on a
  // single page, dropping only the meaningless prev/next nav. Used by the Out
  // Guards tracker so the per-page control is always discoverable regardless of
  // how many rows a section currently holds.
  showControlsOnSinglePage?: boolean
}) {
  // Hide the entire footer on single-page sections by default — matches the
  // queue tab's PaginationFooter behaviour. When showControlsOnSinglePage is
  // set, keep the footer for non-empty sections (the per-page selector stays
  // discoverable) but the prev/next nav is dropped below.
  if (hidden) return null
  if (totalPages <= 1 && (!showControlsOnSinglePage || !totalRows)) return null

  const firstRow = totalRows != null && pageSize ? (totalRows === 0 ? 0 : (page - 1) * pageSize + 1) : null
  const lastRow  = totalRows != null && pageSize ? Math.min(totalRows, page * pageSize) : null

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs text-gray-600 border-t border-gray-100">
      <div className="flex items-center gap-3">
        {totalRows != null && pageSize ? (
          <span className="tabular-nums">
            {totalRows === 0 ? 'No rows' : <>Showing <strong className="text-gray-900">{firstRow}–{lastRow}</strong> of <strong className="text-gray-900">{totalRows.toLocaleString('en-PH')}</strong></>}
          </span>
        ) : null}
        {setPageSize && pageSize != null && (
          <label className="flex items-center gap-1.5">
            <span className="text-gray-500">Rows per page</span>
            <select
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1) }}
              className={`border border-gray-300 rounded px-1.5 py-0.5 text-base md:text-xs bg-white ${TAP_SELECT_MD}`}
            >
              {pageSizeOptions.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {totalPages > 1 && (
        <div className="flex items-center gap-2">
          <button
            onClick={() => setPage(1)}
            disabled={page === 1}
            className={`px-2 py-0.5 rounded border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}
          >
            ‹‹
          </button>
          <button
            onClick={() => setPage(Math.max(1, page - 1))}
            disabled={page === 1}
            className={`px-2 py-0.5 rounded border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}
          >
            Prev
          </button>
          <span className="tabular-nums">Page {page} of {totalPages}</span>
          <button
            onClick={() => setPage(Math.min(totalPages, page + 1))}
            disabled={page === totalPages}
            className={`px-2 py-0.5 rounded border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}
          >
            Next
          </button>
          <button
            onClick={() => setPage(totalPages)}
            disabled={page === totalPages}
            className={`px-2 py-0.5 rounded border border-gray-200 bg-white hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed ${TAP_MD}`}
          >
            ››
          </button>
        </div>
      )}
    </div>
  )
}

export function ExpandAllToggle({
  expanded,
  setExpanded,
}: {
  expanded: boolean
  setExpanded: (e: boolean) => void
}) {
  return (
    <button
      onClick={() => setExpanded(!expanded)}
      className={`text-xs px-3 py-1.5 rounded border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 font-medium ${TAP_MD}`}
    >
      {expanded ? 'Collapse All' : 'Expand All'}
    </button>
  )
}
