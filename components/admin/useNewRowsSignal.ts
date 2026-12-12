'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { INITIAL_SIGNAL, foldSignal, resetSignal, type SignalState } from '@/lib/ui/tap-to-refresh-signal'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import {
  INITIAL_POLL_HEALTH,
  POLL_BASE_MS,
  foldPollHealth,
  isPollStale,
  type PollHealth,
} from '@/lib/ui/poll-health'

/**
 * Polls `countFn` (a server-side head-count, or null on error) every 60s and
 * reports how many new rows appeared since the page's data loaded. The first
 * reading seeds the baseline silently. Used by the admin tap-to-refresh pills
 * for tables not in the realtime publication (Sprint 10 PR8 §8).
 *
 * Polling pauses while the tab is backgrounded (`document.hidden`) — no point
 * pinging the DB on a phone the user isn't looking at — and fires one catch-up
 * poll the moment the tab becomes visible again, mirroring the sprint's
 * `visibilitychange` fresh-on-return pattern.
 *
 * `countFn` is usually a SERVER ACTION, and the "or null on error" contract
 * above only covers a countFn that catches its own errors. An action whose id
 * went stale after a deploy REJECTS instead, so the call is guarded here and a
 * failing poller backs off — see lib/ui/poll-health.ts (Sentry EWIAPP-D).
 *
 * The returned `stale` flag says the loop has stopped being able to read the
 * count at all. It matters more here than the number does: `foldSignal` treats
 * a failed read as "unchanged", so a dead poller doesn't freeze at a wrong
 * value — it sits at `newCount: 0` and the pill never appears, which reads as
 * a confident "nothing new". Consumers pass this to `TapToRefreshBanner` /
 * `CardRefreshPill`, which say so instead of staying silent.
 */
export function useNewRowsSignal(
  countFn: () => Promise<number | null>,
  opts?: { intervalMs?: number },
): { newCount: number; reset: () => void; stale: boolean } {
  const intervalMs = opts?.intervalMs ?? POLL_BASE_MS
  const [state, setState] = useState<SignalState>(INITIAL_SIGNAL)

  // A reading can fail in two shapes, and the loop only sees one of them:
  //
  //  - the call REJECTS — a server-action id that went stale after a deploy.
  //    The loop catches it, backs off, and reports via `onStaleChange`.
  //  - the call RESOLVES with `null` — how the countFns built on the browser
  //    Supabase client report failure, because supabase-js resolves with
  //    `{ error }` rather than throwing (the same asymmetry that caused
  //    EWIAPP-D in the first place). The loop sees a clean success and stays
  //    healthy, so that dimension is folded HERE, against the same threshold.
  //
  // Roughly half the call sites are the second shape, so tracking only the
  // first would leave them permanently claiming to be live.
  const [loopStale, setLoopStale] = useState(false)
  const [readStale, setReadStale] = useState(false)
  const readHealthRef = useRef<PollHealth>(INITIAL_POLL_HEALTH)

  // Hold the latest countFn so prop changes don't re-arm the interval.
  const fnRef = useRef(countFn)
  fnRef.current = countFn

  useEffect(() => {
    let cancelled = false

    // A rejection folds in as `null` via the loop's catch, and `foldSignal`
    // already treats null as "unchanged; never alarm on a blip".
    const read = async () => {
      // The seeding read runs on mount — not before the page has finished
      // streaming in (lib/ui/stream-settled.ts).
      await whenStreamSettled()
      if (cancelled) return
      const current = await fnRef.current()
      if (cancelled) return
      readHealthRef.current = foldPollHealth(readHealthRef.current, current != null).health
      setReadStale(isPollStale(readHealthRef.current))
      setState((s) => foldSignal(s, current))
    }

    const stop = startBackoffPoll({
      run: read,
      baseMs: intervalMs,
      immediate: true, // seed the baseline on mount
      onFirstFailure: (err) => {
        void captureExceptionLazy(err, {
          level: 'warning',
          tags: { poll_failure: 'new-rows-signal' },
        })
      },
      onStaleChange: (s) => {
        if (!cancelled) setLoopStale(s)
      },
    })
    return () => {
      cancelled = true
      stop()
    }
  }, [intervalMs])

  const reset = useCallback(() => setState((s) => resetSignal(s)), [])
  return { newCount: state.newCount, reset, stale: loopStale || readStale }
}
