// lib/training/refresher-sort.ts
//
// PURE in-memory sort for the HR Training "Refreshers" lens rows. Twin of
// dashboard-sort.ts — no `server-only`, because the client wrapper runs this
// over `props.rows` before splitting into sections (the whole row set is
// already in memory; only `det` narrows the server query).
//
// Sorting MUST run over the full row set before per-section paging, otherwise
// page 2 of a section would be a slice of the unsorted array.

import type { SortState } from '@/lib/queue-page/sort'
import type { RefresherDueRow } from '@/lib/training/recert-admin'

/** Sort keys the lens supports, mapped to how their values compare.
 *  Keys mirror `ColumnDef.sortable.key` in refresher-lens-config.tsx —
 *  add a column there and a field here together, or the header goes inert. */
export const REFRESHER_SORT_KINDS: Record<string, 'text' | 'date' | 'state'> = {
  fullName: 'text',
  moduleTitle: 'text',
  detachmentName: 'text',
  clientName: 'text',
  completedAt: 'date',
  dueAt: 'date',
  recertState: 'state',
}

/** Severity order for the `recertState` key — most urgent first when ascending.
 *  Alphabetical would put "due_soon" above "overdue", which reads backwards for
 *  a follow-up queue. (Within a section every row shares a state, so this only
 *  matters via the mobile Sort dropdown.) */
const STATE_ORDER: Record<string, number> = {
  overdue: 0,
  due_soon: 1,
  up_to_date: 2,
}

/** Comparable scalar for one row + sort key. `null` means "missing" and always
 *  sorts LAST, in either direction. */
function valueFor(row: RefresherDueRow, key: string): string | number | null {
  switch (REFRESHER_SORT_KINDS[key]) {
    case 'text': {
      const v = (row as unknown as Record<string, unknown>)[key]
      return typeof v === 'string' && v.trim() !== '' ? v.toLowerCase() : null
    }
    case 'date': {
      const v = (row as unknown as Record<string, unknown>)[key]
      if (typeof v !== 'string' || v === '') return null
      const t = Date.parse(v)
      return Number.isNaN(t) ? null : t
    }
    case 'state':
      return STATE_ORDER[row.recertState] ?? Number.MAX_SAFE_INTEGER
    default:
      return null
  }
}

/**
 * Return a NEW array sorted by `sort`. Unknown or absent sort → the input
 * order is preserved (returned as-is; callers must not mutate).
 *
 * Ties break on `completionId` (the row's unique id) so paging is
 * deterministic — the same guarantee `fetchAllRows`' unique tiebreak gives the
 * loader. Without it two guards at the same detachment could swap places
 * between page 1 and page 2 of the same section.
 */
export function sortRefresherRows(
  rows: RefresherDueRow[],
  sort: SortState,
): RefresherDueRow[] {
  if (!sort || !(sort.key in REFRESHER_SORT_KINDS)) return rows
  const mult = sort.dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const av = valueFor(a, sort.key)
    const bv = valueFor(b, sort.key)
    // Missing values sink to the bottom regardless of direction — a guard with
    // no client shouldn't top the list just because you flipped to descending.
    if (av === null && bv === null) return tiebreak(a, b)
    if (av === null) return 1
    if (bv === null) return -1
    let cmp: number
    if (typeof av === 'string' && typeof bv === 'string') cmp = av.localeCompare(bv)
    else cmp = (av as number) < (bv as number) ? -1 : (av as number) > (bv as number) ? 1 : 0
    return cmp !== 0 ? cmp * mult : tiebreak(a, b)
  })
}

function tiebreak(a: RefresherDueRow, b: RefresherDueRow): number {
  return a.completionId < b.completionId ? -1 : a.completionId > b.completionId ? 1 : 0
}
