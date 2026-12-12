// Shared sort-state parsing for queue-page-shell consumers.
//
// The shell renders sortable column headers (ColumnDef.sortable.key) and calls
// onSortCommit(key, dir); consumers persist that as a `?sort=key:dir` URL param.
// Both the client wrapper (to reflect the active chevron) and the server page
// (to apply the ORDER BY / in-memory sort) parse it with `parseSort`.
//
// Guard Movement has its own local copy (sortState.ts) predating this module;
// new consumers should import from here.

export type SortDir = 'asc' | 'desc'
export type SortState = { key: string; dir: SortDir } | null

// `raw` is a URL search param: Next.js passes a repeated param (`?sort=a&sort=b`)
// as an array, so anything that is not a single string means the default sort.
export function parseSort(raw: string | string[] | undefined | null): SortState {
  if (!raw || typeof raw !== 'string') return null
  const [key, dir] = raw.split(':')
  if (!key) return null
  if (dir !== 'asc' && dir !== 'desc') return null
  return { key, dir }
}
