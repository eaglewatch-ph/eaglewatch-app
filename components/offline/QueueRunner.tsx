'use client'

// components/offline/QueueRunner.tsx
// Mounted ONCE in app/dashboard/layout.tsx, keyed by the profile id. Drains the offline queue on:
//   - mount (if online), once the page has finished streaming in
//   - the `online` event (connectivity returned)
//   - a custom `ew-queue-retry` window event (manual Retry from the failed list)
//   - the sign-out latch changing (a failed sign-out released it; drain itself no-ops while latched)
//   - the moment runQueueOnce says to look again (recheckAt), after EVERY drain
//     attempt (ran or skipped): the earliest moment any waiting row becomes
//     eligible (a lease running out, a backoff ending). Backoff is the only
//     throttle, so a transient failure is retried on schedule without another
//     trigger. ONE timer. Every runQueueOnce call gets a sequence number, and results can arrive out
//     of order (a skipped call returns before the drain it was skipped for). A result from a call
//     NEWER than or equal to the one that set the current timer replaces it (null clears); a result
//     from an OLDER call may only move the timer EARLIER, never clear or postpone it (#1879). Offline
//     the result is the same as online: the timer fires once, the drain finds the phone offline and
//     clears it, and the `online` event drains again. No signed-in account: no timer.
//     A replay that times out (run-queue.ts: HANDLER_TIMEOUT_MS) ends its drain and gates further handler calls in this
//     tab until it settles; every call meanwhile answers with the LOCK_HELD_RECHECK_MS floor, so the timer is slow, never a loop.
// The runner decides WHO to replay for at each drain, from the session cookie read now
// (`localSessionUser`); it holds no user id of its own, and `runQueueOnce` re-reads the cookie before
// every item and again before every handler call (Fable F1: the replay server action files under
// whatever cookie is sent at that moment). A `signing-out` notice latches the user and stops draining.
// Renders nothing. Importing register-handlers for its side effects guarantees every handler is
// registered globally.

import { useEffect } from 'react'
import { runQueueOnce } from '@/lib/offline/run-queue'
import '@/lib/offline/register-handlers'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import { localSessionUser } from '@/lib/offline/local-session'
import { applySignOutNotice, isSignedOutLatched, subscribeLatch, subscribeNotices } from '@/lib/offline/notices'
import { showQueueNoteToast } from '@/lib/offline/queued-toast'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

export default function QueueRunner() {
  useEffect(() => {
    let cancelled = false
    let leaseTimer: ReturnType<typeof setTimeout> | undefined
    // The timer's due time (ms epoch; null = no timer) and the sequence number of the call whose result set it.
    let timerAt: number | null = null
    let timerSeq = 0
    let seq = 0

    const clearTimer = () => {
      clearTimeout(leaseTimer)
      leaseTimer = undefined
      timerAt = null
    }
    const setTimer = (at: number) => {
      clearTimeout(leaseTimer)
      timerAt = at
      leaseTimer = setTimeout(drain, Math.max(0, at - Date.now()))
    }

    // Replays are Server Actions (real writes, so they stay actions). Each
    // waits until the page has finished streaming in: an action dispatched
    // earlier makes React render the page's unrevealed parts on the client and
    // the server's copy then stays as duplicate DOM (lib/ui/stream-settled.ts).
    const drain = () => {
      void whenStreamSettled().then(() => {
        if (cancelled) return
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          // Offline: nothing is scheduled; the `online` event drains again.
          clearTimer()
          return
        }
        // The cookie, read now: only a readable user who is not signing out has anything to replay.
        const session = localSessionUser()
        if (session.kind !== 'user' || isSignedOutLatched(session)) {
          clearTimer()
          return
        }
        const mySeq = ++seq
        void runQueueOnce({ onNote: (_item, note) => showQueueNoteToast(note) }).then(({ recheckAt }) => {
          if (cancelled) return
          if (mySeq >= timerSeq) {
            // ONE follow-up drain: a result from the newest call so far (also a skipped drain's) replaces the schedule; null (no waiting row) clears it.
            timerSeq = mySeq
            if (recheckAt == null) clearTimer()
            else setTimer(recheckAt)
          } else if (recheckAt != null && (timerAt === null || recheckAt < timerAt)) {
            // An older call finishing late: it may only bring the next look sooner (one extra drain, whose own result is newer and then rules).
            setTimer(recheckAt)
          }
        })
      })
    }

    // A sign-out in this or another tab: latch the user so no further drain (here or in runQueueOnce) starts.
    // (and a failed sign-out in any tab releases it again)
    const offNotice = subscribeNotices(['signing-out', 'sign-out-cancelled'], applySignOutNotice)

    // Releasing the latch (a failed sign-out here or in another tab) restarts the drain it blocked: nothing
    // else would until the next connectivity flip, manual retry or reload (R2-F1). drain no-ops while latched.
    const offLatch = subscribeLatch(drain)

    drain()
    window.addEventListener('online', drain)
    window.addEventListener(QUEUE_RETRY_EVENT, drain)
    return () => {
      cancelled = true
      clearTimer()
      offNotice()
      offLatch()
      window.removeEventListener('online', drain)
      window.removeEventListener(QUEUE_RETRY_EVENT, drain)
    }
  }, [])

  return null
}
