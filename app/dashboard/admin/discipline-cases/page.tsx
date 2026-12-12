import { redirect } from 'next/navigation'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { addDaysPHT } from '@/lib/datetime/pht'
import { phtDateOf } from './lib/case-status'
import { KpiBand } from './KpiBand'
import { MonthsControl } from './MonthsControl'
import { CaseExplorer } from './CaseExplorer'
import { DisciplineExportMenu } from './DisciplineExportMenu'
import { DisciplineNewItemsBanner } from './DisciplineNewItemsBanner'
import { buildMonthlySeries, aggregateTopList, computeKpis } from './lib/analytics'
import { fetchDeviationIasCases, fetchFlaggedDeviations, fetchRbtdCases, fetchAllOpenIasForKpi, fetchTopSupervisors, countAwaitingIas, fetchNudgeMap, fetchExperienceMap, FETCH_CAP } from './queries'
import { exportColumns, exportFilename } from './export-loader'
import { exportDisciplineRows } from './export-actions'
import { getAdminAccess, canEditDiscipline } from '@/lib/admin-rbac/access'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { DeviationCaseRow } from './lib/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Discipline Cases' }


export const dynamic = 'force-dynamic'

export default async function DisciplineCasesPage({ searchParams }: { searchParams: Promise<{ months?: string }> }) {
  const sp = await searchParams
  const months = Number(sp.months) > 0 ? Number(sp.months) : 12
  const today = getRequestTodayPHT()
  const fetchMonths = months * 2 // fetch current + previous window so the "Vs previous window" delta is real

  const [iasDeviationAll, flaggedAll, rbtdAll, allIas, topSupervisors, awaitingIas, access] = await Promise.all([
    fetchDeviationIasCases(fetchMonths),
    fetchFlaggedDeviations(fetchMonths),
    fetchRbtdCases(fetchMonths),
    fetchAllOpenIasForKpi(),
    fetchTopSupervisors(months, 5),
    countAwaitingIas(months),
    getAdminAccess(),
  ])
  // The admin layout already sends a signed-out visitor to /login; this narrows `access` for the explanation uploader's id.
  if (!access) redirect('/login')
  const canEdit = canEditDiscipline(access)

  // Gap A — the on-screen list is itself per-source capped (FETCH_CAP). If any
  // source filled the cap, the window has more cases than the workbench loaded.
  const windowTruncated = iasDeviationAll.length >= FETCH_CAP || flaggedAll.length >= FETCH_CAP || rbtdAll.length >= FETCH_CAP

  const deviationRowsAll: DeviationCaseRow[] = [...iasDeviationAll, ...flaggedAll]

  // Current-window subsets for display (workbench tables, chart, top detachments).
  const cutoff = addDaysPHT(today, -30 * months)
  const inWindow = (iso: string | null) => !!iso && phtDateOf(iso) >= cutoff
  const deviationRows = deviationRowsAll.filter((r) => inWindow(r.filedAt))
  const rbtd = rbtdAll.filter((r) => inWindow(r.effectiveDate))

  const nudgeIasIds = deviationRows.filter((r) => r.kind === 'ias' && r.iasId).map((r) => r.iasId as string)

  // Guard Experience integration — per-page join of the visible cases' guardIds
  // to v_guard_experience_days (chunked ≤50), rendered as a new column on both tables.
  const caseGuardIds = Array.from(new Set([
    ...deviationRows.map((r) => r.guardId),
    ...rbtd.map((r) => r.guardId),
  ].filter(Boolean))) as string[]

  // Independent of each other (both only depend on the already-fetched case rows
  // above) — run concurrently rather than sequentially.
  const [nudgeMap, experienceYears] = await Promise.all([
    fetchNudgeMap(nudgeIasIds),
    fetchExperienceMap(caseGuardIds),
  ])

  const monthly = buildMonthlySeries({
    today, months,
    deviationDates: deviationRows.map((r) => r.filedAt).filter((d): d is string => !!d),
    rbtdDates: rbtd.map((r) => r.effectiveDate),
  })

  const topDetachments = aggregateTopList(
    [...deviationRows, ...rbtd].map((r) => ({ id: r.detachmentId, name: r.detachmentName })), 5,
  )

  // KPIs use the full 2×-window arrays so the delta vs the previous window is real.
  const kpis = computeKpis({ today, months, allIasRows: allIas, deviationCases: deviationRowsAll, rbtdCases: rbtdAll, awaitingIas })

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <DisciplineNewItemsBanner cutoffIso={`${cutoff}T00:00:00+08:00`} cutoffDate={cutoff} />
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Discipline Cases</h1>
          <p className="text-sm text-gray-500">RBTD &amp; Manpower Deviation cases · past {months} months</p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href="/dashboard/admin/clients/detachments?view=map&lens=workforce&preset=discipline"
            className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-600 shadow-sm hover:bg-gray-50 hover:text-gray-900 transition-colors')}
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6z"/><path d="M9 3v15M15 6v15"/></svg>
            Show RTB on map
          </a>
          <MonthsControl months={months} />
          <DisciplineExportMenu
            label="Discipline Cases"
            columns={exportColumns}
            filename={exportFilename}
            today={today}
            months={months}
            exportAction={exportDisciplineRows}
          />
        </div>
      </header>

      <KpiBand kpis={kpis} months={months} />

      <CaseExplorer
        today={today}
        deviationRows={deviationRows}
        rbtdRows={rbtd}
        monthly={monthly}
        topDetachments={topDetachments}
        topSupervisors={topSupervisors}
        userId={access.userId}
        canEdit={canEdit}
        windowTruncated={windowTruncated}
        nudgeMap={nudgeMap}
        experienceYears={experienceYears}
      />
    </div>
  )
}
