// Shareable-workbench URL helper.
//
// The CaseExplorer filters are pure client state. To make a filtered view
// shareable / bookmarkable we mirror that state into the address bar via the
// History API (`window.history.replaceState`) — NOT `router.replace`, which
// would trigger a soft navigation and needlessly re-run the server page +
// refetch every row (the page loads ALL cases for the window and filters
// in-browser). This module holds the pure string-merge so it can be unit
// tested without a DOM / router.

export type WorkbenchFilters = {
  /** Active tab; 'deviation' is the default and is NOT written to the URL. */
  tab: 'deviation' | 'rbtd'
  /** Free-text search. */
  q: string
  /** Deviation status filter ('' = All). */
  status: string
  /** Deviation source filter ('' = All). */
  source: string
  /** Detachment filter (detachment id, '' = All). */
  det: string
  /** "Filed by" filer filter (profile id, '' = All). */
  sup: string
  /** Sort, serialized as `key:dir` ('' = default newest-first). Display-only —
   *  the export does NOT read it (its order is set by the query). */
  sort: string
}

// Keys the workbench owns and writes back to the URL. Everything else in the
// query string (notably `months` and the `case` drawer deep-link) is preserved
// untouched on every merge.
export const WORKBENCH_URL_KEYS = ['tab', 'q', 'status', 'source', 'det', 'sup', 'sort'] as const

/**
 * Merge the current workbench filter state into an existing query string and
 * return the new query string (no leading '?'). Default / empty values are
 * omitted so a shared URL stays clean — the active tab is only persisted when
 * it's the non-default 'rbtd', and empty search / selects are dropped. Params
 * the workbench doesn't own (e.g. `months`, `case`) are carried over verbatim.
 */
export function buildWorkbenchSearch(currentSearch: string, f: WorkbenchFilters): string {
  const params = new URLSearchParams(currentSearch)
  const setOrDelete = (key: string, value: string) => {
    if (value) params.set(key, value)
    else params.delete(key)
  }
  setOrDelete('tab', f.tab === 'rbtd' ? 'rbtd' : '')
  setOrDelete('q', f.q.trim())
  setOrDelete('status', f.status)
  setOrDelete('source', f.source)
  setOrDelete('det', f.det)
  setOrDelete('sup', f.sup)
  setOrDelete('sort', f.sort)
  return params.toString()
}
