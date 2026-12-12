// Pure, client-safe heat-metric model + transforms. NO server imports, NO leaflet.
// The heatmap is an orthogonal Pins↔Heat display mode inside the Coverage lens
// (Map PR8). Density reuses workforce_lens_live_counts; coverage_gap is computed
// client-side from MapRow; movements/discipline/requests come from the
// map_heat_activity RPC; critical_incidents comes from its own
// map_heat_critical_incidents RPC (ci-stats Task 16). RBAC: density+coverage_gap
// need 'clients'; movements+requests need 'deployment'; discipline needs
// 'discipline'; critical_incidents needs 'reports-sa'.

export type HeatMetricKey = 'density' | 'coverage_gap' | 'movements' | 'discipline' | 'requests' | 'critical_incidents'
export type HeatMetricKind = 'current' | 'range'

export type HeatMetricDef = {
  key: HeatMetricKey
  label: string
  kind: HeatMetricKind
  /** canViewSection key required to see this metric (server gate + picker filter). */
  rbacSection: string
  /** Short legend hint. */
  unit: string
}

export const HEAT_METRICS: HeatMetricDef[] = [
  { key: 'density',      label: 'Guard density',  kind: 'current', rbacSection: 'clients',    unit: 'guards' },
  { key: 'coverage_gap', label: 'Under-coverage', kind: 'current', rbacSection: 'clients',    unit: 'short' },
  { key: 'movements',    label: 'Movements',      kind: 'range',   rbacSection: 'deployment', unit: 'moves' },
  { key: 'discipline',   label: 'Discipline',     kind: 'range',   rbacSection: 'discipline', unit: 'IAS' },
  { key: 'requests',     label: 'Requests',       kind: 'range',   rbacSection: 'deployment', unit: 'reqs' },
  { key: 'critical_incidents', label: 'Critical incidents', kind: 'range', rbacSection: 'reports-sa', unit: 'CIs' },
]

export function heatMetricDef(key: HeatMetricKey): HeatMetricDef {
  const d = HEAT_METRICS.find((m) => m.key === key)
  if (!d) throw new Error(`unknown heat metric: ${key}`)
  return d
}

export function metricRequiresRange(key: HeatMetricKey): boolean {
  return heatMetricDef(key).kind === 'range'
}

/** Metrics the caller may see, given a canViewSection-style predicate. */
export function accessibleHeatMetrics(canView: (section: string) => boolean): HeatMetricDef[] {
  return HEAT_METRICS.filter((m) => canView(m.rbacSection))
}

/**
 * Build leaflet.heat `[lat, lng, intensity]` points. Intensity = value / max,
 * where `max` is taken over the VISIBLE pins (isVisible predicate) so one giant
 * site doesn't flatten the rest (spec §4.3). Pins with value ≤ 0 are dropped;
 * off-screen pins still plot but clamp to 1.
 */
export function normalizeHeatPoints(
  pins: { id: string; lat: number; lng: number }[],
  valueById: Record<string, number>,
  isVisible?: (lat: number, lng: number) => boolean,
): [number, number, number][] {
  let max = 0
  for (const p of pins) {
    const v = valueById[p.id] ?? 0
    if (v <= 0) continue
    if (!isVisible || isVisible(p.lat, p.lng)) { if (v > max) max = v }
  }
  if (max <= 0) return []
  const out: [number, number, number][] = []
  for (const p of pins) {
    const v = valueById[p.id] ?? 0
    if (v <= 0) continue
    out.push([p.lat, p.lng, Math.min(1, v / max)])
  }
  return out
}

export type TopSiteRow = { id: string; name: string; clientName: string | null }
export type TopSite = TopSiteRow & { value: number }

/** Rank rows by metric value desc, drop zero-value rows, cap at `limit`. */
export function topSitesByMetric(rows: TopSiteRow[], valueById: Record<string, number>, limit: number): TopSite[] {
  return rows
    .map((r) => ({ ...r, value: valueById[r.id] ?? 0 }))
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, limit)
}

/** Client-side coverage-gap metric from already-loaded rows: max(0, authorized − on_duty). A pooled sub (health
 *  'pooled') carries only its own display numbers and no verdict — the pool's gap sits on its main — so it reads 0. */
export function coverageGapValueMap(rows: { id: string; authorized: number | null; on_duty: number | null; health?: string | null }[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[r.id] = r.health === 'pooled' ? 0 : Math.max(0, (r.authorized ?? 0) - (r.on_duty ?? 0))
  return out
}
