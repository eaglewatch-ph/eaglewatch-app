'use client'

import { useRef } from 'react'
import { Button } from '@/components/ui/button'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { ActiveLinkState } from '@/lib/sharing/use-active-share-link'

/**
 * The share dialogs' existing-link lookup line. ONE always-mounted polite live
 * region whose text changes (AllowanceRow / InboxAnnouncer pattern): a region
 * mounted together with its text is often not announced. Retry is a real
 * `Button` (focus-visible ring) and moves focus onto the region itself, which
 * stays mounted — the Retry button disappears while the lookup reloads, and
 * focus left on a removed node falls to <body>, outside the dialog's trap.
 * Empty it is `sr-only`, never `hidden`: display:none would drop that focus to
 * <body> the moment the lookup settles, and a region that goes from
 * display:none to visible-with-text is not reliably announced.
 */
export function ShareLinkLookupStatus({ state, onRetry }: { state: ActiveLinkState; onRetry: () => void }) {
  const regionRef = useRef<HTMLDivElement>(null)
  return (
    <div ref={regionRef} role="status" aria-live="polite" tabIndex={-1} className="text-sm outline-none empty:sr-only">
      {state.status === 'loading' && <p className="text-zinc-500">Checking for an existing link…</p>}
      {state.status === 'error' && (
        <p className="text-red-700 flex items-center gap-2">
          <span>{state.error}</span>
          <Button
            type="button"
            variant="link"
            size="sm"
            aria-label="Retry checking for an existing link"
            // Inherits the error text colour + underline like the other inline error Retry controls (TieredSection, UirStatsDashboard).
            className={`px-0 text-red-700 underline ${TAP_ALWAYS}`}
            onClick={() => { regionRef.current?.focus(); onRetry() }}
          >
            Retry
          </Button>
        </p>
      )}
    </div>
  )
}
