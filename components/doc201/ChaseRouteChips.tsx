'use client'

// components/doc201/ChaseRouteChips.tsx
//
// The chase-route filter, demoted from three route SECTIONS (the design
// ChaseRouteSection.tsx renders) to a chip row above one unified grid — see
// lib/doc201/chase-list.ts for why the section split had to go. A chip is a
// PRESET of the per-document selection (components/doc201/DocSelectControl +
// lib/doc201/doc-selection.ts): clicking one replaces the checkbox selection
// with that route's documents, and a selection matching no preset lights NO
// chip. The columns follow the selection, so a chip now narrows the document
// columns as well as the guards. That is deliberate and it does NOT bring back
// the 44% duplicate-row problem: the list is still ONE row per guard, and a
// guard with both a walk-in AND a clinic gap still sees both on that one row
// when the selection includes both routes (the All chip, or a hand-picked set).
//
// Visually subordinate to a real tab bar (e.g. ExpiringFilesView's Expired /
// Expiring / Renewed / Pending pills): smaller text, one neutral selected
// colour rather than a hue per tab — this reads as a filter, not a section
// switcher. Touch-target treatment instead matches the roster's Doc201 filter
// pills (RosterSections.tsx: Doc201ExpiredFilterPill) — min-h-[40px] on
// touch, collapsing to md:min-h-0 on desktop — because both are the same kind
// of control: a toggle that narrows a grid already on screen, not a page
// switch.
//
// role="group" + aria-pressed, not role="tab" — these are independent toggle
// buttons (only one is meaningfully "on" at a time by convention, but nothing
// stops multiple looking pressed mid-transition), not a tablist owning panel
// visibility.

import { DOC201_MEDICAL_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { DOC201_CHASE_ROUTES } from '@/lib/doc201/chase-routes'

/** One chip before its count is known. */
export interface ChaseRouteChipDef {
  key: string
  label: string
  /** null = "All" (no filter — every grid key is in scope). */
  keys: readonly Doc201GridKey[] | null
}

export interface ChaseRouteChipOption extends ChaseRouteChipDef {
  count: number
}

/**
 * THE chip catalogue — defined once and shared by every surface that offers
 * the filter (the admin ChaseGrid and the supervisors-portal 201 Files tab).
 *
 * Deliberately not re-derived per surface: both used to build this list
 * locally, so adding a fourth route or renaming one would have lit up on one
 * screen and not the other, and `?types=` links would have opened with a chip
 * that exists on the page you left but not the page you landed on.
 *
 * `routeKeyForSelection` (lib/doc201/chase-routes.ts) is the matching inverse:
 * a selection back to one of these keys, or `'custom'` for none of them.
 */
export const CHASE_ROUTE_CHIP_DEFS: readonly ChaseRouteChipDef[] = [
  { key: 'all', label: 'All', keys: null },
  ...DOC201_CHASE_ROUTES.map((r) => ({ key: r.key as string, label: r.label, keys: r.keys })),
  { key: 'medical', label: 'Medical only', keys: DOC201_MEDICAL_KEYS },
]

export default function ChaseRouteChips({
  options, selected, onSelect,
}: {
  options: ChaseRouteChipOption[]
  selected: string
  onSelect: (key: string) => void
}) {
  return (
    <div role="group" aria-label="Filter by chase route" className="flex gap-1.5 overflow-x-auto pb-0.5">
      {options.map((o) => {
        const isSelected = o.key === selected
        // A route with nothing to chase stays visible (it is information —
        // "clinic is clean today") but disabled: clicking into a grid that is
        // guaranteed empty is a dead end, the same argument
        // ChaseRouteSection.tsx makes for its own empty state.
        const empty = o.count === 0
        return (
          <button
            key={o.key}
            type="button"
            aria-pressed={isSelected}
            disabled={empty}
            onClick={() => onSelect(o.key)}
            title={empty ? `Nothing to chase on ${o.label.toLowerCase()}` : undefined}
            className={`inline-flex min-h-[40px] md:min-h-0 shrink-0 touch-manipulation items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors md:px-2.5 md:py-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 focus-visible:ring-offset-1 ${
              empty
                ? 'cursor-not-allowed border-gray-200 bg-gray-50 text-gray-400'
                : isSelected
                  ? 'border-blue-600 bg-blue-600 text-white'
                  : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
            }`}
          >
            {o.label}
            <span
              className={`min-w-[18px] rounded-full px-1.5 py-px text-center text-[11px] font-semibold tabular-nums ${
                empty ? 'bg-gray-100 text-gray-400' : isSelected ? 'bg-white/25' : 'bg-gray-100 text-gray-600'
              }`}
            >
              {o.count}
            </span>
          </button>
        )
      })}
    </div>
  )
}
