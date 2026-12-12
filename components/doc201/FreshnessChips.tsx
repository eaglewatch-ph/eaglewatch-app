'use client'

// components/doc201/FreshnessChips.tsx
//
// Compact per-type import freshness for the supervisors portal — the client
// counterpart to the admin Overview's FreshnessNote.
//
// Same signal, different affordance. The admin chips deep-link into the
// filtered All-records tab (`?tab=records&type=`); the portal has no such
// route, so here a chip TOGGLES the view's document-type filter instead. That
// keeps the chip a live control on both surfaces rather than leaving the
// portal with a row of decorative labels.
//
// Wording comes from lib/doc201/freshness-labels so the two surfaces (and the
// clinic PDF / ICS footers) can never drift apart.

import { DOC201_IMPORT_STALE_DAYS, type Doc201GridKey } from '@/lib/doc201/expiry'
import type { Doc201Freshness } from '@/lib/doc201/freshness'
import { chipDateLabel, chipTitle, laggingSentence, lastImportLine } from '@/lib/doc201/freshness-labels'
import { diffDaysPHT } from '@/lib/datetime/pht'

export default function FreshnessChips({
  freshness,
  today,
  selected,
  onSelect,
  selectableKeys,
}: {
  freshness: Doc201Freshness
  /** PHT today, for the "N days ago" reading and the chip year rule. */
  today: string
  /** Currently-filtered document type, or null for "all". */
  selected: Doc201GridKey | null
  onSelect: (key: Doc201GridKey | null) => void
  /** Types the current row set can actually match. A chip outside this set
   *  still renders (its freshness is just as relevant) but isn't clickable —
   *  filtering to it would only ever yield an empty grid. */
  selectableKeys: readonly Doc201GridKey[]
}) {
  const { newestData, types } = freshness

  if (!newestData) {
    return <p className="text-xs text-gray-500">No 201 list imported yet</p>
  }

  const daysAgo = diffDaysPHT(newestData.asOf, today)
  const stale = daysAgo > DOC201_IMPORT_STALE_DAYS
  const behind = laggingSentence(freshness)

  return (
    <div className="space-y-1.5">
      <p className={`text-xs ${stale ? 'text-amber-700' : 'text-gray-500'}`}>
        {lastImportLine(newestData, daysAgo, stale)}
      </p>

      {behind && <p className="text-xs text-amber-700">{behind}</p>}

      <div className="flex flex-wrap gap-1.5">
        {types.map((t) => {
          const isSelected = selected === t.key
          const selectable = selectableKeys.includes(t.key)
          const label = (
            <>
              {t.label} · {t.dataAsOf ? chipDateLabel(t.dataAsOf, today) : 'never'}
            </>
          )
          const base = 'rounded-full border px-2.5 py-1 text-xs transition-colors'
          const title = chipTitle(t, newestData.asOf)

          if (!selectable) {
            return (
              <span
                key={t.key}
                title={`${title} No guard in this view has a ${t.label} record.`}
                className={`${base} ${
                  t.lagging
                    ? 'border-amber-200 bg-amber-50/60 text-amber-700/70'
                    : 'border-gray-200 bg-gray-50 text-gray-400'
                }`}
              >
                {label}
              </span>
            )
          }

          // Selected state wins over the amber lagging tint — the user needs to
          // see which filter is active more than they need the staleness hue,
          // and the amber prose above still names every lagging type.
          const tone = isSelected
            ? 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700'
            : t.lagging
              ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
              : 'border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100'

          return (
            <button
              key={t.key}
              type="button"
              aria-pressed={isSelected}
              title={`${title} Click to ${isSelected ? 'clear the' : 'filter to'} ${t.label} only.`}
              onClick={() => onSelect(isSelected ? null : t.key)}
              className={`${base} ${tone}`}
            >
              {label}
            </button>
          )
        })}

        {selected && (
          <button
            type="button"
            onClick={() => onSelect(null)}
            className="rounded-full px-2.5 py-1 text-xs text-blue-700 hover:underline"
          >
            Clear filter
          </button>
        )}
      </div>
    </div>
  )
}
