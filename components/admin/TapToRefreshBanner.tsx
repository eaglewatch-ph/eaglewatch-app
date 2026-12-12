'use client'

import { useTransition } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/**
 * "New items — tap to refresh" pill for admin pages without realtime.
 * Sticky + centered; renders nothing when there are no new rows. On tap it
 * refreshes the server data — we never auto-refresh, so the user's scroll
 * position is never yanked (Sprint 10 PR8 §8). RealtimeOfflinePill-style,
 * indigo (informational) rather than red (error).
 *
 * `stale` (from `useNewRowsSignal`) means the poll behind `newCount` has
 * stopped working. Two cases, because silence here is ambiguous in a way it
 * isn't for a count badge:
 *   - showing a count → mute it, the real number is at least this high;
 *   - showing nothing → say so, because an empty slot otherwise reads as a
 *     confident "nothing new" when we simply don't know.
 * Muted + ⌚ + tooltip throughout, matching SectionTileGrid's stale subtitles.
 * Deliberately NOT the red RealtimeOfflinePill treatment — that pill is about
 * the WebSocket dropping, is actionable (it offers a retry), and reserving red
 * for it keeps the two distinguishable when both are on screen.
 */
export function TapToRefreshBanner({
  newCount,
  onRefreshed,
  noun = 'item',
  stale = false,
}: {
  newCount: number
  onRefreshed: () => void
  /** Singular noun for the copy, e.g. "case" → "3 new cases". */
  noun?: string
  /** The poll feeding `newCount` is failing; `newCount` is a floor, not a fact. */
  stale?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()

  const plural = newCount === 1 ? noun : `${noun}s`

  function handleTap() {
    // Probe first (a refresh whose own request fails hard-reloads the page). The new-items signal resets only once
    // the refresh actually ran, so an unreachable server leaves the pill up for another tap; `isPending` holds the
    // pill disabled until the probe is decided; the refresh and the reset then run inside this same transition (startTransition below), so it
    // stays disabled until the refreshed rows land.
    startTransition(async () => {
      await safeRefresh({ onRefreshed, startTransition })
    })
  }

  return (
    <div aria-live="polite" className="pointer-events-none sticky top-2 z-30 flex justify-center">
      {newCount > 0 ? (
        <button
          type="button"
          onClick={handleTap}
          disabled={isPending}
          aria-label={
            stale
              ? `At least ${newCount} new ${plural} available — tap to refresh. The count may be out of date.`
              : `${newCount} new ${plural} available — tap to refresh`
          }
          title={stale ? "Couldn't check for new items — there may be more than this" : undefined}
          className={`pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold shadow-md ring-1 disabled:opacity-70 ${
            stale
              ? 'bg-slate-100 text-slate-500 ring-slate-300 hover:bg-slate-200 active:bg-slate-300'
              : 'bg-indigo-600 text-white ring-indigo-700/40 hover:bg-indigo-700 active:bg-indigo-800'
          } ${TAP_MD}`}
        >
          <span aria-hidden className={`inline-block ${isPending ? 'animate-spin' : ''}`}>
            {stale ? '⌚' : '↻'}
          </span>
          {newCount} new {plural}
        </button>
      ) : (
        stale && (
          <button
            type="button"
            onClick={handleTap}
            disabled={isPending}
            aria-label="Couldn't check for new items — tap to refresh the page"
            title="Couldn't check for new items — tap to refresh the page"
            className={cn(
              'pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-white/80 px-3 py-1 text-[11px] font-medium text-slate-400 ring-1 ring-slate-200 hover:text-slate-600 disabled:opacity-70',
              TAP_MD,
            )}
          >
            <span aria-hidden className={`inline-block ${isPending ? 'animate-spin' : ''}`}>⌚</span>
            {/* Deliberately the generic "items" rather than `${noun}s` — the
                naive plural this component uses elsewhere turns "inquiry" into
                "inquirys", and this string has no count to justify the risk. */}
            Can&rsquo;t check for new items
          </button>
        )
      )}
    </div>
  )
}
