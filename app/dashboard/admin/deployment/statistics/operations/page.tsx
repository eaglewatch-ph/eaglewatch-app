import { resolveStatsRange } from '@/lib/deployment-stats/range'
import { loadStats } from '@/lib/deployment-stats/load'
import { StatsFilterBar } from '@/components/admin/deployment-stats/StatsFilterBar'
import { OperationsTab } from '@/components/admin/deployment-stats/tabs/OperationsTab'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Operations' }

// The Operations tab's four charts only ever read these 5 metric keys, and
// this tab has no KPI deltas — the load is scoped to [from, to] only (no
// prevFrom window like Overview needs for its trend tiles).
const OPERATIONS_KEYS = [
  'beyond_12h',
  'unmanned_post',
  'biometric_violation',
  'accessibility_category',
  'accessibility_filed',
]

type SplitParam = 'reason' | 'duration'

function resolveSplit(v: string | undefined): SplitParam {
  return v === 'duration' ? 'duration' : 'reason'
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string; g?: string; split?: string }>
}) {
  const params = await searchParams
  const range = resolveStatsRange(params, getRequestTodayPHT())
  const rows = await loadStats({ from: range.from, to: range.to, metricKeys: OPERATIONS_KEYS })

  // `split` is this tab's own URL param, carried across tab navigations in
  // the shared query string — read fresh from searchParams every render
  // (never inferred from mere presence) and validated here so junk always
  // falls back to the default.
  const split = resolveSplit(params.split)

  return (
    <>
      <StatsFilterBar range={range} />
      <div className="space-y-4">
        <OperationsTab rows={rows} range={range} split={split} />
      </div>
    </>
  )
}
