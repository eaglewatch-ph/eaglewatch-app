// app/dashboard/admin/deployment/awol-notices/export/route.ts
//
// CSV export of AWOL review candidates (unconfirmed, open cases).
// Mirrors the template at active/export/route.ts exactly.

import { NextRequest } from 'next/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { loadPriorAwolCounts } from '@/lib/awol/repeat-awol'
import { todayPHT, phtDateOf } from '@/lib/datetime/pht'
import { fetchKeysetRows, sortByColumnNullsLastThenId } from '@/lib/dashboard/fetch-keyset-rows'
import { classifyFiling, BUCKET_LABEL } from '@/lib/awol/resumed-filing'

export const dynamic = 'force-dynamic'

const MAX_ROWS = 5000
// Ceiling on cases read before the earliest MAX_ROWS are kept. The helper has no "no cap" mode; open AWOL cases are far below this, and hitting it fails the export loudly.
const READ_CEILING = 200_000

type ExportRow = {
  guard_code: string
  guard_name: string
  contact_number: string
  detachment: string
  last_duty_date: string
  hold_state: string
  detection_reason: string
  period_code: string
  prior_real_awol_count: number | string
  /** Resumed-filing triage — the same classifier the Review tab groups by, so a
   *  CSV taken to a meeting can never disagree with the screen it came from. */
  filing_state: string
  last_dtr_present: string
  days_after_detection: number | string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Guard Code',            accessor: (r) => r.guard_code },
  { header: 'Guard Name',            accessor: (r) => r.guard_name },
  { header: 'Contact Number',        accessor: (r) => r.contact_number },
  { header: 'Detachment',            accessor: (r) => r.detachment },
  { header: 'Last Duty Date',        accessor: (r) => r.last_duty_date },
  { header: 'Hold State',            accessor: (r) => r.hold_state },
  { header: 'Detected Via',          accessor: (r) => r.detection_reason },
  { header: 'Period Code',           accessor: (r) => r.period_code },
  { header: 'Prior Real AWOL Count', accessor: (r) => r.prior_real_awol_count },
  { header: 'Attendance State',      accessor: (r) => r.filing_state },
  { header: 'Last DTR Present',      accessor: (r) => r.last_dtr_present },
  { header: 'Days After Detection',  accessor: (r) => r.days_after_detection },
]

export async function GET(_req: NextRequest) {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'deployment')) {
    return new Response('Forbidden', { status: 403 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = await createClient() as any

  // The API answers at most 1,000 rows per request, so a plain .limit(MAX_ROWS) silently stopped at 1,000 review candidates. last_duty_date is NOT a safe cursor: the
  // AWOL sweep rewrites it on open cases, so a case could repeat or vanish between pages. fetchKeysetRows pages by the immutable id alone (sort: null);
  // EVERY matching case is read this way, then sorted in memory into the CSV's order (last duty date ascending, no date last, then id) and cut to the earliest MAX_ROWS.
  let read
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    read = await fetchKeysetRows<Record<string, any>>(
      () =>
        supabase
          .from('awol_cases')
          .select(
            // contact_number used to ride along here. The employees column grant
            // closes it to every signed-in user, so it is fetched with the
            // service-role client below and this query stays on the session client,
            // where awol_cases' own RLS still applies.
            'id, employee_id, last_duty_date, created_at, hold_state, detection_reason, period_code, employees(full_name, guard_code), detachments!detachment_id(name)',
          )
          .is('closed_at', null)
          .is('confirmed_at', null),
      { sort: null, maxRows: READ_CEILING },
    )
  } catch (e) {
    return new Response(`Export failed: ${e instanceof Error ? e.message : 'read failed'}`, { status: 500 })
  }
  // Reading hit the ceiling: the earliest cases may be missing, so fail rather than print a wrong file.
  if (read.truncated) return new Response(`Export failed: more than ${READ_CEILING} open cases`, { status: 500 })
  const sorted = sortByColumnNullsLastThenId(read.rows, 'last_duty_date')
  const truncated = sorted.length > MAX_ROWS
  const cases = truncated ? sorted.slice(0, MAX_ROWS) : sorted

  // Compute prior-real-AWOL count per candidate guard (same logic as page.tsx)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const candIds = Array.from(new Set((cases ?? []).map((c: any) => c.employee_id).filter(Boolean))) as string[]
  // A failed read must not print every guard as a first-timer in the file: fail the export like the case read above.
  let priorByGuard: Map<string, number>
  try {
    priorByGuard = await loadPriorAwolCounts(supabase, candIds)
  } catch (e) {
    console.error('[awol] export prior-case read failed', { error: e })
    return new Response('Export failed: could not read earlier AWOL cases', { status: 500 })
  }
  const piiByGuard = await loadEmployeePii(
    candIds, ['contact_number'],
    "getAdminAccess() + canViewSection('deployment') at the top of this route",
  )

  // Same single-RPC read the Review page uses (see page.tsx). A failure here
  // degrades the three triage columns to blank rather than failing the export —
  // the rest of the sheet is still the thing the user asked for.
  const lastPresentByGuard = new Map<string, string>()
  if (candIds.length) {
    const { data: lp } = await supabase.rpc('awol_last_present_dates', { p_guard_ids: candIds })
    for (const r of ((lp ?? []) as { guard_id: string; last_present: string | null }[])) {
      if (r.last_present) lastPresentByGuard.set(r.guard_id, r.last_present)
    }
  }
  const todayStr = todayPHT()

  const fmtDate = (d: string | null | undefined): string => (d ? String(d).slice(0, 10) : '')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: ExportRow[] = (cases ?? []).map((c: any) => ({
    guard_code: c.employees?.guard_code ?? '',
    guard_name: c.employees?.full_name ?? '',
    contact_number: piiByGuard.get(c.employee_id)?.contact_number ?? '',
    detachment: c.detachments?.name ?? '',
    last_duty_date: fmtDate(c.last_duty_date),
    hold_state: c.hold_state ?? '',
    detection_reason: c.detection_reason ?? '',
    period_code: c.period_code ?? '',
    prior_real_awol_count: priorByGuard.get(c.employee_id) ?? 0,
    ...(() => {
      const sig = classifyFiling({
        detectedOn: phtDateOf(c.created_at),
        lastPresent: lastPresentByGuard.get(c.employee_id) ?? null,
        today: todayStr,
      })
      return {
        filing_state: BUCKET_LABEL[sig.bucket],
        last_dtr_present: sig.lastPresent ?? '',
        days_after_detection: sig.daysAfterDetection ?? '',
      }
    })(),
  }))

  const csv = toCsv(COLUMNS, rows)
  const notice = truncated ? `# Export limited to first ${MAX_ROWS} rows — only the earliest ${MAX_ROWS} review candidates by last duty date were kept; the later cases are not in this file.\r\n` : ''
  const today = todayPHT()
  return csvResponse(`awol-review-candidates-${today}.csv`, notice + csv)
}
