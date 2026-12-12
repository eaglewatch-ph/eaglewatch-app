// app/dashboard/admin/deployment/guard-movement/deployment-report/page.tsx
//
// Spec A (A3 §5.5) — standalone, exportable deployment report. Server Component:
// parses the date-range + detachment filter from the URL, fetches the deployed-AO
// rows once (lib/movements/deployment-rows.ts) and derives all stats from them —
// drill-down + trend (later tasks) consume the same rows. Categories derive via
// the single-source helper, and the client view renders the recharts bar chart +
// CSV. RSC boundary: only plain data + string keys cross into the Client view.

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import DeploymentReportView, { type DeploymentReportCsvRow } from '@/components/admin/movements/DeploymentReportView'
import { fetchDeploymentRows } from '@/lib/movements/deployment-rows'
import { countRowsFromDeploymentRows } from '@/lib/movements/deployment-drilldown'
import {
  aggregateDeploymentStats,
  classifyDeployment,
  deploymentOriginLabel,
  DEPLOYMENT_CATEGORY_LABEL,
  DEPLOYMENT_SUBGROUP_LABEL,
} from '@/lib/movements/deployment-category'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { MAX_EACH_DAY_SPAN, validPeriodParams } from '@/lib/datetime/pht'

export const metadata = { title: 'Guard Movement · Report' }


export const dynamic = 'force-dynamic'

type SearchParams = Promise<{ from?: string; to?: string; det?: string }>

export default async function DeploymentReportPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const today = getRequestTodayPHT()
  const defaultFrom = `${today.slice(0, 8)}01` // 1st of the current month
  // A malformed, reversed or over-10-year URL range falls back to the default instead of crashing the
  // daily series (eachDayPHT throws past MAX_EACH_DAY_SPAN).
  const range = validPeriodParams(sp.from || defaultFrom, sp.to || today, MAX_EACH_DAY_SPAN)
  const from = range?.start ?? defaultFrom
  const to = range?.end ?? today
  const det = sp.det ?? null

  const supabase = await createClient()
  const { rows, truncated } = await fetchDeploymentRows(supabase, { from, to, det })

  const countRows = countRowsFromDeploymentRows(rows)
  const stats = aggregateDeploymentStats(countRows)
  const distinctGuards = new Set(rows.map((r) => r.guardId)).size

  // CSV / table rows: one per origin, with its derived category label.
  const csvRows: DeploymentReportCsvRow[] = countRows
    .map((r) => {
      const { category, subGroup } = classifyDeployment({
        priorStatus: r.prior_status, detachmentChanged: r.detachment_changed,
      })
      const catLabel = DEPLOYMENT_CATEGORY_LABEL[category]
        + (subGroup ? ` · ${DEPLOYMENT_SUBGROUP_LABEL[subGroup]}` : '')
      return {
        category: catLabel,
        origin: deploymentOriginLabel(r.prior_status),
        // string keys the view needs to reconstruct the origin selection (used by a later task):
        priorStatus: r.prior_status,
        detachmentChanged: r.detachment_changed,
        distinct: r.distinct_guards,
        total: r.total,
      }
    })
    .sort((a, b) => b.total - a.total || a.category.localeCompare(b.category))

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <GuardMovementTabBarLive today={today} />
      <div>
        <h1 className="text-xl md:text-2xl font-semibold text-gray-900">Guard Movement · Report</h1>
        <p className="text-sm text-gray-600">
          Guards put on duty by effective date — counted by origin (Back to Duty / Fresh / Transferred).
        </p>
      </div>
      <DeploymentReportView
        stats={stats}
        distinctGuards={distinctGuards}
        from={from}
        to={to}
        det={det}
        csvRows={csvRows}
        rows={rows}
        truncated={truncated}
      />
    </div>
  )
}
