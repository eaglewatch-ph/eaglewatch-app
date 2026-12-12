// lib/guard-requests/records-params.ts
//
// URL search-param parsing for the guard-requests records loader — the
// `rq_`-prefixed sibling of lib/movements/records-params.ts (`mv_`), shared
// by the URL that also carries the movements table's params on the
// supervisors-portal Movements & Requests tab (Task 9). Unlike the movements
// params there's no `det` field: the requests reader is always scoped via a
// caller-supplied `scopeIds` allowlist (an officer's portfolio), never a
// single-detachment dropdown.

import { parseSort, type SortState } from '@/lib/queue-page/sort'

export const REQUEST_PAGE_SIZE_OPTIONS = [25, 50, 100, 200]
export const REQUEST_DEFAULT_PAGE_SIZE = 25

export type RequestRecordsParams = {
  q: string
  type: string
  status: string
  startDate: string
  endDate: string
  page: number
  pageSize: number
  sort: SortState
}

/**
 * Parse a raw `searchParams` object into typed, defaulted request-records
 * params.
 *
 * @param sp raw searchParams (values are `string | undefined`, as Next.js
 *   hands them)
 * @param prefix param-name prefix, e.g. `'rq_'` for the portal page's
 *   requests table (which shares the URL with a sibling movements table
 *   under `mv_`). `''` (default) reads unprefixed params.
 * @param defaultPageSize fallback page size when `pageSize` is missing/invalid.
 */
export function parseRequestRecordsParams(
  sp: Record<string, string | undefined>,
  prefix = '',
  defaultPageSize = REQUEST_DEFAULT_PAGE_SIZE,
): RequestRecordsParams {
  const get = (k: string) => sp[`${prefix}${k}`]
  const rawSize = parseInt(get('pageSize') ?? String(defaultPageSize), 10)
  return {
    q: (get('q') ?? '').trim(),
    type: get('type') ?? '',
    status: get('status') ?? '',
    startDate: get('startDate') ?? '',
    endDate: get('endDate') ?? '',
    page: Math.max(1, parseInt(get('page') ?? '1', 10) || 1),
    pageSize: REQUEST_PAGE_SIZE_OPTIONS.includes(rawSize) ? rawSize : defaultPageSize,
    sort: parseSort(get('sort')),
  }
}
