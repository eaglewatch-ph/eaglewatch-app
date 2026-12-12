'use client'

// Field-phone submit latency for the guard/SA/supervisor report forms.
//
// Server Sentry sees only its own side of a submit POST, and browser tracing
// is deliberately OFF (PWA perf overhaul — see lib/monitoring/track-event.ts),
// so the mobile RTT + RSC payload download an SA actually waits for is
// invisible without this. Every form on `submitWithOfflineFallback` emits one
// `sa-form-submit` Vercel Analytics event per submit attempt.
//
// This exists as a hook rather than a dozen hand-copied blocks because the shape has
// one trap that is easy to get wrong in a copy (see `flush` below).

import { useCallback } from 'react'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { trackClientEvent } from '@/lib/monitoring/track-event'

/**
 * How the submit attempt ended:
 * - `ok`      — the server accepted it (or the form navigated away on success)
 * - `error`   — the server rejected it, or the request threw
 * - `queued`  — offline / dropped mid-flight; stashed for the queue runner
 * - `blocked` — a photo was still uploading or had failed, so we never sent
 */
export type SubmitOutcome = 'ok' | 'error' | 'queued' | 'blocked'

export interface SubmitAttempt {
  /** Record how it ended. Last call before `flush()` wins; defaults to `ok`. */
  set(outcome: SubmitOutcome): void
  /**
   * Emit the event. **Idempotent** — only the first call sends.
   *
   * Call it from the submit handler's `finally`. Forms whose success path is a
   * HARD document load (`window.location.assign`, a full-page form POST) must
   * ALSO call it immediately before navigating: `@vercel/analytics` posts with
   * a plain `fetch` — no `sendBeacon`, no `keepalive` — so an event fired from
   * `finally` races the unload and the `ok` outcome is usually dropped. The
   * idempotency guard is what makes that extra call safe.
   */
  flush(): void
}

/**
 * Returns a `start()` to call once the form has committed to sending — after
 * the validation early-returns, next to `setBusy(true)` — so the timing covers
 * the round-trip and not the user's typing.
 *
 * @param form  Stable id for the Analytics breakdown. Pass the form's existing
 *              `formId` (the one it hands `submitWithOfflineFallback`) so the
 *              event lines up with the offline queue's labels.
 */
export function useSubmitTelemetry(form: string): () => SubmitAttempt {
  const online = useOnlineStatus()
  return useCallback((): SubmitAttempt => {
    const t0 = performance.now()
    let outcome: SubmitOutcome = 'ok'
    let sent = false
    return {
      set(next: SubmitOutcome) {
        outcome = next
      },
      flush() {
        if (sent) return
        sent = true
        // `online` is captured at start(), not at flush() — "was the phone
        // online when they tapped Submit" is the question worth answering,
        // and it matches what the hand-written blocks measured.
        void trackClientEvent('sa-form-submit', {
          form,
          ms: Math.round(performance.now() - t0),
          outcome,
          online,
        })
      },
    }
  }, [form, online])
}
