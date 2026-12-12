'use client'

// components/tables/MobileSortSelect.tsx
//
// Extracted verbatim from ExpiringFilesView.tsx (the 201 Files tab) so the
// unified chase grid (ChaseGrid.tsx) can share it instead of forking a second
// copy. Pure extraction — no behaviour change.

import type { SortState } from './table-sort'

/** Mobile "Sort" dropdown — the card layouts have no column headers, so this
 *  gives phones the same control the desktop headers give. Mirrors the queue
 *  shell's MobileSortControl in shape; built from a plain option list here
 *  because this surface has no ColumnDef array to derive from. */
const SORT_DIR_LABELS: Record<'text' | 'date' | 'number', { asc: string; desc: string }> = {
  text: { asc: 'A–Z', desc: 'Z–A' },
  date: { asc: 'Oldest', desc: 'Newest' },
  number: { asc: 'Low–High', desc: 'High–Low' },
}

export type MobileSortOption = { key: string; label: string; kind: 'text' | 'date' | 'number' }

export function MobileSort({
  options, state, setSort,
}: {
  options: MobileSortOption[]
  state: SortState
  setSort: (s: SortState) => void
}) {
  return (
    <label className="md:hidden inline-flex items-center gap-1.5 text-xs text-gray-600">
      <span className="text-gray-500">Sort</span>
      <select
        value={state ? `${state.key}:${state.dir}` : ''}
        onChange={(e) => {
          const v = e.target.value
          if (!v) { setSort(null); return }
          const [key, dir] = v.split(':')
          setSort({ key, dir: dir === 'desc' ? 'desc' : 'asc' })
        }}
        aria-label="Sort rows"
        className="text-xs px-2 py-1.5 rounded border border-gray-300 bg-white text-gray-700 min-h-[36px] focus:outline-none focus:ring-2 focus:ring-blue-400"
      >
        <option value="">Default order</option>
        {options.flatMap((o) =>
          (o.kind === 'date' ? (['desc', 'asc'] as const) : (['asc', 'desc'] as const)).map((dir) => (
            <option key={`${o.key}:${dir}`} value={`${o.key}:${dir}`}>
              {o.label} ({SORT_DIR_LABELS[o.kind][dir]})
            </option>
          )),
        )}
      </select>
    </label>
  )
}

export default MobileSort
