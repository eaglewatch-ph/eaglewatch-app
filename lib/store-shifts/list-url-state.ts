// lib/store-shifts/list-url-state.ts
//
// Pure URL helpers for the store-shifts Dashboard's client-only lists (store
// list `page`, SA workload `wpage`). A list reconciles against the URL by
// comparing ONLY the keys it owns — so a ?from/?to/?asof/?as navigation (owned by
// the date bars / SA picker) never re-seeds the list or wipes the search box,
// while Back/Forward that changes an owned key still does.

export const STORE_LIST_PAGE_KEY = 'page'
export const WORKLOAD_PAGE_KEY = 'wpage'

/** Stable string of the owned keys' values (sorted), for equality checks. */
export function ownedSubset(sp: URLSearchParams, keys: readonly string[]): string {
  const out = new URLSearchParams()
  for (const k of [...keys].sort()) for (const v of sp.getAll(k)) out.append(k, v)
  return out.toString()
}

/** 1-based; missing / non-integer / < 1 → 1. Out-of-range is clamped at render (paginate). */
export function parsePageParam(sp: URLSearchParams, key: string): number {
  const raw = sp.get(key)
  if (raw == null) return 1
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 ? n : 1
}

/** Page 1 is the default and is never written. */
export function writePageParam(sp: URLSearchParams, key: string, page: number): void {
  if (page <= 1) sp.delete(key)
  else sp.set(key, String(page))
}

export function paginate<T>(rows: T[], page: number, pageSize: number) {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const safePage = Math.min(Math.max(1, page), pageCount)
  const start = (safePage - 1) * pageSize
  return { slice: rows.slice(start, start + pageSize), safePage, pageCount, start }
}

/** Server `searchParams` object → query string, every key preserved. */
export function searchParamsToQuery(sp: Record<string, string | string[] | undefined>): string {
  const out = new URLSearchParams()
  for (const [k, v] of Object.entries(sp)) {
    if (v === undefined) continue
    for (const one of Array.isArray(v) ? v : [v]) out.append(k, one)
  }
  return out.toString()
}
