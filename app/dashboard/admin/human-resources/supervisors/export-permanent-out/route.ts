// app/dashboard/admin/human-resources/supervisors/export-permanent-out/route.ts
//
// CSV export for the Permanent Out tab: the same loader and q/status/sort as the tab, every matching person (not one page).

import type { NextRequest } from 'next/server'
import { formatAllowance } from '@/lib/allowance/format'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { employeeStatusText } from '@/lib/employees'
import {
  filterAndSortPermanentOut, formatPostRate, loadPermanentOut, parsePermanentOutQuery, type PermanentOutRow,
} from '@/lib/employees/permanent-out'
import { requireAdminExportAccess } from '@/lib/export-auth'
import { createClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

/** A plain number, so a spreadsheet can add the column up; stored text that is not an amount passes through. */
const rate = (stored: string | null) => {
  if (formatAllowance(stored) === '—') return ''
  const amount = Number(stored!.replace(/[,\s]/g, ''))
  return Number.isFinite(amount) ? amount : stored!.trim()
}

const DATE_SOURCE = { status_change: 'Status change', employment_history: 'Employment history' } as const

const COLUMNS: CsvColumn<PermanentOutRow>[] = [
  { header: 'Person',           accessor: (r) => r.fullName },
  { header: 'Guard Code',       accessor: (r) => r.guardCode },
  { header: 'Status',           accessor: (r) => employeeStatusText(r.status) },
  { header: 'Last Detachment',  accessor: (r) => r.lastDetachmentName },
  { header: 'Position',         accessor: (r) => r.position },
  { header: 'Client Allowance', accessor: (r) => rate(r.clientRate) },
  { header: 'Agency Allowance', accessor: (r) => rate(r.agencyRate) },
  { header: 'Other Posts',      accessor: (r) => r.otherPosts.map((p) => `${p.name ?? '—'}: ${formatPostRate(p)}`).join('; ') },
  { header: 'Date Out',         accessor: (r) => r.dateOut },
  { header: 'Date Out Source',  accessor: (r) => (r.dateOutSource ? DATE_SOURCE[r.dateOutSource] : '') },
]

export async function GET(req: NextRequest) {
  // A route handler skips the section layout gate, so check the HR section here, before any data load.
  const denied = await requireAdminExportAccess('human-resources')
  if (denied) return denied

  const query = parsePermanentOutQuery(Object.fromEntries(req.nextUrl.searchParams))
  try {
    const rows = filterAndSortPermanentOut(await loadPermanentOut(await createClient()), query)
    // BOM: without it Excel misreads the ₱ in Other Posts and the ñ in names (as api/export/ci-stats does).
    return csvResponse(`permanent-out-${todayPHT()}.csv`, '﻿' + toCsv(COLUMNS, rows))
  } catch (error) {
    console.error('[permanent-out] export failed', { error })
    return new Response('Export failed. Please try again.', { status: 500 })
  }
}
