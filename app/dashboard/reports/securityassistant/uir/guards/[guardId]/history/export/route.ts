// CSV export of one guard's UIR history: the table's rows (every page) under the same section gate, the same viewer scope (covered sites included) and
// the same status / month / detachment filters as the page (history-query.ts builds both). A route handler, not a server action.
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { phtDateOf } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { lateFilingMarker } from '@/lib/uir/late-filing'
import { UUID_RE } from '@/lib/uuid'
import {
  HISTORY_ROW_SELECT, filterHistoryQuery, historyBaseQuery, isFiledLateRow, loadDutyMoved, parseHistoryFilters, resolveHistoryViewer, statusHistoryQuery,
  type HistoryRow,
} from '../history-query'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const COLUMNS: CsvColumn<HistoryRow>[] = [
  { header: 'Incident date (PHT)', accessor: (r) => (r.incident_date ? phtDateOf(r.incident_date) : '') },
  { header: 'UIR ref', accessor: (r) => r.uir_ref },
  { header: 'Incident type', accessor: (r) => r.incident_type },
  { header: 'Detachment', accessor: (r) => r.detachments?.name ?? r.stores?.name ?? '' },
  { header: 'Risk', accessor: (r) => r.risk_category },
  { header: 'Status', accessor: (r) => r.review_status },
  { header: 'Filed late', accessor: (r) => (isFiledLateRow(r) ? 'Yes' : lateFilingMarker(r.incident_date, r.filed_at, r.created_at)?.kind === 'synced-late' ? 'Synced late' : 'No') },
  { header: 'Filed at (PHT)', accessor: (r) => formatPhtDateTime(r.filed_at, 'medium', { fallback: '' }) },
  { header: 'Received at (PHT)', accessor: (r) => formatPhtDateTime(r.created_at, 'medium', { fallback: '' }) },
]

export async function GET(request: Request, { params }: { params: Promise<{ guardId: string }> }) {
  // Same two gates as the page: the reports-sa section (admins by classification), then SA or admin with a scope.
  const gate = await requireSectionView('reports-sa')
  if (!gate.ok) return new Response('Not authorised', { status: 403 })
  let access
  try {
    access = await requireSaOrAdmin()
  } catch {
    return new Response('Not authorised', { status: 403 })
  }
  const { guardId } = await params
  if (!UUID_RE.test(guardId)) return new Response('Invalid guard.', { status: 400 })

  const sp = new URL(request.url).searchParams
  const filters = parseHistoryFilters((k) => sp.get(k) ?? undefined)
  const supabase = await createClient()
  const failed = () => new Response("Couldn't build the export. Try again.", { status: 500 })
  // A file silently missing the covered sites' UIRs, or a month's night-shift UIRs, is worse than a retry. The duty days are read
  // only for a month file.
  const [{ viewer, coverageFailed }, duty] = await Promise.all([
    resolveHistoryViewer(supabase, access, guardId),
    filters.month ? loadDutyMoved(supabase, guardId) : { moved: new Map<string, string>(), failed: false },
  ])
  if (coverageFailed || duty.failed) return failed()
  let rows: HistoryRow[]
  try {
    // Pages past the API's 1,000-row answer; the order is the page's own (newest first, `id` descending as the unique tiebreak).
    rows = await fetchAllRows<HistoryRow>(
      () => statusHistoryQuery(filterHistoryQuery(historyBaseQuery(supabase, viewer, guardId, HISTORY_ROW_SELECT), filters, duty.moved), filters.status)
        .order('incident_date', { ascending: false })
        .order('id', { ascending: false }),
      1000,
      { tiebreak: null },
    )
  } catch (error) {
    console.error('[uir-history] export read failed', { guardId, error })
    return failed()
  }
  // "Filed late" is a Manila-day difference between two columns, so it is applied here rather than in the query.
  if (filters.status === 'late') rows = rows.filter(isFiledLateRow)
  return csvResponse(`guard-uir-history-${guardId.slice(0, 8)}.csv`, toCsv(COLUMNS, rows))
}
