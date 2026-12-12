'use client'

import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useTransition } from 'react'
import {
  describeLoadFailure,
  type DeviationLoadFailure,
} from '@/lib/deviations/load-error'

/**
 * The "this didn't load" banner for the deviation surfaces.
 *
 * Amber rather than red, and phrased as a state rather than a crash — the same
 * non-fatal register as ConnectionErrorCard / StaleDeployNotice. Its whole job
 * is to stop an empty table reading as a clean bill of health.
 *
 * Renders in both trees: the client dashboards pass `onShortenPeriod` so the
 * suggested fix is one tap, and the server panels (Duty Pattern) mount it with
 * no callbacks at all, which stays serializable across the RSC boundary.
 */
export default function DeviationLoadBanner({
  failure,
  onShortenPeriod,
  shortenLabel = 'Try the last 7 days',
  className = '',
}: {
  failure: DeviationLoadFailure
  onShortenPeriod?: () => void
  shortenLabel?: string
  className?: string
}) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const copy = describeLoadFailure(failure)

  return (
    <div
      role="alert"
      aria-live="polite"
      data-testid="deviation-load-error"
      className={`bg-amber-50 border border-amber-200 rounded-xl p-3 sm:p-4 ${className}`}
    >
      <h2 className="text-sm font-semibold text-amber-900">{copy.title}</h2>
      <p className="text-sm text-amber-800 mt-1">{copy.body}</p>

      <div className="flex flex-wrap items-center gap-2 mt-3">
        <button
          type="button"
          onClick={() => startTransition(async () => { await safeRefresh() })}
          disabled={isPending}
          className="text-sm px-3 py-1.5 rounded bg-amber-600 text-white font-medium hover:bg-amber-700 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
        >
          {isPending ? 'Retrying…' : '↻ Try again'}
        </button>
        {copy.offerShorterPeriod && onShortenPeriod && (
          <button
            type="button"
            onClick={onShortenPeriod}
            className="text-sm px-3 py-1.5 rounded border border-amber-300 bg-white text-amber-900 font-medium hover:bg-amber-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
          >
            {shortenLabel}
          </button>
        )}
      </div>

      {failure.detail && (
        <details className="mt-3 text-xs text-amber-800">
          <summary className="cursor-pointer">Technical details</summary>
          <p className="mt-1 break-words">
            <span className="font-medium">{failure.sources.join(', ')}</span>
            {' — '}
            {failure.detail}
          </p>
        </details>
      )}
    </div>
  )
}

/**
 * Empty-state text for a list whose source failed. Callers pass their normal
 * "nothing found" copy and get it back unchanged when nothing went wrong, so
 * a table can never claim "none" off the back of a failed read.
 */
export function emptyTextFor(
  failure: DeviationLoadFailure | null | undefined,
  emptyText: string,
): string {
  return failure?.fatal ? "Couldn't load — this is not a zero." : emptyText
}
