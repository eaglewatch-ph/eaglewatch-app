'use client'

// components/reports/dmc/useCellSoundoffs.ts
//
// Loads the sound-off details (SoundoffSummary) of ONE clicked DTR/DMC cell for SoundoffCellCard.
// The grid pages ship only the ids; the details come from loadDtrCellSoundoffs when the card opens.
//
// Stale responses are dropped: the effect is keyed on (surface, detachment, date, ids, attempt), so a
// response that lands after the card closed (unmount) or after the card was pointed at another cell
// is ignored. A failed load never shows the action's error text (hard rule h34): the caller renders
// fixed retry copy, and a rejected call leaves an `action.rejected` breadcrumb.
import { useCallback, useEffect, useState } from 'react'
import { loadDtrCellSoundoffs, type DtrCellSoundoffsInput } from '@/lib/dmc/soundoff-summary-action'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import type { SoundoffSummary } from '@/lib/dmc/cell-types'

export type CellSoundoffsState = {
  /** The summaries loaded for the CURRENT request; null until the first success. Kept across a refetch. */
  summaries: Record<string, SoundoffSummary> | null
  /** 'loading' (first load or a refetch), 'ready', or 'error' (the last attempt failed). */
  phase: 'loading' | 'ready' | 'error'
  /** Load again (Retry, or after an edit that left the card open). Keeps the current summaries on screen meanwhile. */
  reload: () => void
}

type Internal = { requestKey: string; summaries: Record<string, SoundoffSummary> | null; phase: CellSoundoffsState['phase'] }

/** `request` null = nothing to load (summaries were supplied by the caller). */
export function useCellSoundoffs(request: DtrCellSoundoffsInput | null): CellSoundoffsState {
  // Primitives, so the effect's identity is the request's content, not this render's object.
  const surface = request?.surface ?? null
  const detachmentId = request?.detachmentId ?? ''
  const workDate = request?.workDate ?? ''
  const idsKey = request ? request.soundoffIds.join(',') : ''
  const requestKey = surface ? `${surface}|${detachmentId}|${workDate}|${idsKey}` : ''
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<Internal>({ requestKey, summaries: null, phase: surface ? 'loading' : 'ready' })

  useEffect(() => {
    if (!surface) return
    let cancelled = false
    // A new cell: drop the previous cell's summaries before anything renders from them. The same
    // cell (a retry / refetch): keep what is on screen and only flip the phase.
    setState((s) => (s.requestKey === requestKey ? { ...s, phase: 'loading' } : { requestKey, summaries: null, phase: 'loading' }))
    ;(async () => {
      try {
        const res = await loadDtrCellSoundoffs({ surface, detachmentId, workDate, soundoffIds: idsKey.split(',') })
        if (cancelled) return
        if ('error' in res) setState((s) => ({ ...s, phase: 'error' }))
        else setState({ requestKey, summaries: res.data.summaries, phase: 'ready' })
      } catch (e) {
        if (cancelled || isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc:load-cell-soundoffs')
        setState((s) => ({ ...s, phase: 'error' }))
      }
    })()
    return () => { cancelled = true }
  }, [surface, detachmentId, workDate, idsKey, requestKey, attempt])

  const reload = useCallback(() => setAttempt((n) => n + 1), [])

  // Never serve another cell's summaries for one render between a key change and the effect's reset.
  if (state.requestKey !== requestKey) return { summaries: null, phase: surface ? 'loading' : 'ready', reload }
  return { summaries: state.summaries, phase: state.phase, reload }
}
