// app/dashboard/admin/audit-log/dtr-confirmations/pending/export/route.ts
//
// CSV export for the DTR pending drill. Honors the page's q/client/area
// filters (ExportCsvButton forwards the current query string), unpaginated.
// Route handlers never run segment layouts, so the gate is re-applied here —
// same requireAdmin-only gate as the page, mirroring the sibling
// dtr-confirmations/export route.
import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { loadDtrPendingSites } from '@/lib/dashboard/dtr-pending-sites'
import { filterPendingSites, type PendingSite } from '@/lib/dashboard/dtr-confirmations-pending-pure'
import { todayPHT, diffDaysPHT } from '@/lib/datetime/pht'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  try {
    await requireAdmin()
  } catch (e) {
    if (e instanceof Error && (e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    return new Response('Forbidden', { status: 403 })
  }

  const sp = req.nextUrl.searchParams
  const today = todayPHT()

  const COLUMNS: CsvColumn<PendingSite>[] = [
    { header: 'Site',           accessor: (s) => s.name },
    { header: 'Client',         accessor: (s) => s.clientName ?? '' },
    { header: 'Area',           accessor: (s) => s.area ?? '' },
    { header: 'Accountable',    accessor: (s) => s.accountable ?? 'Unassigned' },
    { header: 'Position',       accessor: (s) => s.accountablePosition ?? '' },
    { header: 'Pending cells',  accessor: (s) => String(s.pendingCells) },
    { header: 'Oldest pending', accessor: (s) => s.oldestWorkDate },
    { header: 'Days pending',   accessor: (s) => String(diffDaysPHT(s.oldestWorkDate, today)) },
  ]

  const { sites } = await loadDtrPendingSites()
  const rows = filterPendingSites(sites, {
    q: sp.get('q') ?? '',
    client: sp.get('client') ?? '',
    area: sp.get('area') ?? '',
  })
  return csvResponse(`dtr-pending-sites-${today}.csv`, toCsv(COLUMNS, rows))
}
