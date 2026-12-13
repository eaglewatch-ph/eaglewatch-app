// app/dashboard/admin/deployment/awol-notices/active/export/route.ts
//
// CSV export of active AWOL cases (open, confirmed). Streams a downloadable
// CSV via Content-Disposition: attachment.

import { NextRequest } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { loadPriorAwolCounts, ordinalAwol } from '@/lib/awol/repeat-awol'
import { daysSince } from '@/lib/awol/detect-pure'
import { todayPHT } from '@/lib/datetime/pht'
import { fetchKeysetRows, sortByColumnNullsLastThenId } from '@/lib/dashboard/fetch-keyset-rows'
import { latestSentNotice, type QueueNotice } from '@/lib/awol/returned-queue'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000
// Ceiling on cases read before the earliest MAX_ROWS are kept. The helper has no "no cap" mode; open AWOL cases are far below this, and hitting it fails the export loudly.
const READ_CEILING = 200_000

type ExportRow = {
  guard_code: string
  guard_name: string
  contact_number: string
  detachment: string
  last_duty: string
  aging_days: number | string
  repeat_awol: string
  last_day_off: string
  shift: string
  reason: string
  period_code: string
  hold_state: string
  delivery_status: string
  returned_at: string
  returned_reason: string
  resolution: string
  resolution_note: string
  remailed_at: string
  current_notice: number | string
  notice_1_date: string
  notice_2_date: string
  notice_3_date: string
  notice_4_date: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Guard Code',         accessor: (r) => r.guard_code },
  { header: 'Guard Name',         accessor: (r) => r.guard_name },
  { header: 'Contact Number',     accessor: (r) => r.contact_number },
  { header: 'Detachment',         accessor: (r) => r.detachment },
  { header: 'Last Duty Date',     accessor: (r) => r.last_duty },
  { header: 'Aging (days)',       accessor: (r) => r.aging_days },
  { header: 'Repeat AWOL',        accessor: (r) => r.repeat_awol },
  { header: 'Last Day Off',       accessor: (r) => r.last_day_off },
  { header: 'Shift',              accessor: (r) => r.shift },
  { header: 'Reason',             accessor: (r) => r.reason },
  { header: 'Period Code',        accessor: (r) => r.period_code },
  { header: 'Hold State',         accessor: (r) => r.hold_state },
  { header: 'Delivery Status',    accessor: (r) => r.delivery_status },
  { header: 'Returned At',        accessor: (r) => r.returned_at },
  { header: 'Returned Reason',    accessor: (r) => r.returned_reason },
  { header: 'Resolution',         accessor: (r) => r.resolution },
  { header: 'Resolution Note',    accessor: (r) => r.resolution_note },
  { header: 'Re-mailed At',       accessor: (r) => r.remailed_at },
  { header: 'Current Notice #',   accessor: (r) => r.current_notice },
  { header: '1st Notice Date',    accessor: (r) => r.notice_1_date },
  { header: '2nd Notice Date',    accessor: (r) => r.notice_2_date },
  { header: '3rd Notice Date',    accessor: (r) => r.notice_3_date },
  { header: '4th Notice Date',    accessor: (r) => r.notice_4_date },
]

