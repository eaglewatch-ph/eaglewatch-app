'use server'
// CSV export of the heat "Top sites by metric" ranking (Map PR8 §4.4). Read-only,
// admin + per-metric RBAC gated (mirrors heat-actions.ts). Local CSV helpers
// duplicated from workforce-export.ts (that module is the established pattern; the
// shared csv-export helper is 'use client').
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { loadFilteredDetachmentBase } from './map-actions'
import { rawDetachmentToMapRow } from './pin-record'
import { heatMetricDef, topSitesByMetric, coverageGapValueMap, type HeatMetricKey } from '@/lib/map-lenses/heat'
import { todayPHT } from '@/lib/datetime/pht'
import { escapeCsvCell } from '@/lib/csv'

function buildCsvString(rows: string[][]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\n')
}

export type HeatExportResult = { filename: string; csv: string } | { error: string }

export async function exportHeatTopSitesCsv(
  serialized: SerializedFilter,
  metric: HeatMetricKey,
  range?: { start: string; end: string },
): Promise<HeatExportResult> {
  await requireAdmin()
  const def = heatMetricDef(metric)
  if (metric !== 'coverage_gap') {
    const access = await getAdminAccess()
    if (!canViewSection(access, def.rbacSection)) return { error: 'No access' }
  } else {
    const access = await getAdminAccess()
    if (!canViewSection(access, 'clients')) return { error: 'No access' }
  }
  const { filtered } = await loadFilteredDetachmentBase(serialized)
  const rows = filtered.map(rawDetachmentToMapRow)

  // Build valueById for the metric.
  let valueById: Record<string, number> = {}
  if (metric === 'coverage_gap') {
    valueById = coverageGapValueMap(rows.map((r) => ({ id: r.id, authorized: r.authorized, on_duty: r.on_duty, health: r.health })))
  } else if (metric === 'density') {
    // Service-role client — these definer RPCs lost their `authenticated` grant;
    // the requireAdmin() + canViewSection() gates above are the authorization.
    const { data } = await (createAdminClient() as any).rpc('workforce_lens_live_counts', { p_perm_window_days: 180, p_borrowed_at_host: true })
    for (const r of (data ?? []) as { detachment_id: string; bucket: string | null; n: number }[]) {
      if (r.bucket === 'deployed' && r.detachment_id) valueById[r.detachment_id] = r.n
    }
  } else if (metric === 'critical_incidents') {
    // Same trap as heat-actions.ts: map_heat_activity's three arms match none
    // of 'critical_incidents' and would silently export an empty ranking.
    const { data } = await (createAdminClient() as any).rpc('map_heat_critical_incidents', { p_from: range?.start, p_to: range?.end })
    for (const r of (data ?? []) as { detachment_id: string; n: number; open_n: number }[]) {
      if (r.detachment_id) valueById[r.detachment_id] = Number(r.n)
    }
  } else {
    const { data } = await (createAdminClient() as any).rpc('map_heat_activity', { p_metric: metric, p_start: range?.start, p_end: range?.end })
    for (const r of (data ?? []) as { detachment_id: string; value: number }[]) {
      if (r.detachment_id) valueById[r.detachment_id] = Number(r.value)
    }
  }

  const ranked = topSitesByMetric(
    rows.filter((r) => r.name).map((r) => ({ id: r.id, name: r.name, clientName: r.client_name })),
    valueById,
    1000, // export the full ranking, not just the on-screen top 15
  )
  const byId = new Map(rows.map((r) => [r.id, r]))
  const header = ['Rank', 'Site', 'Client', 'City', def.label, 'Lat', 'Lng']
  const body = ranked.map((s, i) => {
    const r = byId.get(s.id)
    return [String(i + 1), s.name, s.clientName ?? '', r?.city ?? '', String(s.value), String(r?.latitude ?? ''), String(r?.longitude ?? '')]
  })
  const csv = buildCsvString([header, ...body])
  const rangeSuffix = def.kind === 'range' && range ? `-${range.start}-${range.end}` : ''
  return { filename: `heat-${metric}${rangeSuffix}-${todayPHT()}.csv`, csv }
}
