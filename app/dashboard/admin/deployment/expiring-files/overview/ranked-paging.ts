// app/dashboard/admin/deployment/expiring-files/overview/ranked-paging.ts
// Pure paging helpers of the Expired — by detachment table (RankedSection): page size options, the URL forms (?dpage= / ?dper=, defaults
// omitted) and their allowlist parsers. No clock, no server or client imports.

import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'

/** "All" is one page holding every row; a number so it rides the shared PaginationFooter's numeric per-page select. */
export const RANKED_ALL_PER_PAGE = 100000
export const DEFAULT_RANKED_PER_PAGE = DEFAULT_TABLE_PER_PAGE
export const RANKED_PER_PAGE_OPTIONS: number[] = [...TABLE_PER_PAGE_OPTIONS, RANKED_ALL_PER_PAGE]

export const rankedPerPageLabel = (n: number): string => (n === RANKED_ALL_PER_PAGE ? 'All' : String(n))

/** ?dper= (10 | 15 | 25 | 50 | 100 | all) -> page size; anything else (absent, unknown, a hand-edited value) is the default. */
export function parseRankedPerPage(raw: string | null | undefined): number {
  if (raw === 'all') return RANKED_ALL_PER_PAGE
  const n = Number(raw)
  return RANKED_PER_PAGE_OPTIONS.includes(n) && n !== RANKED_ALL_PER_PAGE ? n : DEFAULT_RANKED_PER_PAGE
}

/** The ?dper= value for a page size; '' = the default (param omitted). */
export function formatRankedPerPage(n: number): string {
  if (n === DEFAULT_RANKED_PER_PAGE) return ''
  return n === RANKED_ALL_PER_PAGE ? 'all' : String(n)
}

/** ?dpage= -> 1-based page, or null when absent / not a positive whole number (the caller then picks its own landing page). */
export function parseRankedPage(raw: string | null | undefined): number | null {
  if (raw == null || raw === '') return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : null
}
