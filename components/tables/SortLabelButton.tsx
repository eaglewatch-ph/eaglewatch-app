'use client'

// The clickable label + sort-indicator button shared by every sortable column
// header on the hand-rolled client tables (supervisors-portal roster, the 201
// Files tab). Lives here rather than in either page folder so the two surfaces
// render byte-identical markup from one place.
//
// The queue-page shell (components/admin/queue-page) has its OWN header/sort
// machinery driven by ColumnDef + URL state — this is deliberately not that;
// it pairs with the local `useTableSort` hook in ./table-sort.

import { sortIndicator, type SortState } from './table-sort'

export function SortLabelButton({
  sortKey, label, state, onToggle,
}: {
  sortKey: string
  label: string
  state: SortState
  onToggle: (k: string) => void
}) {
  const active = state?.key === sortKey
  return (
    <button
      type="button"
      onClick={() => onToggle(sortKey)}
      className={`inline-flex items-center gap-1 hover:text-gray-900 ${active ? 'text-gray-900 font-bold' : ''}`}
    >
      <span>{label}</span>
      <span className="tabular-nums text-[10px]">{sortIndicator(state, sortKey)}</span>
    </button>
  )
}

export default SortLabelButton
