// app/dashboard/admin/clients/idof/export/route.ts
import { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { toCsv, csvResponse } from '@/lib/csv'
import { parseHistoryFilters } from '@/lib/idof/history-filters'
import { loadIdofHistory } from '@/lib/idof/history-query'
import { loadYearEntries } from '@/lib/idof/yearly-query'
import { buildYearlySummary } from '@/lib/idof/yearly-summary'
import { HISTORY_CSV_COLUMNS, YEARLY_CSV_COLUMNS, type YearlyCsvRow } from '@/lib/idof/csv-columns'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

export async function GET(req: NextRequest) {
  const access = await requireAdminSection('clients')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the IDOF history/yearly queries use the service-role client.
  if (!access.isAdmin) redirect('/dashboard')
  const sp = req.nextUrl.searchParams
  const view = sp.get('view') === 'yearly' ? 'yearly' : 'history'

  if (view === 'yearly') {
    const year = /^\d{4}$/.test(sp.get('year') ?? '') ? Number(sp.get('year')) : Number(todayPHT().slice(0, 4))
    const includeTemporary = sp.get('temp') === '1'
    const entries = await loadYearEntries(year)
    const s = buildYearlySummary(entries, { year, includeTemporary })
    const rows: YearlyCsvRow[] = [
      ...s.increases.map((r) => ({ direction: 'Increase' as const, site: r.site, client: r.client, heads: r.heads, date: r.date })),
      ...s.decreases.map((r) => ({ direction: 'Decrease' as const, site: r.site, client: r.client, heads: r.heads, date: r.date })),
    ]
    const csv = toCsv(YEARLY_CSV_COLUMNS, rows)
    return csvResponse(`idof-yearly-summary-${year}${includeTemporary ? '-with-temp' : ''}.csv`, csv)
  }

  const filters = parseHistoryFilters(Object.fromEntries(sp.entries()))
  // One PHT "today" for every page of the export, so the Waiting on Accounting cutoff cannot shift mid-export.
  const today = todayPHT()
  const first = await loadIdofHistory(filters, 1, 1000, today)
  const rows = [...first.rows]
  const total = Math.min(first.count, MAX_ROWS)
  for (let page = 2; rows.length < total; page++) {
    const next = await loadIdofHistory(filters, page, 1000, today)
    if (next.rows.length === 0) break
    rows.push(...next.rows)
  }
  const capped = rows.slice(0, MAX_ROWS)
  const notice = first.count > MAX_ROWS ? `# Export truncated to ${MAX_ROWS} of ${first.count} rows\n` : ''
  const csv = toCsv(HISTORY_CSV_COLUMNS, capped)
  return csvResponse('idof-history-log.csv', notice + csv)
}
