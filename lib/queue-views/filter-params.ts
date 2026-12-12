// lib/queue-views/filter-params.ts
// Pure helpers for capturing the filter-relevant URL params of a queue page.
// Shared by the SavedViews client component and the server-side default-apply
// reader so both agree on what counts as a "filter".

// Params that are pagination / transient / control — NOT part of a filter view.
const EXCLUDED = new Set(['per_page', 'row', 'view'])

export function isExcluded(key: string): boolean {
  return EXCLUDED.has(key) || key.endsWith('_page')
}

/** Capture the current filter params as a stable (sorted) querystring. */
export function captureFilters(sp: URLSearchParams): string {
  const out = new URLSearchParams()
  const keys = [...sp.keys()].filter((k) => !isExcluded(k)).sort()
  for (const k of keys) {
    for (const v of sp.getAll(k)) out.append(k, v)
  }
  return out.toString()
}

/** True when at least one non-excluded (filter) param is present. */
export function hasFilterParams(sp: URLSearchParams): boolean {
  for (const k of sp.keys()) {
    if (!isExcluded(k)) return true
  }
  return false
}
