// app/dashboard/admin/human-resources/supervisors/export-promotions/route.ts
//
// CSV export of "Promotions and changes". Honors the same query params as the tab (dir, from, to, q). Capped at 5,000 rows.

import { NextRequest } from 'next/server'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { createClient } from '@/lib/supabase/server'
import { formatDatePHT, todayPHT } from '@/lib/datetime/pht'
import { loadSupervisorChanges, type SupervisorChange } from '@/lib/employees/supervisor-changes'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { CHANGE_WORD, changeFromTo, changeSite, changedBy, filterChanges, parseChangeFilter } from '../changes-list'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000

const COLUMNS: CsvColumn<SupervisorChange>[] = [
  { header: 'Date (PHT)',   accessor: (c) => formatDatePHT(c.date) },
  { header: 'Person',       accessor: (c) => c.employeeName ?? '' },
  { header: 'Guard Code',   accessor: (c) => c.guardCode ?? '' },
  { header: 'Change',       accessor: (c) => CHANGE_WORD[c.kind] },
  { header: 'From',         accessor: (c) => changeFromTo(c).from },
  { header: 'To',           accessor: (c) => changeFromTo(c).to },
  { header: 'Detachment',   accessor: (c) => changeSite(c) },
  { header: 'Reason',       accessor: (c) => c.reason ?? c.cause ?? '' },
  { header: 'Changed by',   accessor: (c) => changedBy(c) },
]

export async function GET(req: NextRequest) {
  // A route handler skips the section layout gate, so check the HR section here, before any data load.
  const denied = await requireAdminExportAccess('human-resources')
  if (denied) return denied

  const sp = req.nextUrl.searchParams
  let changes
  try {
    changes = await loadSupervisorChanges(await createClient())
  } catch (e) {
    // Fixed text: the database message stays on the server.
    console.error('[supervisors] could not export the promotions and changes', { error: e })
    return new Response('Export failed: could not read the promotions and changes', { status: 500 })
  }
  const rows = filterChanges(changes, {
    kind: parseChangeFilter(sp.get('dir')), from: sp.get('from') ?? '', to: sp.get('to') ?? '', q: sp.get('q') ?? '',
  })
  const notice = rows.length > MAX_ROWS
    ? `# Export limited to first ${MAX_ROWS} rows — use the filters to narrow the window.\r\n`
    : ''

  return csvResponse(`promotions-and-changes-${todayPHT()}.csv`, notice + toCsv(COLUMNS, rows.slice(0, MAX_ROWS)))
}
