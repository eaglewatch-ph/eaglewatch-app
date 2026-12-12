'use client'

import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export interface UnmappedStoreItem {
  detachmentId: string
  name: string
  storeCode: string | null
  /** Who covers it in the view shown (SA name, TBD label or "No SA"). */
  coverText: string
}

// Proposed mode: eligible stores with no coordinates have no pin to click, so they are listed here with a button that opens
// the same reassign card a pin opens. Same look as NeedsReviewList. The button carries data-pin-id so the page's
// focus-return (which looks pins up by that attribute) lands back on it when the card closes.
export default function UnmappedStoresList({
  stores,
  onOpen,
}: {
  stores: readonly UnmappedStoreItem[]
  onOpen: (detachmentId: string) => void
}) {
  if (stores.length === 0) return null
  return (
    <section aria-label="Stores not on the map" data-testid="unmapped-stores-list" className="rounded border border-amber-200 bg-amber-50 p-3">
      <h2 className="text-sm font-semibold text-amber-900">Stores not on the map ({stores.length})</h2>
      <p className="mt-1 text-xs text-gray-600">These stores have no map location, so they cannot be clicked. Reassign them from here.</p>
      <ul className="mt-2 space-y-1 text-sm">
        {stores.map((s) => (
          <li key={s.detachmentId} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
            <span className="font-medium text-gray-900">
              {s.name}
              {s.storeCode ? ` (${s.storeCode})` : ''}
            </span>
            <span className="text-gray-600">{s.coverText}</span>
            <button
              type="button"
              data-pin-id={s.detachmentId}
              aria-label={`Reassign ${s.name}`}
              onClick={() => onOpen(s.detachmentId)}
              className={cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50 sm:ml-auto')}
            >
              Reassign
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
