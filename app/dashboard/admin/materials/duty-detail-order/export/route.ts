import type { NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { loadDdoDashboard } from '@/lib/ddo/dashboard-data'
import { filterDdoRows, sortDdoRows, parseEmailPauseParam, parseAutoEmailParam, type DdoDashboardFilter, type DdoStatus, type DdoDashboardRow } from '@/lib/ddo/dashboard'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT, formatTimestampDatePHT } from '@/lib/datetime/pht'

export const dynamic = 'force-dynamic'

const STATUS_LABEL: Record<DdoStatus, string> = { current: 'Current', due: 'Due', overdue: 'Overdue' }

const COLUMNS: CsvColumn<DdoDashboardRow>[] = [
  { header: 'Detachment', accessor: (r) => r.name },
  { header: 'Client', accessor: (r) => r.client },
  { header: 'Area', accessor: (r) => r.area ?? '' },
  { header: 'Status', accessor: (r) => STATUS_LABEL[r.status] },
  { header: 'Current DDO No.', accessor: (r) => r.currentDdoNo ?? '' },
  { header: 'Last DDO No.', accessor: (r) => r.lastDdo?.ddoNo ?? '' },
  { header: 'Last DDO period', accessor: (r) => r.lastDdo?.periodLabel ?? 'Never' },
  { header: 'Last DDO issued', accessor: (r) => r.lastDdo?.issuedDate ?? '' },
  { header: 'Detachment email', accessor: (r) => r.email ?? '' },
  { header: 'Last emailed', accessor: (r) => (r.lastEmailedAt ? formatTimestampDatePHT(r.lastEmailedAt) : '') },
  { header: 'Last emailed to', accessor: (r) => (r.lastEmailedTo ?? []).join('; ') },
  { header: 'Last email status', accessor: (r) => r.lastEmailStatus ?? '' },
  { header: 'Email paused', accessor: (r) => (r.emailPaused ? 'Paused' : '') },
  { header: 'Auto-email', accessor: (r) => (r.autoEmailEnabled ? `Day ${r.emailDay}` : 'Off') },
]

export async function GET(req: NextRequest) {
  await requireAdmin()
  await requireAdminSection('materials')
  const supabase = await createClient()
  const sp = req.nextUrl.searchParams

  const { rows } = await loadDdoDashboard(supabase)
  const filter: DdoDashboardFilter = {
    status: (sp.get('status') as DdoStatus | 'all') ?? 'all',
    client: sp.get('client') || undefined,
    area: sp.get('area') || undefined,
    q: sp.get('q') || undefined,
    emailPaused: parseEmailPauseParam(sp.get('email')),
    autoEmail: parseAutoEmailParam(sp.get('autoemail')),
  }
  const filtered = sortDdoRows(filterDdoRows(rows, filter))
  return csvResponse(`ddo-compliance-${todayPHT()}.csv`, toCsv(COLUMNS, filtered))
}
