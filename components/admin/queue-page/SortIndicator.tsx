// components/admin/queue-page/SortIndicator.tsx
//
// Shared sort-direction affordance for clickable column headers. Used by both
// the queue-page shell (StatusSection) and the Out-Guards tracker (SortableTh)
// so every sortable header across the admin surfaces shows the SAME glyph:
//
//   - unsorted  → faint double-chevron that DARKENS on header hover, signalling
//                 "this column is sortable" even before it's clicked. The host
//                 button must carry the `group/sort` class for the hover tint.
//   - ascending → bold blue up-chevron
//   - descending→ bold blue down-chevron
//
// This replaces the three divergent text-glyph systems that existed before
// (▲▼ in the shell, ↕ in the tracker, ↑↓ in the card dropdown).

import { ChevronDown, ChevronsUpDown, ChevronUp } from 'lucide-react'

export default function SortIndicator({
  active,
  dir,
  className = '',
}: {
  active: boolean
  dir?: 'asc' | 'desc' | null
  className?: string
}) {
  const base = `w-3.5 h-3.5 shrink-0 transition-colors ${className}`
  if (active && dir === 'asc') {
    return <ChevronUp aria-hidden="true" className={`${base} text-blue-600`} />
  }
  if (active && dir === 'desc') {
    return <ChevronDown aria-hidden="true" className={`${base} text-blue-600`} />
  }
  // Unsorted: visible-but-faint, darkening when the host `group/sort` button is
  // hovered so users discover the column is clickable.
  return (
    <ChevronsUpDown
      aria-hidden="true"
      className={`${base} text-gray-400 group-hover/sort:text-gray-600`}
    />
  )
}
