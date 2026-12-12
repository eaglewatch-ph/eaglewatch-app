// lib/post-proposals/posts-vs-idof-filter.ts — client-safe pure helpers for
// the Posts vs IDOF tab. `SiteRow` type import is `import type` only — it
// erases at compile time, so this file carries no runtime dependency on the
// server-only ./posts-vs-idof module and can be imported from PostsVsIdofTable
// ('use client') and page.tsx alike.
import type { SiteRow } from './posts-vs-idof'

export type SiteBucket = SiteRow['bucket']
export type DarFilter = 'all' | 'yes' | 'no'

export type SiteFilters = {
  bucket?: SiteBucket | null
  client?: string | null
  dar?: DarFilter
  q?: string | null
}

/** Filters the full site list by bucket / client / DAR flag / free-text search
 *  (site name or client name, case-insensitive substring). */
export function filterSites(rows: SiteRow[], filters: SiteFilters): SiteRow[] {
  const q = filters.q?.trim().toLowerCase() || null
  return rows.filter((r) => {
    if (filters.bucket && r.bucket !== filters.bucket) return false
    if (filters.client && r.client !== filters.client) return false
    if (filters.dar === 'yes' && !r.darEnabled) return false
    if (filters.dar === 'no' && r.darEnabled) return false
    if (q && !r.name.toLowerCase().includes(q) && !(r.client ?? '').toLowerCase().includes(q)) return false
    return true
  })
}

/** Bucket counts over a row set — the page passes the FULL (unfiltered-by-bucket)
 *  set so a bucket's chip count doesn't collapse to 0 once it's selected. */
export function bucketCounts(rows: SiteRow[]): Record<SiteBucket, number> {
  const out: Record<SiteBucket, number> = { mismatch: 0, matches: 0, not_set_up: 0, no_idof: 0 }
  for (const r of rows) out[r.bucket]++
  return out
}

export type Page<T> = { rows: T[]; page: number; totalPages: number; total: number }

/** Clamps `page` into [1, totalPages] so an out-of-range URL page param (e.g.
 *  after a filter shrinks the result set) degrades to the last page instead
 *  of returning an empty slice. */
export function paginate<T>(rows: T[], page: number, perPage = 25): Page<T> {
  const total = rows.length
  const totalPages = Math.max(1, Math.ceil(total / perPage))
  const safePage = Math.min(Math.max(1, page || 1), totalPages)
  const start = (safePage - 1) * perPage
  return { rows: rows.slice(start, start + perPage), page: safePage, totalPages, total }
}
