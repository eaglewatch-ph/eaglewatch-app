'use client'

import { useCallback, useEffect, useState } from 'react'
import { isStaleServerActionError, toErrorShape } from '@/lib/stale-action-error'

/**
 * Tells the user their submission didn't go through because the app was
 * updated underneath them, and offers a reload (Sentry EWIAPP-D).
 *
 * Mounted once in the root layout, alongside ChunkErrorReloader.
 *
 * Deliberately does NOT auto-reload, unlike the chunk-error path: this fires
 * right after a guard submitted a form, and reloading would discard their
 * typed text and attached photos. We surface it and let them decide — the
 * failure is currently silent, which is the actual bug.
 */
export default function StaleDeployNotice() {
  const [show, setShow] = useState(false)

  useEffect(() => {
    function onError(e: ErrorEvent) {
      if (isStaleServerActionError({ name: e.error?.name, message: e.message || e.error?.message })) {
        setShow(true)
      }
    }
    function onRejection(e: PromiseRejectionEvent) {
      if (isStaleServerActionError(toErrorShape(e.reason))) setShow(true)
    }
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [])

  const dismiss = useCallback(() => setShow(false), [])

  // Escape to dismiss, matching the app's other dismissible overlays.
  useEffect(() => {
    if (!show) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') dismiss()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [show, dismiss])

  if (!show) return null

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="fixed inset-x-0 bottom-0 z-[100] p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:inset-x-auto sm:right-4 sm:bottom-4 sm:max-w-sm sm:p-0"
    >
      <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 shadow-lg">
        <p className="text-sm font-semibold text-amber-900">The app was updated</p>
        <p className="mt-1 text-sm text-amber-800">
          Your last submission may not have gone through. Reload, then send it again.
        </p>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
          >
            Reload now
          </button>
          <button
            type="button"
            onClick={dismiss}
            className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-sm font-medium text-amber-900 hover:bg-amber-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
          >
            Not now
          </button>
        </div>
      </div>
    </div>
  )
}
