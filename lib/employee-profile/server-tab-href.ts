// lib/employee-profile/server-tab-href.ts
//
// Pure helper for building employee-profile URLs that switch between the
// server-rendered tabs (Deviations / Duty Pattern / Movement History /
// Duty History / Discipline Information / Documents & Expiries) while
// preserving everything else in the URL except the stale server-tab-specific params.
//
// Why this exists: a plain relative href like `?tab=discipline-information`
// would CLOBBER every other query param on Link navigation. This helper
// builds the full path + querystring carrying the surviving params.

export type ServerTabSlug =
  | 'deviations'
  | 'duty-pattern'
  | 'movement-history'
  | 'site-history'
  | 'duty-history'
  | 'discipline-information'
  | 'work-experience'
  | 'appraisals'
  | 'background-investigation'
  | 'documents'
  | 'uniform-releases'
  | 'awol-cases'
  | 'offenses'
  | 'accessibility'

/** Query params scoped to a single profile tab — strip when navigating tabs.
 *  Shared by buildServerTabHref's per-slug conditional deletes below and by
 *  any other call site that strips the same set (e.g. the experience-chip
 *  href on the profile header, the client-side tab-switch handler). */
export const TAB_SCOPED_PARAMS = ['periodStart', 'periodEnd', 'around', 'mh_year', 'dh_year', 'issue', 'add', 'edit'] as const

/**
 * Build a URL that switches to a server-data tab while preserving the rest
 * of the search-param state. Drops every server-tab-specific param that
 * doesn't belong to the target tab so stale scope (e.g. `around` from Duty
 * Pattern) never leaks into the new tab.
 *
 * `extraSet` lets the caller add/override params on top of the result
 * (e.g. `{ issue: '1' }` to deep-link into the Issue-Discipline form).
 */
export function buildServerTabHref(
  pathname: string,
  current: URLSearchParams,
  targetSlug: ServerTabSlug,
  extraSet?: Record<string, string>,
): string {
  const params = new URLSearchParams(current.toString())
  params.set('tab', targetSlug)
  // Generic per-record-tab "show add form" flag — never carry it across a tab switch.
  params.delete('add')
  params.delete('edit')
  if (targetSlug !== 'deviations') {
    params.delete('periodStart')
    params.delete('periodEnd')
  }
  if (targetSlug !== 'duty-pattern')           params.delete('around')
  if (targetSlug !== 'movement-history')       params.delete('mh_year')
  if (targetSlug !== 'duty-history')           params.delete('dh_year')
  if (targetSlug !== 'discipline-information') params.delete('issue')
  for (const [k, v] of Object.entries(extraSet ?? {})) params.set(k, v)
  return `${pathname}?${params.toString()}`
}
