'use client'

// A sortable column header: <th scope="col" aria-sort> wrapping the same sort button the queue-page shell
// (components/admin/queue-page/StatusSection) uses, so every table in the Expiring files / Overdue tabs
// sorts and looks alike. The caller owns the sort state; this only renders it.

import type { ReactNode } from 'react'
import SortIndicator from '@/components/admin/queue-page/SortIndicator'
import { TAP_MD } from '@/lib/ui/tap-target'
import { TABLE_TH } from '@/lib/ui/table-styles'

/** The sort button alone (no <th>), for a table that renders its own header cell (ResponsiveTable). */
export function SortButton({ label, active, dir, onSort, title }: { label: string; active: boolean; dir: 'asc' | 'desc' | null; onSort: () => void; title?: string }) {
  return (
    <button
      type="button"
      onClick={onSort}
      title={title ?? `Sort by ${label}`}
      className={`group/sort -mx-1.5 px-1.5 py-1 inline-flex items-center gap-1 whitespace-nowrap rounded text-xs uppercase font-semibold tracking-wide cursor-pointer transition-colors hover:bg-gray-100 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_MD} ${active ? 'text-gray-900' : 'text-gray-500'}`}
    >
      {label}
      <SortIndicator active={active} dir={active ? dir : null} />
    </button>
  )
}

export function SortableTh({
  label, active, dir, onSort, align = 'left', className = '', rowSpan, title, info, innerClassName = '',
}: {
  label: string
  active: boolean
  dir: 'asc' | 'desc' | null
  onSort: () => void
  /** `right` right-aligns the header and its button (numeric columns). */
  align?: 'left' | 'right'
  className?: string
  rowSpan?: number
  /** Tooltip of the sort button (default "Sort by <label>"). */
  title?: string
  /** Rendered beside the sort button, not inside it (e.g. an info tooltip). */
  info?: ReactNode
  /** Classes for the inner flex box. A minimum width belongs HERE, not on the <th>: table layout ignores `min-width` on a cell. */
  innerClassName?: string
}) {
  const ariaSort = active ? (dir === 'desc' ? 'descending' : 'ascending') : 'none'
  const right = align === 'right'
  return (
    <th
      scope="col"
      rowSpan={rowSpan}
      aria-sort={ariaSort}
      className={`${TABLE_TH} ${right ? 'text-right' : 'text-left'} ${className}`}
    >
      <div className={`flex items-center gap-0.5 ${right ? 'justify-end' : 'justify-start'} ${innerClassName}`}>
        <SortButton label={label} active={active} dir={dir} onSort={onSort} title={title} />
        {info}
      </div>
    </th>
  )
}

export default SortableTh
