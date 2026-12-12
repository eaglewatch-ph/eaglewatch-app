'use client'
import { useTransition } from 'react'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

/**
 * Inline (non-sticky) "▲ N new — tap to refresh" pill for dashboard cards.
 * Renders nothing until newCount > 0. Tapping soft-refreshes the route
 * (a probed router.refresh — preserves scroll) then resets the signal. Distinct from
 * the page-level sticky TapToRefreshBanner.
 *
 * `stale` mirrors TapToRefreshBanner: mute the pill when it's showing a count,
 * and admit it when there's nothing to show, so an empty card doesn't imply
 * "checked, nothing new" when the poll behind it is dead. Muted + ⌚ + tooltip,
 * matching SectionTileGrid's stale count subtitles.
 */
export function CardRefreshPill({
  newCount,
  onRefreshed,
  noun = 'item',
  stale = false,
}: {
  newCount: number
  onRefreshed: () => void
  noun?: string
  /** The poll feeding `newCount` is failing; `newCount` is a floor, not a fact. */
  stale?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const label = `${noun}${newCount === 1 ? '' : 's'}`
  // Probe first; the signal resets only once the refresh ran (an unreachable server leaves the pill up for another tap). The refresh and the reset run
  // inside this transition, so `pending` holds until the refreshed rows land.
  const tap = () =>
    startTransition(async () => {
      await safeRefresh({ onRefreshed, startTransition })
    })
  // Keep an always-present aria-live region (matching TapToRefreshBanner) so the
  // pill's arrival is announced when newCount crosses 0 → non-zero.
  return (
    <div aria-live="polite">
      {newCount > 0 ? (
        <button
          type="button"
          onClick={tap}
          aria-label={
            stale
              ? `At least ${newCount} new ${label} available — tap to refresh. The count may be out of date.`
              : `${newCount} new ${label} available — tap to refresh`
          }
          title={stale ? "Couldn't check for new items — there may be more than this" : undefined}
          className={`mb-2 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold disabled:opacity-60 ${TAP_ALWAYS} ${
            stale
              ? 'bg-slate-100 text-slate-500 ring-1 ring-slate-300 hover:bg-slate-200'
              : 'bg-indigo-600 text-white hover:bg-indigo-700'
          }`}
          disabled={pending}
        >
          <span aria-hidden>{stale ? '⌚' : '▲'}</span>
          {newCount} new {label} — tap to refresh
        </button>
      ) : (
        stale && (
          <button
            type="button"
            onClick={tap}
            aria-label="Couldn't check for new items — tap to refresh the page"
            title="Couldn't check for new items — tap to refresh the page"
            className={`mb-2 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium text-slate-400 hover:text-slate-600 disabled:opacity-60 ${TAP_ALWAYS}`}
            disabled={pending}
          >
            <span aria-hidden>⌚</span>
            {/* Generic "items", not `${noun}s` — the naive plural used above
                would render "inquirys" / "flagged deviations" inconsistently. */}
            Can&rsquo;t check for new items
          </button>
        )
      )}
    </div>
  )
}
