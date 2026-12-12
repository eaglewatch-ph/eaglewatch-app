// The Departmental KPIs tab — the DEPARTMENTAL KPI'S sheet mirrored as a
// table, with the app's monthly rollups auto-filling the months the sheet
// left blank. No charts, no date filter: the span is the sheet's own
// years (2023–2026) plus every later year up to today's.
//
// Two data sources, deliberately kept apart (owner ruling 2026-08-24):
// sheet-encoded cells are the departments' own monthly reckonings and ALWAYS
// win; app-computed cells (lib/deployment-stats/kpi-fill-load.ts →
// kpi-app-fill.ts) land only where the sheet is blank, only for fully-elapsed
// months. Where the two overlap, the comparison lens (`lens` flag) shows both
// so per-row discrepancies can be investigated — never silently merged.
import { buildKpiTable } from '@/lib/deployment-stats/kpi-table'
import { KPI_SHEET_EXPORTED_AT, KPI_SHEET_ROWS } from '@/lib/deployment-stats/kpi-sheet-data'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadKpiAppFill } from '@/lib/deployment-stats/kpi-fill-load'
import type { KpiAppData } from '@/lib/deployment-stats/kpi-rows'
import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Panel } from '@/components/ui/panel'
import { KpiTableView } from '@/components/admin/deployment-stats/KpiTableView'

export const metadata = { title: 'Departmental KPIs' }

/** Read-defaults-only flag, like every other statistics-tab URL param —
 *  presence is never a signal, anything unparseable falls back. */
function flag(raw: string | undefined, defaultOn: boolean): boolean {
  if (raw === '1') return true
  if (raw === '0') return false
  return defaultOn
}

const CAT_VALUES = new Set<KpiAppData>(['auto', 'manual_entry', 'records_only', 'none'])

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ src?: string; lens?: string; cat?: string }>
}) {
  const params = await searchParams
  const catFilter =
    params.cat && CAT_VALUES.has(params.cat as KpiAppData) ? (params.cat as KpiAppData) : null
  const view = { showSources: flag(params.src, true), lens: flag(params.lens, false), catFilter }
  const fill = await loadKpiAppFill()
  // The grid grows a year column on 1 Jan: the sheet mirror stops at 2026, later years are app-filled only.
  const table = buildKpiTable(KPI_SHEET_ROWS, fill, { throughYear: Number(getRequestTodayPHT().slice(0, 4)) })

  return (
    <Panel title="Departmental KPIs" className="min-w-0 p-3 sm:p-4">
      <p className="-mt-2 mb-3 text-xs text-muted-foreground">
        This mirrors the departmental KPIs spreadsheet and fills it in automatically. Numbers typed
        into the sheet are the departments&apos; own figures and always win. Months left blank in
        the sheet are filled from the app&apos;s daily statistics once the month ends, and every
        row says where its number comes from. A number marked ≈ is an estimate: the roster import
        gave no dates for some changes, so they are spread evenly over the days since the last
        import.
      </p>
      {fill.partial && (
        <Alert role="status" className="mb-3 flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
            Couldn&apos;t load the expired-201 history, so the Expired 201 rows are blank.
          </AlertDescription>
        </Alert>
      )}
      <KpiTableView table={table} exportedAt={KPI_SHEET_EXPORTED_AT} view={view} />
    </Panel>
  )
}
