// components/admin/queue-page/EmptyStateHero.tsx
'use client'

import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  hasFilters: boolean
  emptyTitle?: string
  emptyBody?: string
  filteredTitle?: string
  filteredBody?: string
  clearFiltersHref?: string
  /**
   * Optional client-side "Clear filters" handler. When supplied (and
   * hasFilters), the Clear filters affordance renders as a <button> calling
   * this instead of navigating `clearFiltersHref` — lets a consumer that
   * filters client-side (shallow History-API URL, no RSC round-trip) reset
   * its own state directly rather than triggering a page navigation.
   * `clearFiltersHref` remains the fallback when only it is given.
   */
  onClearFilters?: () => void
  /** Compact horizontal layout used inside a section that already has its
   *  own header. Saves ~80px vs the full hero. Defaults to true; pass
   *  false to keep the larger "all caught up" hero (e.g., empty-state
   *  outside a section). */
  compact?: boolean
}

export default function EmptyStateHero({
  hasFilters,
  emptyTitle = "You're all caught up",
  emptyBody = 'No items in the queue right now.',
  filteredTitle = 'No matches',
  filteredBody = 'No items match the current filters.',
  clearFiltersHref,
  onClearFilters,
  compact = true,
}: Props) {
  const title = hasFilters ? filteredTitle : emptyTitle
  const body = hasFilters ? filteredBody : emptyBody

  if (compact) {
    return (
      <div className="flex items-center gap-3 px-4 py-3 text-sm text-gray-600">
        <span aria-hidden="true">{hasFilters ? '🔎' : '✅'}</span>
        <span><span className="font-medium text-gray-700">{title}.</span> {body}</span>
        {hasFilters && onClearFilters ? (
          <button type="button" onClick={onClearFilters} className={`ml-auto inline-flex items-center text-xs text-blue-600 hover:underline ${TAP_MD}`}>Clear filters</button>
        ) : hasFilters && clearFiltersHref ? (
          <a href={clearFiltersHref} className={`ml-auto inline-flex items-center text-xs text-blue-600 hover:underline ${TAP_MD}`}>Clear filters</a>
        ) : null}
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center justify-center text-center py-16 px-6 bg-white rounded-lg border border-dashed border-gray-300">
      <div className="text-4xl mb-3">{hasFilters ? '🔎' : '✅'}</div>
      <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
      <p className="text-sm text-gray-600 mt-1">{body}</p>
      {hasFilters && onClearFilters ? (
        <button type="button" onClick={onClearFilters} className={`mt-4 inline-flex items-center text-sm text-blue-600 hover:underline ${TAP_MD}`}>Clear filters</button>
      ) : hasFilters && clearFiltersHref ? (
        <a href={clearFiltersHref} className={`mt-4 inline-flex items-center text-sm text-blue-600 hover:underline ${TAP_MD}`}>Clear filters</a>
      ) : null}
    </div>
  )
}
