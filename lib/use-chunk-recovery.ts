'use client'

import { useEffect, useState } from 'react'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import {
  isChunkLoadError,
  isOnlineNow,
  markChunkReload,
  planChunkRecovery,
  readLastChunkReload,
} from '@/lib/chunk-error'

export type ChunkRecoveryMode = 'surface' | 'offline' | 'connection'

/**
 * Shared error-boundary behaviour for chunk-load failures (Sentry EWIAPP-C).
 *
 * Every error boundary in the app needs this, not just the global one: a lazy
 * chunk that fails inside `/dashboard/admin/*` is caught by that segment's
 * `error.tsx` and never reaches `app/global-error.tsx`, so before this hook the
 * nested boundaries showed a red stack trace with no recovery at all.
 *
 * Returns the mode the boundary should render:
 *   'surface'    — ordinary error, render the normal red error UI
 *   'offline'    — no connection; show the offline message
 *   'connection' — chunk error that survived a reload; weak-signal message
 *
 * When the mode is not 'surface' the hook also auto-retries as soon as the
 * browser fires `online`, so a guard who walks back into signal doesn't have to
 * notice the button.
 */
export function useChunkRecovery(
  error: Error & { digest?: string },
  logLabel: string,
): ChunkRecoveryMode {
  const [mode, setMode] = useState<ChunkRecoveryMode>('surface')

  useEffect(() => {
    // A signed-out rejection is expected control flow (the session ended), not a crash: no recovery, no Sentry event, no
    // console.error. The boundary shows the signed-out note instead (components/errors/SignedOutCard, app/global-error.tsx).
    if (isSignedOutRejection(error)) return

    const action = planChunkRecovery({
      isChunkError: isChunkLoadError({ name: error.name, message: error.message }),
      online: isOnlineNow(),
      lastReloadAt: readLastChunkReload(),
      now: Date.now(),
    })

    // A stale-deploy chunk failure that reached the boundary (the render path,
    // vs. the window-event path ChunkErrorReloader handles): recover by
    // reloading with a fresh manifest instead of showing anything at all.
    if (action === 'reload') {
      markChunkReload(Date.now())
      window.location.reload()
      return
    }

    setMode(action)

    // Connectivity failures are still REPORTED but not as crashes: level 'info'
    // plus a `chunk_recovery` tag. Dropping them outright (the obvious way to
    // quieten EWIAPP-C) would destroy the only signal that tells us whether
    // this fix worked, and would hide a real regression if chunks ever genuinely
    // stop resolving. Tagging keeps them countable and greppable while taking
    // them out of the crash stream. Sentry's offline transport queues them until
    // the phone reconnects, so the count survives the outage that caused it.
    if (action === 'surface') {
      void captureExceptionLazy(error)
    } else {
      void captureExceptionLazy(error, { level: 'info', tags: { chunk_recovery: action } })
    }
    if (typeof console !== 'undefined') console.error(logLabel, error)
  }, [error, logLabel])

  useEffect(() => {
    if (mode === 'surface') return
    function onOnline() {
      // Mark before reloading so that if the chunk still fails we fall through
      // to the 'connection' message rather than looping on every flap.
      markChunkReload(Date.now())
      window.location.reload()
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [mode])

  return mode
}

/**
 * Explicit user-initiated retry. Bypasses nothing — it records the attempt so
 * the loop guard stays honest — but a tap is always worth one more fetch.
 */
export function retryAfterChunkError(): void {
  markChunkReload(Date.now())
  window.location.reload()
}
