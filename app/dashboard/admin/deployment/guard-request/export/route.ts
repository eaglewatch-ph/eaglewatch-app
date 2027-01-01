// app/dashboard/admin/deployment/guard-request/export/route.ts
//
// CSV export of the Guard Requests queue honoring the page's filters
// (detachment, request type, tokenized guard search). Exports across all
// statuses. Streams a downloadable CSV.

import { NextRequest } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'
import { todayPHT } from '@/lib/datetime/pht'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 10000

type ExportRow = {
  status: string
  type: string
  guard_code: string
  guard_name: string
  detachment: string
  start_date: string
  end_date: string
  reason: string
  admin_note: string
  filed_by: string
  filed_at: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Status',      accessor: (r) => r.status },
  { header: 'Type',        accessor: (r) => r.type },
  { header: 'Guard Code',  accessor: (r) => r.guard_code },
  { header: 'Guard Name',  accessor: (r) => r.guard_name },
  { header: 'Detachment',  accessor: (r) => r.detachment },
  { header: 'Start Date',  accessor: (r) => r.start_date },
  { header: 'End Date',    accessor: (r) => r.end_date },
  { header: 'Reason',      accessor: (r) => r.reason },
  { header: 'Admin Note',  accessor: (r) => r.admin_note },
  { header: 'Filed By',    accessor: (r) => r.filed_by },
  { header: 'Filed At',    accessor: (r) => r.filed_at },
]

export async function GET(req: NextRequest) {
  await requireAdmin()

  const sp = req.nextUrl.searchParams
  const det = sp.get('det')?.trim() || null
  const type = sp.get('type') || null
  const searchTokens = tokenizeEmployeeSearch(sp.get('q')?.trim() ?? '')
  const hasSearch = searchTokens.length > 0

  const supabase = await createClient()

  const guardEmbed = hasSearch
    ? 'employees!subject_guard_id!inner(full_name, guard_code, position)'
    : 'employees!subject_guard_id(full_name, guard_code, position)'

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 requests. fetchKeysetRows pages the
  // (filed_at desc, id desc) order by keyset; the search's `employees.or` filters are a different PostgREST key, so they AND with the cursor's own .or().
  let read
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query = (supabase as any)
      .from('guard_requests')
      .select(
        `id, request_type, status, filing_supervisor_id, detachment_id,
         start_date, end_date, filed_at, reason, admin_note,
         ${guardEmbed},
         detachments!detachment_id(name)`,
      )
    if (det) query = query.eq('detachment_id', det)
    if (type) query = query.eq('request_type', type)
    if (hasSearch) {
      for (const t of searchTokens) {
        query = query.or(`guard_code.ilike.%${t}%,full_name.ilike.%${t}%`, { referencedTable: 'employees' })
      }
    }
      return query
    }, { sort: { column: 'filed_at', ascending: false }, maxRows: MAX_ROWS })
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  const { rows: raw, truncated } = read

  // Submitter (filing_supervisor_id → auth.users) name fan-out, chunked.
  const authIds = Array.from(new Set(raw.map((r) => r.filing_supervisor_id).filter(Boolean)))
  const userIdToName = new Map<string, string>()
  if (authIds.length) {
    const empsByUser = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
      authIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('employees').select('user_id, full_name').in('user_id', chunk),
    )
    for (const e of empsByUser) {
      if (e.user_id && e.full_name && !userIdToName.has(e.user_id)) userIdToName.set(e.user_id, e.full_name)
    }
    const missing = authIds.filter((id) => !userIdToName.has(id))
    if (missing.length) {
      const profs = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>(
        missing,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, full_name').in('id', chunk),
      )
      for (const p of profs) {
        userIdToName.set(p.id, [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '')
      }
    }
  }

  const fmtDate = (d: string | null) => (d ? String(d).slice(0, 10) : '')
  const fmtTs = (d: string | null) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '')

  const rows: ExportRow[] = raw.map((r) => ({
    status: r.status ?? '',
    type: REQUEST_TYPE_LABEL[r.request_type as RequestType] ?? r.request_type ?? '',
    guard_code: r.employees?.guard_code ?? '',
    guard_name: r.employees?.full_name ?? '',
    detachment: r.detachments?.name ?? '',
    start_date: fmtDate(r.start_date),
    end_date: fmtDate(r.end_date),
    reason: r.reason ?? '',
    admin_note: r.admin_note ?? '',
    filed_by: r.filing_supervisor_id ? (userIdToName.get(r.filing_supervisor_id) ?? '') : '',
    filed_at: fmtTs(r.filed_at),
  }))

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — only the ${MAX_ROWS} most recently filed requests matching the filters were read; older requests are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`guard-requests-${today}.csv`, notice + csv)
}
