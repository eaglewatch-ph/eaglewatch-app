import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { loadStats } from '@/lib/deployment-stats/load'
import { StatsFilterBar } from '@/components/admin/deployment-stats/StatsFilterBar'
import { DemandTab } from '@/components/admin/deployment-stats/tabs/DemandTab'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Demand trends' }

// The Demand tab's four charts only ever read these 4 metric keys, and this
// tab has no KPI deltas — the load is scoped to [from, to] only (no
// prevFrom window like Overview needs for its trend tiles).
const DEMAND_KEYS = [
  'lacking_relievers_4_1',
  'lacking_relievers_6_1',
  'temporary_out',
  'gds_without_dayoff_4_1',
]

type RatioParam = '4_1' | '6_1'
type GroupParam = 'all' | 'metroManila' | 'province'

function resolveRatio(v: string | undefined): RatioParam {
  return v === '6_1' ? '6_1' : '4_1'
}

function resolveGroup(v: string | undefined): GroupParam {
  return v === 'metroManila' || v === 'province' ? v : 'all'
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string; g?: string; ratio?: string; group?: string }>
}) {
  const params = await searchParams
  const range = resolveStatsRange(params, getRequestTodayPHT())
  const rows = await loadStats({ from: range.from, to: range.to, metricKeys: DEMAND_KEYS })

  // `ratio`/`group` are this tab's own URL params, carried across tab
  // navigations in the shared query string — read fresh from searchParams
  // every render (never inferred from mere presence) and validated here so
  // junk always falls back to the default.
  const ratio = resolveRatio(params.ratio)
  const group = resolveGroup(params.group)

  return (
    <>
      <StatsFilterBar range={range} />
      <div className="space-y-4">
        <DemandTab rows={rows} range={range} ratio={ratio} group={group} />
      </div>
    </>
  )
}
