// CSV of the McDonald's DTR page with the page's filters: one row per store and guard, one column per date. SAs and the admin tier with the
// section only, read as the signed-in user (see ../report.ts for what the file holds).
import { NextRequest } from 'next/server'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { requireSaOrAdmin } from '@/lib/auth'
import { csvResponse, toCsv, type CsvColumn } from '@/lib/csv'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { loadReport, type Report, type ReportStore } from '../report'

export const dynamic = 'force-dynamic'

type Row = { sa: string; store: ReportStore; line: ReportStore['lines'][number] | null }

function reportCsv(report: Report): string {
  const columns: CsvColumn<Row>[] = [
    { header: 'SA', accessor: (r) => r.sa },
    { header: 'Store', accessor: (r) => r.store.name },
    { header: 'Status', accessor: (r) => r.store.status },
    { header: 'Guard', accessor: (r) => r.line?.guard ?? '' },
    ...report.dates.map((date): CsvColumn<Row> => ({
      header: formatShortDatePHT(date),
      accessor: (r) => r.line?.cells[r.store.dates.indexOf(date)] ?? '',
    })),
    { header: 'Hours counted', accessor: (r) => r.line?.total ?? '' },
  ]
  // A store with no guard keeps its row: it must not just be missing from the file.
  const rows = report.groups.flatMap((g) =>
    g.stores.flatMap((store): Row[] =>
      (store.lines.length ? store.lines : [null]).map((line) => ({ sa: g.sa, store, line })),
    ),
  )
  return toCsv(columns, rows)
}

export async function GET(req: NextRequest) {
  // A supervisor holds no section classification, so the role is asked first.
  let access
  try {
    access = await requireSaOrAdmin()
  } catch {
    return new Response('This export is for Security Assistants.', { status: 403 })
  }
  const gate = await requireSectionView('reports-sa')
  if (!gate.ok) return new Response(gate.error, { status: 403 })

  try {
    const report = await loadReport(access.userId, req.nextUrl.searchParams)
    // The byte-order mark makes Excel read the names as UTF-8.
    return csvResponse(`mcdonalds-dtr-${report.half}.csv`, `\uFEFF${reportCsv(report)}`)
  } catch (error) {
    console.error('[timesheet] export did not load', { error })
    return new Response('The export did not load. Try again.', { status: 500 })
  }
}
