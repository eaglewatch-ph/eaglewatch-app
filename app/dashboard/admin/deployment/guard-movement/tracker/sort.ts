// Client-safe sorting for the Out-Guards / New-Guards tracker tables.
//
// The tracker loads EVERY row onto the page and paginates them in the browser
// (useTableState), so re-ordering needs no server round-trip — sorting happens
// here, instantly, against the already-loaded rows. (The queue/records/roster
// surfaces are server-paginated and still sort via the database; this module
// is only for the all-rows-client tracker.)
//
// Pure functions — no React, no server-only imports — so both the server page
// (which uses `compareCell` for its default ordering) and the client sections
// can share one comparator.

import type { Row } from '../GuardMovementSection'
import type { SortState } from '@/lib/movements/sort-state'
import type { MobileSortOption } from '@/components/tables/MobileSortSelect'

type SortKind = 'text' | 'date'

const SORT_KEYS: Record<string, { kind: SortKind; get: (r: Row) => string | null }> = {
  movement:   { kind: 'text', get: (r) => r.movement_type },
  detachment: { kind: 'text', get: (r) => r.detachment_name },
  name:       { kind: 'text', get: (r) => r.guard_name },
  start_date: { kind: 'date', get: (r) => r.effective_date || r.out_since || null },
  end_date:   { kind: 'date', get: (r) => r.expected_return },
}

/** The phone's Sort list: the same columns the table headers sort (the cards have no headers). Keys are the SORT_KEYS above. */
export const TRACKER_SORT_OPTIONS: MobileSortOption[] = [
  { key: 'movement', label: 'Movement', kind: 'text' }, { key: 'name', label: 'Guard', kind: 'text' },
  { key: 'detachment', label: 'Detachment', kind: 'text' }, { key: 'start_date', label: 'Date', kind: 'date' },
]

// Compare two raw cell values for a column kind, honouring direction. Missing
// values always sort to the end (NOT flipped by `dir`) so a single null-date
// row can't leapfrog to the top in ascending order. Text is case-insensitive
// (A–Z); dates compare the YYYY-MM-DD prefix.
export function compareCell(a: string | null, b: string | null, kind: SortKind, dir: 1 | -1): number {
  const aMissing = a == null || a === ''
  const bMissing = b == null || b === ''
  if (aMissing && bMissing) return 0
  if (aMissing) return 1
  if (bMissing) return -1
  const cmp = kind === 'date'
    ? a.slice(0, 10).localeCompare(b.slice(0, 10))
    : a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true })
  return cmp * dir
}

// Sort a bucket's rows by the active sort. Ties break on guard name → id so the
// order is fully deterministic (an arbitrary edit-time order made a row appear
// to "jump" within its date group). Returns the input untouched when unsorted.
export function sortTrackerRows<T extends Row>(rows: T[], sort: SortState): T[] {
  if (!sort) return rows
  const spec = SORT_KEYS[sort.key]
  if (!spec) return rows
  const dir = sort.dir === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const primary = compareCell(spec.get(a), spec.get(b), spec.kind, dir)
    if (primary !== 0) return primary
    const byName = (a.guard_name ?? '').localeCompare(b.guard_name ?? '', 'en', { sensitivity: 'base' })
    if (byName !== 0) return byName
    return (a.id ?? '').localeCompare(b.id ?? '')
  })
}

// Header-click cycle: unsorted → asc → desc → unsorted.
export function cycleSort(current: SortState, key: string): SortState {
  if (!current || current.key !== key) return { key, dir: 'asc' }
  if (current.dir === 'asc') return { key, dir: 'desc' }
  return null
}

// localStorage round-trip for the persisted sort (survives refresh, no URL).
export function parseStoredSort(raw: string | null): SortState {
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    if (v && typeof v.key === 'string' && (v.dir === 'asc' || v.dir === 'desc')) return v
  } catch { /* ignore malformed */ }
  return null
}
