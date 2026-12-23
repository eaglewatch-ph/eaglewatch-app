// Profile tab names, the server-loaded subset and the `?tab=` parser.
// Pure (no 'use client'): the client frame (EmployeeProfile) and the server
// loader (page.tsx) both import it, so a `?tab=` value that activates a tab
// on the client always loads that tab's panel on the server.

// "Supervisor Profile" is a placeholder slot — its label is swapped to
// "SA Profile" at render time when the employee is a Security Assistant.
// The content is the same (shared supervisor_profiles table), only the
// tab name changes for clarity.
export const TABS = [
  'Overview',
  'Guard Profiling',
  'Detailed History per Employment',
  'Personal',
  'Employment',
  'Supervisor Profile',
  'Training',
  'Movement History',
  'Site History',
  'Duty History',
  'Duty Pattern',
  'Deviations',
  'Work Experience',
  'Appraisals',
  'Background Investigation',
  'Uniform Releases',
  'Discipline Information',
  'Offenses & Warnings',
  'AWOL',
  'Accessibility',
  '201 Files',
  // Memorandums stays a placeholder per the Batch 6e plan note —
  // Group A/B/C of the memorandums expansion is a separate workstream.
  'Memorandums',
  'Other',
]


// Tabs whose content is loaded by the server (heavy data fetch). Clicking
// these tabs pushes `?tab=<slug>` to the URL so the parent page.tsx can
// fetch the data; the rest of the tabs swap content with pure client state
// (instant, no network). The slug is also accepted as `?tab=Deviations`
// (display label) for backwards-compat with old links.
export const SERVER_TABS = new Set(['Deviations', 'Duty Pattern', 'Movement History', 'Site History', 'Duty History', 'Discipline Information', 'Offenses & Warnings', 'Work Experience', 'Appraisals', 'Background Investigation', 'Uniform Releases', '201 Files', 'AWOL', 'Accessibility'])
export const SERVER_TAB_SLUG: Record<string, string> = {
  'Deviations': 'deviations',
  'Duty Pattern': 'duty-pattern',
  'Movement History': 'movement-history',
  'Site History': 'site-history',
  'Duty History': 'duty-history',
  'Discipline Information': 'discipline-information',
  'Work Experience': 'work-experience',
  'Appraisals': 'appraisals',
  'Background Investigation': 'background-investigation',
  'Uniform Releases': 'uniform-releases',
  '201 Files': 'documents',
  'AWOL': 'awol-cases',
  'Offenses & Warnings': 'offenses',
  'Accessibility': 'accessibility',
}


// Normalize a `?tab=` value into a canonical display label that matches an
// entry in TABS. Accepts both spaced display labels ("Duty Pattern") and
// slug forms ("duty-pattern", "duty_pattern", "deviations"). Returns null
// when the value doesn't match anything.
export function normalizeTabParam(value: string | null): string | null {
  if (!value) return null
  const lower = value.toLowerCase().replace(/[\s_]+/g, '-')
  // The tab was called 'Documents & Expiries' before it became '201 Files';
  // old bookmarks carrying the old label keep opening it.
  if (value.toLowerCase() === 'documents & expiries') return '201 Files'
  for (const tab of TABS) {
    if (tab.toLowerCase() === value.toLowerCase()) return tab
    if (tab.toLowerCase().replace(/\s+/g, '-') === lower) return tab
  }
  // Some tabs use an explicit slug that isn't just the space-dashed label
  // (e.g. '201 Files' → 'documents'); resolve those via the map so
  // deep-links / refreshes on ?tab=<slug> activate the right tab.
  for (const [label, slug] of Object.entries(SERVER_TAB_SLUG)) {
    if (slug === lower) return label
  }
  return null
}

/** The slug of the server-loaded tab a raw `?tab=` value names, or null when
 *  it is a client-only tab or unknown. Accepts labels, dashed labels and slugs. */
export function serverTabSlugFromParam(value: string | null | undefined): string | null {
  const label = normalizeTabParam(value ?? null)
  if (!label || !SERVER_TABS.has(label)) return null
  return SERVER_TAB_SLUG[label] ?? null
}
