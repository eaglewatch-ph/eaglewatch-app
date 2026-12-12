// lib/reports/incident-deeplink.ts
// Deep-linking for the Critical Incident quick-look sheet. Opening
// `${INCIDENT_LIST_PATH}?view=<id>` lands on the incident queue with the
// quick-look sheet open on that incident. Used by:
//   - the sheet's "Copy link" button (absolute URL)
//   - the dashboard Critical Incidents pill rows (relative path)
//   - IncidentDashboard, to initialise the open sheet from the URL on load.

export const INCIDENT_LIST_PATH = '/dashboard/reports/securityassistant/critical-incident'
export const INCIDENT_VIEW_PARAM = 'view'

/** Relative deep-link path that opens the quick-look sheet for `id`. */
export function incidentViewPath(id: string): string {
  return `${INCIDENT_LIST_PATH}?${INCIDENT_VIEW_PARAM}=${encodeURIComponent(id)}`
}

/** Absolute shareable URL for the "Copy link" action. `origin` has no trailing slash. */
export function incidentShareUrl(origin: string, id: string): string {
  return `${origin}${incidentViewPath(id)}`
}

/** The minimal shape needed to resolve a deep-linked incident's prev/next scope. */
export interface IncidentSection {
  id: string
  status: string
}

export interface IncidentViewState {
  id: string
  /** Ordered ids of the same status bucket — the prev/next scope. */
  orderedIds: string[]
}

/**
 * Resolve the open-sheet state for a deep-linked incident `id`. Prev/next is
 * scoped to the same status bucket (Active / Resolved & Pending / Email Sent),
 * mirroring how the queue groups its sections. Returns null when `id` is empty
 * or not present in the records the viewer can see.
 */
export function viewStateForId(
  records: readonly IncidentSection[],
  id: string | null | undefined,
): IncidentViewState | null {
  if (!id) return null
  const target = records.find((r) => r.id === id)
  if (!target) return null
  const orderedIds = records.filter((r) => r.status === target.status).map((r) => r.id)
  return { id, orderedIds }
}
