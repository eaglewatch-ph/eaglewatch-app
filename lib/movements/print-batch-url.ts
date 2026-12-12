// lib/movements/print-batch-url.ts
//
// The URL of the one-window batch print route (spec §5.7) and its inverse. Client-safe: no server imports.
//
//   ids mode     /print-batch?ids=a,b
//   filter mode  /print-batch?filter=<encodeURIComponent(JSON)>&excluded=<a,b>
//
// The ids and excluded lists travel in the URL, so they are capped (house rule: no 100+ ids per request URL —
// Vercel truncates long URLs). That cap is separate from the route's server-side 200-PRINTABLE-row cap
// (GM_BULK_CAP, applied by resolveGmRows(…, 'print') after eligibility).

import type { BulkSelection, SerializedFilter } from '@/components/admin/queue-page/bulk-selection'

export const PRINT_BATCH_PATH = '/dashboard/admin/deployment/guard-movement/print-batch'

/** Most ids (ticked) or excluded ids (select-all-then-untick) the print URL may carry. The ONLY definition of 100. */
export const PRINT_BATCH_URL_ID_CAP = 100

export const PRINT_WINDOW_BLOCKED = 'The print window was blocked — allow pop-ups for this site and try again.'
export const PRINT_BATCH_INVALID_LINK = 'This print link is invalid.'
/** Skipped-row reason for a ticked id with no row any more (deleted, or not visible to this admin). */
/** Skipped rows the batch view lists on screen; the page sends only this many plus the total. */
export const PRINT_BATCH_SKIPPED_SHOWN = 50
export const PRINT_BATCH_NOT_FOUND = 'No longer found'

const tooManyTicked = (n: number) =>
  `Too many rows ticked to print at once (${n}). Untick some, or use "Select all matching".`
const tooManyUnticked = (n: number) =>
  `Too many rows unticked to print at once (${n}). Narrow the filter instead.`

export function printBatchUrl(selection: BulkSelection): { ok: true; url: string } | { ok: false; error: string } {
  if (selection.mode === 'ids') {
    const ids = Array.from(new Set(selection.ids.filter(Boolean)))
    if (ids.length === 0) return { ok: false, error: 'No rows selected to print.' }
    if (ids.length > PRINT_BATCH_URL_ID_CAP) return { ok: false, error: tooManyTicked(ids.length) }
    return { ok: true, url: `${PRINT_BATCH_PATH}?ids=${ids.map(encodeURIComponent).join(',')}` }
  }
  const excluded = Array.from(new Set(selection.excludedIds.filter(Boolean)))
  if (excluded.length > PRINT_BATCH_URL_ID_CAP) return { ok: false, error: tooManyUnticked(excluded.length) }
  let url = `${PRINT_BATCH_PATH}?filter=${encodeURIComponent(JSON.stringify(selection.filter))}`
  if (excluded.length > 0) url += `&excluded=${excluded.map(encodeURIComponent).join(',')}`
  return { ok: true, url }
}

type Param = string | string[] | undefined

/** Inverse of `printBatchUrl`, for the route. Anything malformed — both modes at once, a repeated param, bad JSON,
 *  a non-object filter, a list over the URL cap — is `{ ok: false }`: the route says "This print link is invalid."
 *  The filter's own shape is validated later by the resolver (deserializeGmFilter). */
export function parsePrintBatchParams(
  sp: { ids?: Param; filter?: Param; excluded?: Param },
): { ok: true; selection: BulkSelection } | { ok: false } {
  const one = (v: Param): string | undefined | null => (Array.isArray(v) ? null : v)
  const ids = one(sp.ids)
  const filter = one(sp.filter)
  const excluded = one(sp.excluded)
  if (ids === null || filter === null || excluded === null) return { ok: false }
  const list = (v: string) => Array.from(new Set(v.split(',').map((x) => x.trim()).filter(Boolean)))

  if (ids !== undefined) {
    if (filter !== undefined || excluded !== undefined) return { ok: false }
    const parsed = list(ids)
    if (parsed.length === 0 || parsed.length > PRINT_BATCH_URL_ID_CAP) return { ok: false }
    return { ok: true, selection: { mode: 'ids', ids: parsed } }
  }
  if (filter === undefined) return { ok: false }
  let parsedFilter: unknown
  try {
    parsedFilter = JSON.parse(filter)
  } catch {
    return { ok: false }
  }
  if (!parsedFilter || typeof parsedFilter !== 'object' || Array.isArray(parsedFilter)) return { ok: false }
  const excludedIds = excluded === undefined ? [] : list(excluded)
  if (excludedIds.length > PRINT_BATCH_URL_ID_CAP) return { ok: false }
  return { ok: true, selection: { mode: 'filter', filter: parsedFilter as SerializedFilter, excludedIds } }
}
