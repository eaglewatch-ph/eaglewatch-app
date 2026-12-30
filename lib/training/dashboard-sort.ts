// lib/training/dashboard-sort.ts
//
// PURE in-memory sort for the HR Training Dashboard rows. No `server-only` —
// the client wrapper runs this over `props.rows` before splitting into
// sections, because the whole row set is already in memory (the loader reads a
// view with no server-side ORDER BY hook worth threading a param through).
//
// Sorting MUST run over the full row set before per-section paging, otherwise
// page 2 of a section would be a slice of the unsorted array.

import type { SortState } from '@/lib/queue-page/sort'
import type { TrainingDashboardRow } from '@/lib/training/dashboard-loader'

/** Sort keys the dashboard supports, mapped to how their values compare.
 *  Keys mirror the sortable headers in training-dashboard-config.tsx —
 *  add a column there and a field here together, or the header goes inert.
 *  `state` has no header (sections already split by it) but old links carry it. */
export const TRAINING_SORT_KINDS: Record<string, 'text' | 'date' | 'number' | 'state'> = {
  fullName: 'text',
  curriculumName: 'text',
  detachmentName: 'text',
  dateHired: 'date',
  overallPct: 'number',
  lastActivityAt: 'date',
  daysStuck: 'number',
  state: 'state',
}

/** Severity order for the `state` key — most urgent first when ascending.
 *  Alphabetical would put "complete" on top, which reads backwards for a
 *  follow-up queue. (Within a section every row shares a state, so this only
 *  matters via the mobile Sort dropdown / a future flat view.) */
const STATE_ORDER: Record<string, number> = {
  overdue: 0,
  due_soon: 1,
  on_track: 2,
  complete: 3,
}

/** Comparable scalar for one row + sort key. `null` means "missing" and always
 *  sorts LAST, in either direction. */
function valueFor(row: TrainingDashboardRow, key: string): string | number | null {
  switch (TRAINING_SORT_KINDS[key]) {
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
    case 'number': {
      const v = (row as unknown as Record<string, unknown>)[key]
      return typeof v === 'number' && Number.isFinite(v) ? v : null
    }
    case 'state':
      return STATE_ORDER[row.state] ?? Number.MAX_SAFE_INTEGER
    default:
      return null
  }
}

/**
 * Return a NEW array sorted by `sort`. Unknown or absent sort → the input
 * order is preserved (returned as-is; callers must not mutate).
 *
 * Ties break on the composite row id (`employeeId:curriculumId`) so paging is
 * deterministic — the same guarantee `fetchAllRows`' unique tiebreak gives the
 * loader. Without it, two guards with the same detachment could swap places
 * between page 1 and page 2 of the same section.
 */
export function sortTrainingRows(
  rows: TrainingDashboardRow[],
  sort: SortState,
): TrainingDashboardRow[] {
  if (!sort || !(sort.key in TRAINING_SORT_KINDS)) return rows
  const mult = sort.dir === 'desc' ? -1 : 1
  return [...rows].sort((a, b) => {
    const av = valueFor(a, sort.key)
    const bv = valueFor(b, sort.key)
    // Missing values sink to the bottom regardless of direction — an unhired
    // guard shouldn't top the list just because you flipped to descending.
    if (av === null && bv === null) return tiebreak(a, b)
    if (av === null) return 1
    if (bv === null) return -1
    let cmp: number
    if (typeof av === 'string' && typeof bv === 'string') cmp = av.localeCompare(bv)
    else cmp = (av as number) < (bv as number) ? -1 : (av as number) > (bv as number) ? 1 : 0
    return cmp !== 0 ? cmp * mult : tiebreak(a, b)
  })
}

function tiebreak(a: TrainingDashboardRow, b: TrainingDashboardRow): number {
  const ak = `${a.employeeId}:${a.curriculumId}`
  const bk = `${b.employeeId}:${b.curriculumId}`
  return ak < bk ? -1 : ak > bk ? 1 : 0
}