export async function GET(req: NextRequest) {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }

  const sp = req.nextUrl.searchParams
  const q = (sp.get('q') ?? '').trim().toLowerCase()

  const supabase = await createClient()

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 active cases. last_duty_date is NOT a safe cursor: the
  // AWOL sweep rewrites it on open cases, so a case could repeat or vanish between pages. fetchKeysetRows pages by the immutable id alone (sort: null);
  // EVERY matching case is read this way, then sorted in memory into the CSV's order (last duty date ascending, no date last, then id) and cut to the earliest MAX_ROWS.
  let read
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(
      () =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any)
          .from('awol_cases')
          .select(
            // contact_number used to ride along in this embed. The employees column
            // grant closes it to every signed-in user, so it is read with the
            // service-role client below while this query stays on the session
            // client, where awol_cases' own RLS still applies.
            'id, employee_id, last_duty_date, last_day_off, shift, reason, current_notice_sequence, period_code, hold_state, employees(full_name, guard_code), detachments!detachment_id(name), awol_notices(id, sequence, date_sent, delivery_status, returned_at, returned_reason, returned_resolution, resolution_note, awol_notice_remails(remailed_at))',
          )
          .is('closed_at', null)
          .not('confirmed_at', 'is', null),
      { sort: null, maxRows: READ_CEILING },
    )
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  // Reading hit the ceiling: the earliest cases may be missing, so fail rather than print a wrong file.
  if (read.truncated) return new Response(`Export failed: more than ${READ_CEILING} open cases`, { status: 500 })
  const sorted = sortByColumnNullsLastThenId(read.rows, 'last_duty_date')
  // The search narrows the cases BEFORE the cut, so a match past the first MAX_ROWS is kept and the notice below reflects the searched count.
  const matching = q
    ? sorted.filter(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (c: any) =>
          (c.employees?.full_name ?? '').toLowerCase().includes(q) ||
          (c.employees?.guard_code ?? '').toLowerCase().includes(q) ||
          (c.detachments?.name ?? '').toLowerCase().includes(q),
      )
    : sorted
  const truncated = matching.length > MAX_ROWS
  const cases = truncated ? matching.slice(0, MAX_ROWS) : matching

  const fmtDate = (d: string | null | undefined): string => (d ? String(d).slice(0, 10) : '')
  const agingDays = (d: string | null | undefined): number | '' =>
    d ? Math.max(0, daysSince(String(d).slice(0, 10), todayPHT())) : ''

  // Repeat-AWOL: prior real (closed returned/permanent) case counts per guard.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const activeIds = Array.from(new Set((cases ?? []).map((c: any) => c.employee_id).filter(Boolean))) as string[]
  // A failed read must not print every guard as a first-timer in the file: fail the export like the case read above.
  let priorByGuard: Map<string, number>
  try {
    priorByGuard = await loadPriorAwolCounts(supabase, activeIds)
  } catch (e) {
    console.error('[awol] active export prior-case read failed', { error: e })
    return new Response('Export failed: could not read earlier AWOL cases', { status: 500 })
  }
  const piiByGuard = await loadEmployeePii(
    activeIds, ['contact_number'],
    "getAdminAccess() + canViewSection('deployment') at the top of this route",
  )

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: ExportRow[] = (cases ?? []).map((c: any) => {
    const bySeq: Record<number, string> = {}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rawNotices: any[] = c.awol_notices ?? []
    for (const n of rawNotices) {
      if (n.date_sent) bySeq[n.sequence] = fmtDate(n.date_sent)
    }
    const prior = priorByGuard.get(c.employee_id) ?? 0

    // Returned-letters columns (PR8b): computed from the LATEST sent notice,
    // same as the Active tab and every other returned-queue surface.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const qNotices: QueueNotice[] = rawNotices.map((n: any) => ({
      id: n.id, sequence: n.sequence, dateSent: n.date_sent, deliveryStatus: n.delivery_status,
      returnedResolution: n.returned_resolution ?? null, returnedAt: n.returned_at ?? null,
    }))
    const latest = latestSentNotice(qNotices)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const latestRaw = latest ? rawNotices.find((n: any) => n.id === latest.id) : null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const remails: any[] = latestRaw?.awol_notice_remails ?? []
    const remailedAt = remails.find((r) => r.remailed_at)?.remailed_at ?? null

    return {
      guard_code: c.employees?.guard_code ?? '',
      guard_name: c.employees?.full_name ?? '',
      contact_number: piiByGuard.get(c.employee_id)?.contact_number ?? '',
      detachment: c.detachments?.name ?? '',
      last_duty: fmtDate(c.last_duty_date),
      aging_days: agingDays(c.last_duty_date),
      repeat_awol: prior >= 1 ? `Yes (${ordinalAwol(prior)})` : '',
      last_day_off: fmtDate(c.last_day_off),
      shift: c.shift ?? '',
      reason: c.reason ?? '',
      period_code: c.period_code ?? '',
      hold_state: c.hold_state ?? '',
      delivery_status: latest?.deliveryStatus ?? '',
      returned_at: fmtDate(latestRaw?.returned_at),
      returned_reason: latestRaw?.returned_reason ?? '',
      resolution: latest?.returnedResolution ?? '',
      resolution_note: latestRaw?.resolution_note ?? '',
      remailed_at: fmtDate(remailedAt),
      current_notice: c.current_notice_sequence ?? 0,
      notice_1_date: bySeq[1] ?? '',
      notice_2_date: bySeq[2] ?? '',
      notice_3_date: bySeq[3] ?? '',
      notice_4_date: bySeq[4] ?? '',
    }
  })

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — only the earliest ${MAX_ROWS} active cases by last duty date were kept; the later cases are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`awol-active-notices-${today}.csv`, notice + csv)
}
