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
