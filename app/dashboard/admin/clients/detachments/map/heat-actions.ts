'use server'
// Per-detachment heat metric values for the ops-map heatmap (Map PR8). Read-only,
// admin-gated, RBAC-gated PER METRIC (the SECURITY DEFINER RPCs bypass RLS, so the
// section gate lives here). density reuses workforce_lens_live_counts (deployed
// bucket, borrowed-at-host); movements/discipline/requests use map_heat_activity;
// critical_incidents uses map_heat_critical_incidents (ci-stats Task 16).
// coverage_gap is computed client-side from MapRow and is NOT served here.
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createAdminClient } from '@/lib/supabase/admin'
import { heatMetricDef, type HeatMetricKey } from '@/lib/map-lenses/heat'

export type HeatMetricResult = { valueById: Record<string, number>; asOf: string | null } | { error: string }

export async function loadHeatMetric(
  metric: HeatMetricKey,
  range?: { start: string; end: string },
): Promise<HeatMetricResult> {
  await requireAdmin()
  if (metric === 'coverage_gap') return { error: 'computed client-side' }
  const def = heatMetricDef(metric)
  const access = await getAdminAccess()
  if (!canViewSection(access, def.rbacSection)) return { error: 'No access' }

  if (metric === 'density') {
    // Reuse the workforce live-counts RPC; sum the 'deployed' bucket per site,
    // counting borrowed guards at the HOST site (p_borrowed_at_host: true).
    // Service-role client — these definer RPCs lost their `authenticated` grant;
    // the requireAdmin() + canViewSection() gates above are the authorization.
    const { data } = await (createAdminClient() as any).rpc('workforce_lens_live_counts', {
      p_perm_window_days: 180,
      p_borrowed_at_host: true,
    })
    const valueById: Record<string, number> = {}
    for (const r of (data ?? []) as { detachment_id: string; bucket: string | null; n: number }[]) {
      if (r.bucket === 'deployed' && r.detachment_id) valueById[r.detachment_id] = r.n
    }
    return { valueById, asOf: null }
  }

  if (metric === 'critical_incidents') {
    // Different RPC, different arg names/shape from map_heat_activity — a
    // 'critical_incidents' request that fell through into that call would
    // match none of ITS three arms ('movements'|'discipline'|'requests') and
    // return zero rows with no error (D17e in the AMENDMENTS file). This
    // branch checks `error` DELIBERATELY, unlike density/movements/
    // discipline/requests below, which predate this check and are left as-is
    // on purpose (code review ruling 8, ci-stats Unit H follow-up) — copy
    // THIS branch's pattern for any future metric, not the older ones'.
    const { data, error } = await (createAdminClient() as any).rpc('map_heat_critical_incidents', {
      p_from: range?.start,
      p_to: range?.end,
    })
    if (error) return { error: error.message }
    const valueById: Record<string, number> = {}
    for (const r of (data ?? []) as { detachment_id: string; n: number; open_n: number }[]) {
      if (r.detachment_id) valueById[r.detachment_id] = Number(r.n)
    }
    return { valueById, asOf: null }
  }

  // movements | discipline | requests — no `error` check here (pre-dates the
  // critical_incidents branch above); left alone deliberately, see the note
  // there.
  const { data } = await (createAdminClient() as any).rpc('map_heat_activity', {
    p_metric: metric,
    p_start: range?.start,
    p_end: range?.end,
  })
  const valueById: Record<string, number> = {}
  for (const r of (data ?? []) as { detachment_id: string; value: number }[]) {
    if (r.detachment_id) valueById[r.detachment_id] = Number(r.value)
  }
  return { valueById, asOf: null }
}
