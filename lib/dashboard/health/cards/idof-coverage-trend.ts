// lib/dashboard/health/cards/idof-coverage-trend.ts
// IdofCoverageTrendCard compute (§3.2) — reads the idof_authorized_total /
// idof_deployed_total series maintained by the hourly coverage cron.
// Deployed history is sparse pre-launch (demand snapshots were manual) — null
// points render as honest gaps. Pure builder exported for tests.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { addDaysPHT } from '@/lib/datetime/pht'
import type { IdofCoverageTrendData, IdofCoveragePoint } from '../types'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const LOOKBACK_DAYS = 60

export type KpiRow = { kpi_key: string; day: string; value: number | null }

/** '2026-06-09' → 'Jun 9' */
function dayLabel(day: string): string {
  const [, m, d] = day.split('-')
  return `${MONTHS[Number(m) - 1]} ${Number(d)}`
}

export function buildIdofCoverageTrend(rows: KpiRow[]): IdofCoverageTrendData {
  const byDay = new Map<string, { authorized: number | null; deployed: number | null }>()
  for (const r of rows) {
    const entry = byDay.get(r.day) ?? { authorized: null, deployed: null }
    if (r.kpi_key === 'idof_authorized_total') entry.authorized = r.value == null ? null : Number(r.value)
    if (r.kpi_key === 'idof_deployed_total') entry.deployed = r.value == null ? null : Number(r.value)
    byDay.set(r.day, entry)
  }
  const points: IdofCoveragePoint[] = [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([day, v]) => ({ day, label: dayLabel(day), authorized: v.authorized, deployed: v.deployed }))

  // NB: latestAuthorized/latestDeployed are picked per-series independently while
  // latestCoveragePct comes from the latest day where BOTH exist — the three can
  // legitimately come from different days when history is sparse.
  let latestAuthorized: number | null = null
  let latestDeployed: number | null = null
  let latestCoveragePct: number | null = null
  for (let i = points.length - 1; i >= 0; i--) {
    if (latestAuthorized == null && points[i].authorized != null) latestAuthorized = points[i].authorized
    if (latestDeployed == null && points[i].deployed != null) latestDeployed = points[i].deployed
    if (latestCoveragePct == null && points[i].authorized != null && points[i].deployed != null && points[i].authorized! > 0) {
      latestCoveragePct = Math.round(100 * points[i].deployed! / points[i].authorized!)
    }
    if (latestAuthorized != null && latestDeployed != null && latestCoveragePct != null) break
  }

  return { points, latestAuthorized, latestDeployed, latestCoveragePct, asOfMs: Date.now() }
}

export async function computeIdofCoverageTrend(ctx: {
  supabase: SupabaseClient
  today: string
}): Promise<IdofCoverageTrendData> {
  const windowStart = addDaysPHT(ctx.today, -LOOKBACK_DAYS)
  // kpi_daily_snapshots has no `id` — its PK is (kpi_key, day).
  const rows = await fetchAllRows<KpiRow>(
    () =>
      (ctx.supabase as any)
        .from('kpi_daily_snapshots')
        .select('kpi_key, day, value')
        .in('kpi_key', ['idof_authorized_total', 'idof_deployed_total'])
        .gte('day', windowStart),
    1000,
    { tiebreak: ['kpi_key', 'day'] },
  )
  return buildIdofCoverageTrend(rows)
}
