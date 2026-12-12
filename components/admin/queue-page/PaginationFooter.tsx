// components/admin/queue-page/PaginationFooter.tsx
//
// "Showing X–Y of Z" + Prev/Next + per_page select.
// Page navigation uses client-side router.push with { scroll: false } so the
// section updates in place WITHOUT a full reload and WITHOUT jumping the
// viewport back to the top — the user stays exactly where they were scrolled.
// (The prev/next targets are still plain URL strings, so URL state / deep
// links / back-button all keep working.) Per-page select uses an onChange
// that the parent wires to its own router.push so the SAME param key works
// across consumers (GR uses ?per_page=, GM ditto).

'use client'

import { useRouter } from 'next/navigation'
import { useTransition } from 'react'
import { pageNumberItems } from '@/lib/ui/page-numbers'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

type Props = {
  page: number
  perPage: number
  total: number
  prevHref?: string | null
  nextHref?: string | null
  perPageOptions?: number[]
  onPerPageChange: (value: number) => void
  /** When true, render the footer even when all rows fit on one page. Useful
   *  for surfaces that always want to show a row count + per-page selector. */
  alwaysShow?: boolean
  /** When provided, the parent owns prev/next navigation (so it can wrap the
   *  RSC round-trip in a transition and dim the section's rows alongside the
   *  buttons). Falls back to an internal router.push when omitted. */
  onNavigate?: (href: string) => void
  /** When provided, overrides the internal pending state for button styling —
   *  lets the parent keep the buttons dimmed while ITS transition is in flight. */
  busy?: boolean
  /** When provided, numbered page buttons (1 2 3 … 12) sit between Prev and Next; a click calls this with the 1-based page. */
  onPageSelect?: (page: number) => void
  /** Text of a per-page option (default: the number); lets a caller label a "show everything" size "All". */
  perPageLabel?: (n: number) => string
}

export const DEFAULT_PER_PAGE_OPTIONS = [5, 10, 25, 50, 100]

export default function PaginationFooter({
  page,
  perPage,
  total,
  prevHref,
  nextHref,
  perPageOptions = DEFAULT_PER_PAGE_OPTIONS,
  onPerPageChange,
  alwaysShow = false,
  onNavigate,
  busy,
  onPageSelect,
  perPageLabel = String,
}: Props) {
  const router = useRouter()
  const [isNavigating, startNavigation] = useTransition()
  // Parent-owned `busy` wins (so the rows + buttons dim together); otherwise
  // fall back to this footer's own transition.
  const navBusy = busy ?? isNavigating

  // Soft-navigate to the prev/next page URL. { scroll: false } keeps the
  // current scroll position; the transition gives a subtle pending state. When
  // the parent passes onNavigate it owns the transition (and row-dimming).
  function goTo(href: string | null | undefined) {
    if (!href) return
    if (onNavigate) onNavigate(href)
    else startNavigation(() => router.push(href, { scroll: false }))
  }

  // Always hide for empty results (empty-state rendering is the caller's job).
  if (total === 0) return null
  // Single-page sections don't need a pagination affordance — hide the
  // footer entirely, unless the caller opts in to always showing it.
  if (!alwaysShow && total <= perPage && page === 1) return null

  const from = total === 0 ? 0 : (page - 1) * perPage + 1
  const to = Math.min(total, page * perPage)
  const pageCount = Math.max(1, Math.ceil(total / perPage))

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-xs text-gray-600 border-t border-gray-200 bg-gray-50">
      <div>
        Showing <span className="font-medium">{from}</span>–<span className="font-medium">{to}</span> of <span className="font-medium">{total}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {/* One size = the server's fixed page size: a select would only snap back (#3129). */}
        {perPageOptions.length > 1 && (
          <label className="flex items-center gap-1">
            <span className="text-xs uppercase text-gray-500">Per page</span>
            <select
              value={perPage}
              onChange={(e) => onPerPageChange(Number(e.currentTarget.value))}
              // TAP_SELECT_MD, not a TAP_* constant: WebKit ignores min-height on
              // a native select and throws its padding away, so this was a 23px
              // control on an iPhone. Matches the sibling PageSizeSelect exactly.
              className={`rounded border border-gray-300 text-base md:text-xs py-0.5 ${TAP_SELECT_MD}`}
            >
              {perPageOptions.map((n) => <option key={n} value={n}>{perPageLabel(n)}</option>)}
            </select>
          </label>
        )}
        <button
          type="button"
          onClick={() => goTo(prevHref)}
          disabled={!prevHref || navBusy}
          className={`px-2 py-0.5 rounded border transition-colors inline-flex items-center ${TAP_MD} ${prevHref ? 'border-gray-300 hover:bg-white' : 'border-gray-200 text-gray-400 cursor-not-allowed'} ${navBusy ? 'opacity-60' : ''}`}
        >
          ← Prev
        </button>
        {onPageSelect && pageCount > 1 && (
          <nav aria-label="Pages" className="flex items-center gap-1">
            {pageNumberItems(page, pageCount).map((item) => (
              typeof item === 'number' ? (
                <button
                  key={item}
                  type="button"
                  onClick={() => { if (item !== page) onPageSelect(item) }}
                  disabled={navBusy}
                  aria-label={`Page ${item}`}
                  aria-current={item === page ? 'page' : undefined}
                  className={`min-w-[2rem] justify-center px-2 py-0.5 rounded border transition-colors inline-flex items-center tabular-nums ${TAP_MD} ${item === page ? 'border-blue-300 bg-blue-50 font-semibold text-blue-800' : 'border-gray-300 hover:bg-white'} ${navBusy ? 'opacity-60' : ''}`}
                >
                  {item}
                </button>
              ) : (
                <span key={item} aria-hidden="true" className="px-1 text-gray-400">…</span>
              )
            ))}
          </nav>
        )}
        <button
          type="button"
          onClick={() => goTo(nextHref)}
          disabled={!nextHref || navBusy}
          className={`px-2 py-0.5 rounded border transition-colors inline-flex items-center ${TAP_MD} ${nextHref ? 'border-gray-300 hover:bg-white' : 'border-gray-200 text-gray-400 cursor-not-allowed'} ${navBusy ? 'opacity-60' : ''}`}
        >
          Next →
        </button>
      </div>
    </div>
  )
}
