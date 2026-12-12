// Pure geocode-batch scope model — the predicate that decides which active,
// non-manual detachments a given scope (re)geocodes. Extracted from the
// 'use server' geocode-actions.ts so it is importable + unit-testable. NO server
// imports. GeocodeScope lives HERE (the single source) — importers (GeocodingClient,
// geocoding/page) take it from this module directly; geocode-actions imports it as a
// param type but must NOT re-export it (a re-export breaks its 'use server' module).

// 'attention' = no coords or stale. 'imprecise' ALSO re-does city-centroid pins
// (approximate/failed) so Places-first can upgrade them. 'unmapped' = no coords
// only. 'stale' = address-changed only. 'all' = every active non-manual site.
export type GeocodeScope = 'attention' | 'imprecise' | 'all' | 'stale' | 'unmapped'

/** The fields scope filtering reads. ActiveRow in geocode-actions is a superset. */
export type ScopeRow = {
  latitude: number | null
  geocode_stale: boolean | null
  geocode_precision: string | null
}

export const isPreciseRow = (r: ScopeRow): boolean =>
  r.latitude != null && !r.geocode_stale &&
  (r.geocode_precision === 'rooftop' || r.geocode_precision === 'range' || r.geocode_precision === 'manual')

/** Filter active, non-manual rows to those the scope should (re)geocode. */
export function filterByScope<T extends ScopeRow>(rows: T[], scope: GeocodeScope): T[] {
  if (scope === 'all') return rows
  if (scope === 'imprecise') return rows.filter((r) => !isPreciseRow(r))
  if (scope === 'stale') return rows.filter((r) => !!r.geocode_stale)
  if (scope === 'unmapped') return rows.filter((r) => r.latitude == null)
  // 'attention' — no coordinates or a stale (edited-address) pin.
  return rows.filter((r) => r.latitude == null || r.geocode_stale)
}
