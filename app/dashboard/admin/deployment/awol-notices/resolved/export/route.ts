// app/dashboard/admin/deployment/awol-notices/resolved/export/route.ts
//
// CSV export of resolved (closed) AWOL cases. Streams a downloadable CSV
// via Content-Disposition: attachment. Honors ?q= (search) and ?outcome=
// query params so the CSV matches whatever the on-screen filter shows.

import { NextRequest } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { latestSentNotice } from '@/lib/awol/returned-queue'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000
// Ceiling on closed cases read by a search before the newest MAX_ROWS matches are kept. The helper has no "no cap" mode; hitting it fails the export loudly.
const READ_CEILING = 200_000

const ORDINAL_LABELS: Record<number, string> = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th' }

function fmtMaxNotice(n: number | null | undefined): string {
  if (!n) return ''
  return ORDINAL_LABELS[n] ?? String(n)
}

type ExportRow = {
  guard_code: string
  guard_name: string
  contact_number: string
  detachment: string
  outcome: string
  max_notice: string
  confirmed_at: string
  last_duty: string
  closed_at: string
  closing_movement: string
  delivery_status_latest: string
  returned_reason: string
  resolution: string
}

const DELIVERY_LABEL: Record<string, string> = {
  mailed: 'Mailed',
  delivered: 'Delivered',
  returned: 'Returned',
}

const RESOLUTION_LABEL: Record<string, string> = {
  remail_queued: 'Re-mail queued',
  remailed: 'Re-mailed',
  acknowledged: 'Written off',
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Guard Code',   accessor: (r) => r.guard_code },
  { header: 'Guard Name',   accessor: (r) => r.guard_name },
  { header: 'Contact Number', accessor: (r) => r.contact_number },
  { header: 'Detachment',   accessor: (r) => r.detachment },
  { header: 'Outcome',      accessor: (r) => r.outcome },
  { header: 'How Far',      accessor: (r) => r.max_notice },
  { header: 'Confirmed At', accessor: (r) => r.confirmed_at },
  { header: 'Last Duty',    accessor: (r) => r.last_duty },
  { header: 'Closed At',    accessor: (r) => r.closed_at },
  { header: 'Closing Movement', accessor: (r) => r.closing_movement },
  { header: 'Delivery Status (latest)', accessor: (r) => r.delivery_status_latest },
  { header: 'Returned Reason', accessor: (r) => r.returned_reason },
  { header: 'Resolution',   accessor: (r) => r.resolution },
]

