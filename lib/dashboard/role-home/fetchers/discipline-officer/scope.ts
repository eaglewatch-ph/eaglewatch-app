import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { phtDateOf } from '@/app/dashboard/admin/discipline-cases/lib/case-status'
import {
  fetchDeviationIasCases,
  fetchFlaggedDeviations,
  fetchRbtdCases,
  fetchAllOpenIasForKpi,
  fetchTopSupervisors,
  countAwaitingIas,
} from '@/app/dashboard/admin/discipline-cases/queries'
import { computeKpis } from '@/app/dashboard/admin/discipline-cases/lib/analytics'
import { createAdminClient } from '@/lib/supabase/admin'
import type { DoHomeScope } from '@/lib/dashboard/role-home/types'
import type { DeviationCaseRow } from '@/app/dashboard/admin/discipline-cases/lib/types'

/**
 * Fetches all data needed to render the Discipline-Officer home.
 *
 * Reuses the existing discipline-cases loaders, but injects the SERVICE-ROLE
 * admin client so the aggregates are correct regardless of the viewer's exact
 * role bits. A pure `discipline_officer` (no legacy 'admin') would otherwise be
 * blocked by RLS on `deviation_actions` / `guard_movement_reports` (which admit
 * only admin/supervisor/sa), leaving Awaiting-IAS / RBTD-derived cards empty.
 * This matches the spec's pattern: read-only aggregates behind the discipline
 * view-gate (`requireDisciplineViewer`), already used by the other DO fetchers.
 * fetchMonths = months * 2 so the "vs previous window" KPI delta is real.
 */
export async function getDoHomeScope(
  { months = 12 }: { months?: number } = {},
): Promise<DoHomeScope> {
  const today = getRequestTodayPHT()
  const fetchMonths = months * 2
  const sb = createAdminClient()

  const [iasDeviationAll, flaggedAll, rbtdAll, allIas, topSupervisors, awaitingIas] =
    await Promise.all([
      fetchDeviationIasCases(fetchMonths, sb),
      fetchFlaggedDeviations(fetchMonths, sb),
      fetchRbtdCases(fetchMonths, sb),
      fetchAllOpenIasForKpi(sb),
      fetchTopSupervisors(months, 5, sb),
      countAwaitingIas(months, sb),
    ])

  // Combined deviation rows (IAS-backed + flagged awaiting IAS).
  const deviationRowsAll: DeviationCaseRow[] = [...iasDeviationAll, ...flaggedAll]

  // Current-window subset for display — mirrors discipline-cases page.tsx.
  const cutoff = addDaysPHT(today, -30 * months)
  const inWindow = (iso: string | null) => !!iso && phtDateOf(iso) >= cutoff
  const deviationRows = deviationRowsAll.filter((r) => inWindow(r.filedAt))
  const rbtdRows = rbtdAll.filter((r) => inWindow(r.effectiveDate))

  // KPIs use the full 2×-window arrays so delta vs the previous window is real.
  const kpis = computeKpis({
    today,
    months,
    allIasRows: allIas,
    deviationCases: deviationRowsAll,
    rbtdCases: rbtdAll,
    awaitingIas,
  })

  return {
    months,
    today,
    kpis,
    deviationRows,
    rbtdRows,
    topSupervisors,
    awaitingIas,
  }
}
