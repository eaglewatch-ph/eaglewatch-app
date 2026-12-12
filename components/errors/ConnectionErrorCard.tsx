'use client'

import type { ChunkRecoveryMode } from '@/lib/use-chunk-recovery'
import { retryAfterChunkError } from '@/lib/use-chunk-recovery'

/**
 * Shown instead of a red stack trace when a page failed to finish downloading
 * (Sentry EWIAPP-C). Amber, not red — this is a weak-signal condition, not a
 * crash, and the copy matches StaleDeployNotice's non-fatal tone.
 *
 * Used by the nested `error.tsx` boundaries, which render inside the root
 * layout and therefore have Tailwind. `app/global-error.tsx` replaces the whole
 * document — no stylesheet — so it inlines its own equivalent styles.
 */
export default function ConnectionErrorCard({ mode }: { mode: Exclude<ChunkRecoveryMode, 'surface'> }) {
  const offline = mode === 'offline'
  return (
    <div className="p-6">
      <div
        role="alert"
        aria-live="polite"
        className="max-w-2xl mx-auto bg-amber-50 border border-amber-200 rounded-lg p-6"
      >
        {/* Apostrophes are real characters here, not `&apos;`: these are JS
            string literals inside expressions, and HTML entities are only
            decoded in JSX *text* nodes. */}
        <h2 className="text-lg font-semibold text-amber-900">
          {offline ? "You're offline" : "The page didn't finish loading"}
        </h2>
        <p className="text-sm text-amber-800 mt-2">
          {offline
            ? 'This page still needs part of the app downloaded. Reconnect and it will retry on its own — or tap Try again.'
            : "Part of the app didn't download, usually a weak signal rather than a fault. Try again in a moment."}
        </p>
        <button
          type="button"
          onClick={retryAfterChunkError}
          className="mt-4 text-sm px-3 py-1.5 rounded bg-amber-600 text-white font-medium hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
        >
          ↻ Try again
        </button>
      </div>
    </div>
  )
}
