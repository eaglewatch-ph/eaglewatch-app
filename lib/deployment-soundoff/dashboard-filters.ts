// lib/deployment-soundoff/dashboard-filters.ts
//
// Pure, client-safe filter helpers shared by the admin Arrival Sound-offs
// surfaces (the dashboard page, the filter bar, AND the CSV export route) so all
// three resolve the status filter IDENTICALLY — "what I see is what I export".
//
// Default-view semantics (backlog small-item #2): a deployment officer landing
// with NO `status` param sees OVERDUE first (the things that need action). The
// dropdown still offers an explicit "All statuses" choice, encoded as the
// sentinel value `'all'` (distinct from an absent param, which means "use the
// default"). No server-only deps here — safe to import from the 'use client'
// filter bar.

export type ArrivalStatusFilter = 'pending' | 'overdue' | 'confirmed' | 'late'

/** The concrete status values (excludes the "all" sentinel + the absent default). */
export const ARRIVAL_STATUS_FILTERS: readonly ArrivalStatusFilter[] = [
  'pending',
  'overdue',
  'confirmed',
  'late',
]

/** Sentinel select value meaning "show every status" (≠ absent param). */
export const ALL_ARRIVAL_STATUSES = 'all'

/** The status a fresh landing (no param) resolves to — the officer's work queue. */
export const DEFAULT_ARRIVAL_STATUS: ArrivalStatusFilter = 'overdue'

/**
 * Resolve the EFFECTIVE status filter from a raw URL param.
 *   • a concrete status ('pending' | 'overdue' | 'confirmed' | 'late') → itself
 *   • 'all'                          → undefined (no status filter; show all)
 *   • absent / '' / anything else    → DEFAULT_ARRIVAL_STATUS ('overdue')
 * Returns `undefined` ONLY for the explicit "all" choice, so the page/export and
 * the reader agree on the default-overdue behavior.
 */
export function resolveArrivalStatusFilter(raw: string | undefined | null): ArrivalStatusFilter | undefined {
  if (raw === ALL_ARRIVAL_STATUSES) return undefined
  if (raw && (ARRIVAL_STATUS_FILTERS as readonly string[]).includes(raw)) {
    return raw as ArrivalStatusFilter
  }
  return DEFAULT_ARRIVAL_STATUS
}

/**
 * The value the filter-bar <select> should show for a raw param. Mirrors
 * `resolveArrivalStatusFilter` but keeps the 'all' sentinel visible (so the
 * dropdown can render "All statuses" as the selected option) and maps absent →
 * the default status.
 */
export function arrivalStatusSelectValue(raw: string | undefined | null): string {
  if (raw === ALL_ARRIVAL_STATUSES) return ALL_ARRIVAL_STATUSES
  if (raw && (ARRIVAL_STATUS_FILTERS as readonly string[]).includes(raw)) return raw
  return DEFAULT_ARRIVAL_STATUS
}

/** Dropdown options, in display order (All first, then default-most-useful). */
export const ARRIVAL_STATUS_SELECT_OPTIONS: { value: string; label: string }[] = [
  { value: ALL_ARRIVAL_STATUSES, label: 'All statuses' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'pending', label: 'Pending' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'late', label: 'Late (confirmed)' },
]

// --- Filter bar params ------------------------------------------------------

/**
 * The query string the Filter button navigates to: the four chosen filters, plus the user's `sort` and `per_page`
 * carried over from the CURRENT query. `page` (and any other stray param) is dropped so a new filter set starts at page 1.
 * Keeping `sort` matters: Filter used to drop it, so a guard-name sort silently snapped back to "most urgent".
 */
export function buildArrivalFilterParams(
  current: URLSearchParams,
  filters: { status: string; detachment: string; from: string; to: string },
): URLSearchParams {
  const next = new URLSearchParams()
  if (filters.status)     next.set('status', filters.status)
  if (filters.detachment) next.set('detachment', filters.detachment)
  if (filters.from)       next.set('from', filters.from)
  if (filters.to)         next.set('to', filters.to)
  const perPage = current.get('per_page')
  if (perPage) next.set('per_page', perPage)
  const sort = current.get('sort')
  if (sort) next.set('sort', sort)
  return next
}

// --- Sort -------------------------------------------------------------------
// Client-safe so the page, the client island (sortable headers / mobile sort
// dropdown), AND the export route all agree on the row order. `recent` is a
// programmatic order for non-admin readers (guard self-view / sweep) and is NOT
// URL-exposed; the admin table offers urgency (default) + name/detachment A–Z/Z–A.

export type ArrivalSort = 'urgency' | 'recent' | 'name_asc' | 'name_desc' | 'det_asc' | 'det_desc'

/** The URL-facing sort keys (excludes the programmatic `recent`). */
export type ArrivalTableSort = Exclude<ArrivalSort, 'recent'>

/** Fresh landing (no `sort` param) = most-overdue-first work queue. */
export const DEFAULT_ARRIVAL_SORT: ArrivalTableSort = 'urgency'

const ARRIVAL_TABLE_SORTS: readonly ArrivalTableSort[] = [
  'urgency',
  'name_asc',
  'name_desc',
  'det_asc',
  'det_desc',
]

/** Resolve the effective table sort from a raw URL param (absent / invalid →
 *  the default urgency order). */
export function resolveArrivalSort(raw: string | undefined | null): ArrivalTableSort {
  if (raw && (ARRIVAL_TABLE_SORTS as readonly string[]).includes(raw)) return raw as ArrivalTableSort
  return DEFAULT_ARRIVAL_SORT
}

/** Mobile sort dropdown options, in display order. */
export const ARRIVAL_SORT_SELECT_OPTIONS: { value: ArrivalTableSort; label: string }[] = [
  { value: 'urgency', label: 'Most urgent (default)' },
  { value: 'name_asc', label: 'Guard A–Z' },
  { value: 'name_desc', label: 'Guard Z–A' },
  { value: 'det_asc', label: 'Detachment A–Z' },
  { value: 'det_desc', label: 'Detachment Z–A' },
]
