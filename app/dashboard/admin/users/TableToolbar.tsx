'use client'

import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const SEARCH_PLACEHOLDER = 'Search name, guard code or email…'

// The toolbar row every Manage Users table shares: title + count on the left,
// the search box (and any filter / export controls passed as children) on the right.
export default function TableToolbar({
  title,
  shown,
  total,
  query,
  onQuery,
  children,
}: {
  title: string
  /** Rows after search + filters. */
  shown: number
  /** Rows before search + filters; the "/ total" part only shows when they differ. */
  total: number
  query: string
  onQuery: (q: string) => void
  children?: ReactNode
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
      <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">
        {title}{' '}
        <span className="text-gray-400 font-normal">
          ({shown}{total !== shown ? ` / ${total}` : ''})
        </span>
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder={SEARCH_PLACEHOLDER}
          aria-label={`Search ${title}`}
          className={cn(TAP_MD, 'text-base md:text-xs border border-gray-300 rounded-md px-2 py-1 w-60 focus:outline-none focus:ring-2 focus:ring-blue-500')}
        />
        {children}
      </div>
    </div>
  )
}
