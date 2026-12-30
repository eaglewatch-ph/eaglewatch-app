'use client'

import { useState, type ReactNode } from 'react'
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
  more,
  moreActive = false,
}: {
  title: string
  /** Rows after search + filters. */
  shown: number
  /** Rows before search + filters; the "/ total" part only shows when they differ. */
  total: number
  query: string
  onQuery: (q: string) => void
  children?: ReactNode
  /** Secondary controls: beside the search from md up; behind "More" on a phone. */
  more?: ReactNode
  /** One of them is narrowing the list: they stay in sight on a phone. */
  moreActive?: boolean
}) {
  const [moreOpen, setMoreOpen] = useState(false)
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
      <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">
        {title}{' '}
        <span className="text-gray-400 font-normal">
          ({shown}{total !== shown ? ` / ${total}` : ''})
        </span>
      </h2>
      <div className="flex w-full flex-wrap items-center gap-2 md:w-auto">
        <input
          type="search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          placeholder={SEARCH_PLACEHOLDER}
          aria-label={`Search ${title}`}
          className={cn(TAP_MD, 'text-base md:text-xs border border-gray-300 rounded-md px-2 py-1 min-w-0 flex-1 md:w-60 md:flex-none focus:outline-none focus:ring-2 focus:ring-blue-500')}
        />
        {children}
        {more ? (
          <>
            <button type="button" aria-expanded={moreOpen || moreActive} onClick={() => setMoreOpen((o) => !o)} className={cn(TAP_MD, 'rounded-md border bg-card px-3 text-xs text-foreground md:hidden')}>
              More
            </button>
            <div className={cn(moreOpen || moreActive ? 'flex' : 'hidden', 'w-full flex-wrap items-center gap-2 md:flex md:w-auto')}>{more}</div>
          </>
        ) : null}
      </div>
    </div>
  )
}
