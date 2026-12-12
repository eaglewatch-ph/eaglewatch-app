'use client'

import type { BalanceSuggestion, BalanceSuggestions } from '@/lib/sa-territories/suggest'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const BTN = cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50')

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

// The list a "Suggest balance" click opens (rule: lib/sa-territories/suggest.ts). Nothing here is applied by itself: each row
// has "Add to proposal", and "Add all" adds the whole list in order. The page does the writes (one batched revalidation).
export default function BalanceSuggestionsList({
  result,
  names,
  busy,
  onAdd,
  onAddAll,
  onClose,
}: {
  result: BalanceSuggestions
  names: ReadonlyMap<string, string>
  busy: boolean
  onAdd: (s: BalanceSuggestion) => void
  onAddAll: () => void
  onClose: () => void
}) {
  const { suggestions, skipped } = result
  const name = (id: string): string => names.get(id) ?? 'Unknown SA'
  const skippedParts = [
    skipped.storesWithoutCoordinates > 0 ? plural(skipped.storesWithoutCoordinates, 'store has no map location', 'stores have no map location') : null,
    skipped.storesWithoutHome > 0 ? plural(skipped.storesWithoutHome, 'store belongs to an SA with no home pin', 'stores belong to SAs with no home pin') : null,
    skipped.sasWithoutHome > 0 ? plural(skipped.sasWithoutHome, 'SA has no home pin', 'SAs have no home pin') : null,
  ].filter((p): p is string => p !== null)
  return (
    <div className="mt-3 rounded border border-gray-200 bg-gray-50 p-3" data-testid="balance-suggestions">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900">Suggested moves ({suggestions.length})</h3>
        <div className="flex gap-2">
          {suggestions.length > 0 ? (
            <button type="button" onClick={onAddAll} disabled={busy} className={BTN}>
              {busy ? 'Adding…' : 'Add all'}
            </button>
          ) : null}
          <button type="button" onClick={onClose} className={BTN}>
            Close
          </button>
        </div>
      </div>
      <p className="mt-1 text-xs text-gray-600">
        A store moves to the nearest other SA&apos;s home when that is closer and the two SAs&apos; store counts are at least two apart.
        Straight-line distances. Nothing is added until you choose.
      </p>
      {suggestions.length === 0 ? (
        <p className="mt-2 text-sm text-gray-800" data-testid="balance-empty">
          No balancing moves to suggest.
        </p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {suggestions.map((s) => (
            <li key={s.detachmentId} data-testid="balance-suggestion" data-store-id={s.detachmentId} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
              <span className="font-medium text-gray-900">
                {s.storeName}
                {s.storeCode ? ` (${s.storeCode})` : ''}
              </span>
              <span className="text-gray-700">
                {name(s.fromEmployeeId)} ({s.fromCountBefore} → {s.fromCountBefore - 1}) to {name(s.toEmployeeId)} ({s.toCountBefore} → {s.toCountBefore + 1})
                {' · '}
                {s.fromKm.toFixed(1)} km → {s.toKm.toFixed(1)} km
              </span>
              <button
                type="button"
                onClick={() => onAdd(s)}
                disabled={busy}
                aria-label={`Add ${s.storeName} to proposal`}
                className={cn(BTN, 'sm:ml-auto')}
              >
                Add to proposal
              </button>
            </li>
          ))}
        </ul>
      )}
      {skippedParts.length > 0 ? (
        <p className="mt-2 text-xs text-gray-600" data-testid="balance-skipped">
          Skipped: {skippedParts.join('; ')}.
        </p>
      ) : null}
    </div>
  )
}
