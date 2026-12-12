'use client'

import type { TerritoryStore } from '@/lib/sa-territories/types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Stores the map cannot assign to one SA (two SAs, odd position, ...), with the loader's reason.
// Proposed mode: a store that still carries a saved move (written before it went to review) gets a button that opens the
// reassign card, whose "Revert to current" removes the move; this reaches stores without a map pin too.
export default function NeedsReviewList({
  stores,
  savedMoveIds,
  onOpen,
}: {
  stores: readonly TerritoryStore[]
  savedMoveIds?: ReadonlySet<string>
  onOpen?: (detachmentId: string) => void
}) {
  if (stores.length === 0) return null
  return (
    <section
      aria-label="Stores that need review"
      data-testid="needs-review-list"
      // Focus lands here when the "Open saved move" button that opened a card is gone (the move was reverted): see focusPin in TerritoryClient.
      tabIndex={-1}
      className="rounded border border-amber-200 bg-amber-50 p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
    >
      <h2 className="text-sm font-semibold text-amber-900">Needs review ({stores.length})</h2>
      <ul className="mt-2 space-y-1 text-sm">
        {stores.map((s) => (
          <li key={s.detachmentId} data-review-store={s.detachmentId} className="flex flex-col sm:flex-row sm:items-center sm:gap-2">
            <span className="font-medium text-gray-900">
              {s.name}
              {s.storeCode ? ` (${s.storeCode})` : ''}
            </span>
            <span className="text-gray-600">{s.needsReviewReason ?? 'Reason not recorded'}</span>
            {onOpen && savedMoveIds?.has(s.detachmentId) ? (
              <button
                type="button"
                // A store with a pin is returned to through the pin; only a pin-less store takes focus back here.
                data-pin-id={s.lat === null || s.lng === null ? s.detachmentId : undefined}
                aria-label={`Open saved move for ${s.name}`}
                onClick={() => onOpen(s.detachmentId)}
                className={cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50 sm:ml-auto')}
              >
                Open saved move
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  )
}
