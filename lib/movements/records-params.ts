// lib/movements/records-params.ts
//
// URL search-param parsing for the movement records loader, shared by the
// admin Records page (unprefixed, `det`/no scope) and the supervisors-portal
// equivalent (`mv_`-prefixed, detachment-scoped — see lib/movements/records-query.ts).

import { parseSort, type SortState } from './sort-state'

export const MOVEMENT_PAGE_SIZE_OPTIONS = [25, 50, 100, 200]
export const MOVEMENT_DEFAULT_PAGE_SIZE = 50

export type MovementRecordsParams = {
  q: string
  det: string
  type: string
  status: string
  startDate: string
  endDate: string
  /** `trainingGap=1` narrows to rows with a non-null `training_warning`
   *  snapshot (assignment_order movements filed with an incomplete or
   *  overdue enforced-training requirement). Boolean toggle, not a select —
   *  absent/any-other-value = off. */
  trainingGap: boolean
  page: number
  pageSize: number
  sort: SortState
}

/**
 * Parse a raw `searchParams` object into typed, defaulted records params.
 *
 * @param sp raw searchParams (values are `string | undefined`, as Next.js hands them)
 * @param prefix param-name prefix, e.g. `'mv_'` for the portal page's movements
 *   table (which shares the URL with a sibling requests table under `rq_`).
 *   `''` (default) reads unprefixed admin-page params.
 * @param defaultPageSize fallback page size when `pageSize` is missing/invalid.
 */
export function parseMovementRecordsParams(
  sp: Record<string, string | undefined>,
  prefix = '',
  defaultPageSize = MOVEMENT_DEFAULT_PAGE_SIZE,
): MovementRecordsParams {
  const get = (k: string) => sp[`${prefix}${k}`]
  const rawSize = parseInt(get('pageSize') ?? String(defaultPageSize), 10)
  return {
    q: (get('q') ?? '').trim(),
    det: get('det') ?? '',
    type: get('type') ?? '',
    status: get('status') ?? '',
    startDate: get('startDate') ?? '',
    endDate: get('endDate') ?? '',
    trainingGap: get('trainingGap') === '1',
    page: Math.max(1, parseInt(get('page') ?? '1', 10) || 1),
    pageSize: MOVEMENT_PAGE_SIZE_OPTIONS.includes(rawSize) ? rawSize : defaultPageSize,
    sort: parseSort(get('sort')),
  }
}