export async function GET(req: NextRequest) {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }

  const sp = req.nextUrl.searchParams
  const q = (sp.get('q') ?? '').trim().toLowerCase()
  const outcomeParam = (sp.get('outcome') ?? '').trim().toLowerCase()

  const supabase = await createClient()

  // contact_number used to ride along in this embed. The employees column
  // grant closes it to every signed-in user, so it is read with the
  // service-role client below while these queries stay on the session
  // client, where awol_cases' own RLS still applies.
  const FULL_SELECT =
    'id, employee_id, closed_at, outcome, confirmed_at, last_duty_date, current_notice_sequence, employees(full_name, guard_code), detachments!detachment_id(name), guard_movement_reports!closing_movement_id(movement_type, effective_date), awol_notices(sequence, date_sent, delivery_status, returned_reason, returned_resolution)'
  // Closed cases narrowed by the outcome filter IN THE DATABASE, so the row cap below counts only matching cases (a filter applied after the cap would
  // miss a matching case older than the cap). Outcome values are lowercase; same filter as the on-screen Resolved page.
  const closedCases = (select: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query = (supabase as any).from('awol_cases').select(select).not('closed_at', 'is', null)
    if (outcomeParam) query = query.eq('outcome', outcomeParam)
    return query
  }

  // The API answers at most 1,000 rows per request (supabase max_rows), so a plain .limit(MAX_ROWS) silently stops at 1,000. fetchKeysetRows pages the
  // newest-first window by KEYSET on the total order (closed_at desc, id desc) and reads one row past it, which tells "exactly the cap" from "older cases exist".
  // An OFFSET page would shift by one for every case that commits mid-export (approveBatch stamps many cases with one closed_at taken before commit, so no
  // upper bound on closed_at can fence them out); a keyset page never repeats a case and never skips one that was already closed.
  const newestFirst = { column: 'closed_at', ascending: false }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cases: Record<string, any>[]
  let truncated: boolean
  try {
    if (q) {
      // A search must narrow the cases BEFORE the cap (the on-screen page does the same): read a light index of every closed case, filter it in memory
      // (same name/code/detachment substring semantics as the page), keep the newest MAX_ROWS matches, then load the full rows for just those ids.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const index = await fetchKeysetRows<Record<string, any>>(
        () => closedCases('id, closed_at, employees(full_name, guard_code), detachments!detachment_id(name)'),
        { sort: newestFirst, maxRows: READ_CEILING },
      )
      // Reading hit the ceiling: the newest cases may be missing from the search, so fail rather than print a wrong file.
      if (index.truncated) return new Response(`Export failed: more than ${READ_CEILING} closed cases`, { status: 500 })
      const matches = index.rows.filter(
        (c) =>
          (c.employees?.full_name ?? '').toLowerCase().includes(q) ||
          (c.employees?.guard_code ?? '').toLowerCase().includes(q) ||
          (c.detachments?.name ?? '').toLowerCase().includes(q),
      )
      truncated = matches.length > MAX_ROWS
      const ids = matches.slice(0, MAX_ROWS).map((c) => c.id as string)
      // Ids go in chunks (never 100+ UUIDs in one .in); any chunk error throws rather than dropping ids.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const full = await selectAllInChunks<Record<string, any>>(ids, (chunk) => closedCases(FULL_SELECT).in('id', chunk))
      // The chunked read answers in no particular order: restore the index's newest-first order.
      const byId = new Map(full.map((c) => [c.id as string, c]))
      cases = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const read = await fetchKeysetRows<Record<string, any>>(() => closedCases(FULL_SELECT), { sort: newestFirst, maxRows: MAX_ROWS })
      cases = read.rows
      truncated = read.truncated
    }
  } catch (e) {
    // A failed page read must never become a short CSV that looks complete.
    const message = e instanceof Error ? e.message : 'read failed'
    return new Response(`Export failed: ${message}`, { status: 500 })
  }

  const piiByGuard = await loadEmployeePii(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cases.map((c: any) => c.employee_id as string | null),
    ['contact_number'],
    "getAdminAccess() + canViewSection('deployment') at the top of this route",
  )

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: ExportRow[] = cases.map((c: any) => {
    const cm = c.guard_movement_reports
    const cmLabel = cm ? (MOVEMENT_LABEL[cm.movement_type as keyof typeof MOVEMENT_LABEL] ?? cm.movement_type) : ''
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const notices = ((c.awol_notices ?? []) as any[]).map((n) => ({
      sequence: n.sequence as number,
      dateSent: n.date_sent as string | null,
      deliveryStatus: n.delivery_status as string | null,
      returnedReason: n.returned_reason as string | null,
      returnedResolution: n.returned_resolution as string | null,
    }))
    const latest = latestSentNotice(notices)
    return {
      guard_code: c.employees?.guard_code ?? '',
      guard_name: c.employees?.full_name ?? '',
      contact_number: piiByGuard.get(c.employee_id)?.contact_number ?? '',
      detachment: c.detachments?.name ?? '',
      outcome: c.outcome ?? '',
      max_notice: fmtMaxNotice(c.current_notice_sequence),
      confirmed_at: formatPhtDateTime(c.confirmed_at, 'medium', { fallback: '' }),
      last_duty: c.last_duty_date ?? '',
      closed_at: formatPhtDateTime(c.closed_at, 'medium', { fallback: '' }),
      closing_movement: cmLabel && cm?.effective_date ? `${cmLabel} (${cm.effective_date})` : cmLabel,
      delivery_status_latest: latest?.deliveryStatus ? (DELIVERY_LABEL[latest.deliveryStatus] ?? latest.deliveryStatus) : '',
      returned_reason: latest?.returnedReason ?? '',
      resolution: latest?.returnedResolution ? (RESOLUTION_LABEL[latest.returnedResolution] ?? latest.returnedResolution) : '',
    }
  })

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated
    ? q
      ? `# Export limited to first ${MAX_ROWS} rows — only the ${MAX_ROWS} most recently closed matching cases are in this file; older matches are not.\r\n`
      : `# Export limited to first ${MAX_ROWS} rows — only the ${MAX_ROWS} most recently closed cases were read; older cases are not in this file.\r\n`
    : ''
  const today = todayPHT()
  return csvResponse(`awol-resolved-notices-${today}.csv`, notice + csv)
}
