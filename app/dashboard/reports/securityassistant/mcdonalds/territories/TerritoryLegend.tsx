'use client'

import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import NotInAppNote from './NotInAppNote'

export interface LegendEntry {
  /** Legend key (see lib/sa-territories/view.ts `assigneeKey`). */
  key: string
  label: string
  color: string
  count: number
}

// Each entry is a toggle: pressed = shown on the map. Counts follow the region / group filter.
export default function TerritoryLegend({
  entries,
  hidden,
  onToggle,
  onShowAll,
  canCreateEmployee = false,
}: {
  entries: LegendEntry[]
  hidden: ReadonlySet<string>
  onToggle: (key: string) => void
  onShowAll: () => void
  /** The viewer may open the employee-create form: a TBD entry's hint then links to it. */
  canCreateEmployee?: boolean
}) {
  return (
    <section aria-label="Map legend" data-testid="territory-legend" className="text-sm">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Legend</h2>
        <button
          type="button"
          onClick={onShowAll}
          disabled={hidden.size === 0}
          className={cn(TAP_ALWAYS, 'rounded px-2 text-xs text-blue-700 underline disabled:text-gray-400 disabled:no-underline')}
        >
          Show all
        </button>
      </div>
      <ul className="mt-1 space-y-1">
        {entries.map((e) => {
          const shown = !hidden.has(e.key)
          return (
            <li key={e.key}>
              <button
                type="button"
                aria-pressed={shown}
                data-testid="legend-entry"
                data-legend-key={e.key}
                onClick={() => onToggle(e.key)}
                className={cn(
                  TAP_ALWAYS,
                  'flex w-full items-center gap-2 rounded border px-2 py-1 text-left',
                  shown ? 'border-gray-300 bg-white text-gray-900' : 'border-gray-200 bg-gray-50 text-gray-400 line-through',
                )}
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 shrink-0 rounded-full border border-white shadow-sm"
                  style={{ backgroundColor: e.color, opacity: shown ? 1 : 0.4 }}
                />
                <span className="min-w-0 flex-1 truncate">{e.label}</span>
                <span className="tabular-nums text-xs">({e.count})</span>
              </button>
              {e.key.startsWith('label:') ? (
                <p className="mt-0.5 px-2" data-testid="legend-create-employee">
                  <NotInAppNote canCreate={canCreateEmployee} />
                </p>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
