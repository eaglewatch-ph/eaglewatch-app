'use client'

import Link from 'next/link'
import { buildResultSummary, type ActiveFilter } from './result-summary'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function ResultSummary({
  sectionTotals,
  activeFilters,
  clearAllHref,
  noun = 'result',
  grandTotal,
  incomplete = false,
  onClearAll,
  onBeforeClear,
}: {
  sectionTotals: number[]
  activeFilters: ActiveFilter[]
  clearAllHref: string
  noun?: string
  grandTotal?: number
  /** A section failed to load: the total is only what loaded. */
  incomplete?: boolean
  /**
   * Optional client-side "Clear" handler for the whole summary. When
   * supplied, the Clear affordance renders as a <button> calling this
   * instead of navigating `clearAllHref` — lets a consumer that filters
   * client-side (shallow History-API URL, no RSC round-trip) reset its own
   * state directly. `clearAllHref` remains the fallback when this is omitted.
   */
  onClearAll?: () => void
  /** Runs first on every chip clear (with the chip's key) and on Clear all (`'all'`), whichever way it clears (button or link). */
  onBeforeClear?: (key: string) => void
}) {
  const { total, chips, hasActiveFilters } = buildResultSummary({ sectionTotals, activeFilters })
  // Show the denominator only when filters actually narrow the set.
  const showOf = !incomplete && grandTotal != null && grandTotal > total
  const displayNoun = showOf || total !== 1 ? `${noun}s` : noun
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-gray-600">
      <span>
        <span className="font-semibold text-gray-900">{total.toLocaleString('en-PH')}</span>
        {showOf && <> of <span className="font-semibold text-gray-900">{grandTotal.toLocaleString('en-PH')}</span></>}
        {' '}{displayNoun}
        {incomplete && <> loaded <span className="text-amber-700">(some sections couldn&apos;t load)</span></>}
      </span>
      {chips.length > 0 && <span aria-hidden="true" className="text-gray-300">·</span>}
      {chips.map((c) =>
        c.onClear ? (
          <button
            key={c.key}
            type="button"
            onClick={() => { onBeforeClear?.(c.key); c.onClear?.() }}
            aria-label={`Remove ${c.label} filter`}
            className={`inline-flex items-center gap-1 rounded-md border border-gray-200 bg-gray-50 px-2 py-0.5 text-xs hover:bg-gray-100 ${TAP_MD}`}
          >
            <span className="font-medium text-gray-900">{c.label}</span>
            <span aria-hidden="true" className="text-gray-400">✕</span>
          </button>
        ) : (
          <Link
            key={c.key}
            href={c.clearHref}
            scroll={false}
            onNavigate={() => onBeforeClear?.(c.key)}
            aria-label={`Remove ${c.label} filter`}
            className={`inline-flex items-center gap-1 rounded-md border border-gray-200 bg-gray-50 px-2 py-0.5 text-xs hover:bg-gray-100 ${TAP_MD}`}
          >
            <span className="font-medium text-gray-900">{c.label}</span>
            <span aria-hidden="true" className="text-gray-400">✕</span>
          </Link>
        ),
      )}
      {hasActiveFilters && (
        onClearAll ? (
          <button type="button" onClick={() => { onBeforeClear?.('all'); onClearAll() }} aria-label="Clear all filters" className={`inline-flex items-center text-xs font-medium text-blue-600 hover:underline ${TAP_MD}`}>
            Clear
          </button>
        ) : (
          <Link href={clearAllHref} scroll={false} onNavigate={() => onBeforeClear?.('all')} aria-label="Clear all filters" className={`inline-flex items-center text-xs font-medium text-blue-600 hover:underline ${TAP_MD}`}>
            Clear
          </Link>
        )
      )}
    </div>
  )
}
