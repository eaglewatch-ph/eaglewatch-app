'use client'

// MobileSortControl — a "Sort" <select> for the queue-page-shell card view.
//
// On desktop the sortable column *headers* drive sorting; on phones the cards
// have no headers, so this dropdown gives the same control. It is mobile-only
// (`md:hidden`) — the desktop layout is untouched. Styling matches the
// Manpower Deviation "Sort" dropdown so the two surfaces feel identical.
//
// It is fully derived from the columns' `sortable` defs: each sortable column
// contributes an ascending + descending option, with direction wording keyed
// off `sortable.kind` (text → A–Z/Z–A, date → Oldest/Newest, number →
// Low–High/High–Low); a column whose order is not alphabetical/numeric passes
// `sortable.dirLabels` to word its own directions. The value mirrors the shell's `?sort=key:dir` state, and
// changes route through the same `onSortCommit` the headers use.

import type { ColumnDef } from './types'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'

export type MobileSortControlProps<TRow> = {
  columns: ColumnDef<TRow>[]
  sort: { key: string; dir: 'asc' | 'desc' } | null | undefined
  onSortCommit: (key: string | null, dir: 'asc' | 'desc' | null) => void
}

type DirLabels = { asc: string; desc: string }

const DIR_LABELS: Record<NonNullable<NonNullable<ColumnDef<unknown>['sortable']>['kind']>, DirLabels> = {
  text:   { asc: 'A–Z',      desc: 'Z–A' },
  date:   { asc: 'Oldest',   desc: 'Newest' },
  number: { asc: 'Low–High', desc: 'High–Low' },
}

export default function MobileSortControl<TRow>({
  columns,
  sort,
  onSortCommit,
}: MobileSortControlProps<TRow>) {
  // Build the option list from the sortable columns. Date columns lead with
  // the descending (Newest) option since "most recent first" is the natural
  // default for a queue.
  const options: { value: string; label: string }[] = []
  for (const col of columns) {
    if (!col.sortable) continue
    const { key, kind = 'text', dirLabels } = col.sortable
    const labels = dirLabels ?? DIR_LABELS[kind]
    const colLabel = typeof col.label === 'string' ? col.label : key
    const dirs: ('asc' | 'desc')[] = kind === 'date' ? ['desc', 'asc'] : ['asc', 'desc']
    for (const dir of dirs) {
      options.push({ value: `${key}:${dir}`, label: `${colLabel} (${labels[dir]})` })
    }
  }

  if (options.length === 0) return null

  const value = sort ? `${sort.key}:${sort.dir}` : ''

  return (
    <label className="md:hidden inline-flex items-center gap-1.5 text-xs text-gray-600">
      <span className="text-gray-500">Sort</span>
      <select
        value={value}
        onChange={(e) => {
          const v = e.target.value
          if (!v) {
            onSortCommit(null, null)
            return
          }
          const [key, dir] = v.split(':')
          onSortCommit(key, dir === 'desc' ? 'desc' : 'asc')
        }}
        aria-label="Sort rows"
        className={`text-base md:text-xs px-2 py-1.5 rounded border border-gray-300 bg-white text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_SELECT_MD}`}
      >
        <option value="">Default order</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  )
}
