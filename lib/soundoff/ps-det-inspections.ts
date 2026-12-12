// lib/soundoff/ps-det-inspections.ts
//
// Which sa_inspections_planet_sports_det rows a viewer sees. The Planet Sports
// detachment list AND the "Older detachment inspections (N)" link on the
// Planet Sports tab both go through this, so the count can never disagree
// with the list it opens.
//
// Deliberately NOT filtered by the detachment's current status: every prod row
// sits at a site that is now terminated or single_post (2026-10-05), so a
// status filter hid all 10 — the single-post lists never filtered rows that way.

import { phtDateOf } from '@/lib/datetime/pht'

export type ScopableQuery = {
  is(col: string, v: null): ScopableQuery
  eq(col: string, v: string): ScopableQuery
}

export function scopePsDetInspections<Q extends ScopableQuery>(
  query: Q,
  viewer: { userId: string; isElevated: boolean },
): Q {
  let q = query.is('deleted_at', null) as Q
  if (!viewer.isElevated) q = q.eq('submitted_by', viewer.userId) as Q
  return q
}

/** From/To filter on the detachment list. Compares the MANILA day of the report's
 *  inspection instant (`inspectionInstant`: the visit start for a dated row, the
 *  filing time for an undated one). The list displays Manila time, and
 *  `slice(0, 10)` (the old check) is the UTC day, which drops 00:00–08:00 PHT reports. */
export function matchesPhtDateRange(instant: string, from: string, to: string): boolean {
  const day = phtDateOf(instant)
  if (from && day < from) return false
  if (to && day > to) return false
  return true
}

/** Options for the detachment filter: the operational sites UNION every site
 *  that appears in the rows being listed. The operational list alone was empty
 *  on prod (all 10 rows sit at terminated / single_post sites), so the rows
 *  could not be filtered by their own site. De-duplicated by id (the
 *  operational entry wins), sorted by name like the query's `.order('name')`. */
export function detachmentFilterOptions(
  operational: { id: string; name: string }[],
  rows: { detachment_id: string | null; detachments: { name: string } | null }[],
): { id: string; name: string }[] {
  const byId = new Map<string, { id: string; name: string }>()
  for (const o of operational) byId.set(o.id, { id: o.id, name: o.name })
  for (const r of rows) {
    if (!r.detachment_id || byId.has(r.detachment_id)) continue
    byId.set(r.detachment_id, { id: r.detachment_id, name: r.detachments?.name ?? 'Unknown site' })
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
}
