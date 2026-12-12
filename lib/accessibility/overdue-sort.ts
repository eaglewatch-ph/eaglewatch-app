// lib/accessibility/overdue-sort.ts
//
// PURE in-memory sort for the Accessibility "Overdue users" tab. Twin of
// lib/training/refresher-sort.ts — same shape, same rules — because the two
// surfaces have the same shape of problem: the loader materialises the whole
// row set, the page slices it, and the shell needs a `?sort=key:dir` to drive
// the order.
//
// Why this exists: overdueColumns declared `sortable` on six columns, but
// OverdueTabClient never passed `onSortCommit` to the shell, so StatusSection
// fell through to a plain <th> and every one of those headers was an inert
// label (the PR #889 bug, found again by the follow-up sweep). Sorting has to
// run over the FULL row set before buildOverdueSections pages it, otherwise
// page 2 would be a slice of the unsorted array.

import type { SortState } from '@/lib/queue-page/sort'
import type { OverdueRow } from './loader'

/** Sort keys the tab supports, mapped to how their values compare.
 *  Keys mirror `ColumnDef.sortable.key` in accessibility-columns.tsx —
 *  add a column there and a field here together, or the header goes inert. */
export const OVERDUE_SORT_KINDS: Record<string, 'text' | 'date' | 'number'> = {
  guardName: 'text',
  guardCode: 'text',
  detachmentName: 'text',
  lastSubmittedAt: 'date',
  daysOverdue: 'number',
  lastNudgedAt: 'date',
}

/** Comparable scalar for one row + sort key. `null` means "missing" and always
 *  sorts LAST, in either direction. */
function valueFor(row: OverdueRow, key: string): string | number | null {
  const v = (row as unknown as Record<string, unknown>)[key]
  switch (OVERDUE_SORT_KINDS[key]) {
    case 'text':
      return typeof v === 'string' && v.trim() !== '' ? v.toLowerCase() : null
    case 'date': {
      if (typeof v !== 'string' || v === '') return null
      const t = Date.parse(v)
      return Number.isNaN(t) ? null : t
    }
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? v : null
    default:
      return null
  }
}

/**
 * Return a NEW array sorted by `sort`. Unknown or absent sort → the input
 * order is preserved (returned as-is; callers must not mutate), which keeps
 * the loader's default "never-submitted first, then oldest submission first"
 * as the unsorted view.
 *
 * Ties break on `id` (the representative profile id, unique per row) so paging
 * is deterministic — without it two guards sharing a detachment name could
 * swap places between page 1 and page 2 of the same section.
 *
 * Note on `daysOverdue`: it is `null` for never-submitted guards, so they sink
 * to the bottom under this key in BOTH directions rather than pretending to be
 * 0 days overdue (they are the most overdue, not the least).
 */
export function sortOverdueRows(rows: OverdueRow[], sort: SortState): OverdueRow[] {
  if (!sort || !(sort.key in OVERDUE_SORT_KINDS)) return rows
  const mult = sort.dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const av = valueFor(a, sort.key)
    const bv = valueFor(b, sort.key)
    // Missing values sink to the bottom regardless of direction — a guard with
    // no detachment shouldn't top the list just because you flipped to desc.
    if (av === null && bv === null) return tiebreak(a, b)
    if (av === null) return 1
    if (bv === null) return -1
    let cmp: number
    if (typeof av === 'string' && typeof bv === 'string') cmp = av.localeCompare(bv)
    else cmp = (av as number) < (bv as number) ? -1 : (av as number) > (bv as number) ? 1 : 0
    return cmp !== 0 ? cmp * mult : tiebreak(a, b)
  })
}

function tiebreak(a: OverdueRow, b: OverdueRow): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
