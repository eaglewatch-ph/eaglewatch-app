// app/dashboard/admin/deployment/arrival-soundoffs/export/route.ts
//
// CSV export of the Arrival Sound-offs dashboard, honoring the SAME filters the
// page exposes (status / detachment / from / to) so the download is exactly the
// on-screen view — including the default-Overdue resolution (a missing `status`
// param exports Overdue, ?status=all exports everything). Streams a downloadable
// CSV via Content-Disposition: attachment.
//
// Route handlers do NOT run the segment's layout, so this re-applies the
// deployment-section view gate itself. The reader self-gates on the kill-switch
// (empty when the feature is dark → a headers-only CSV).

import { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getArrivalObligations } from '@/lib/deployment-soundoff/read'
import { resolveArrivalStatusFilter, resolveArrivalSort } from '@/lib/deployment-soundoff/dashboard-filters'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type ExportRow = {
  guard_code: string
  guard_name: string
  detachment: string
  shift: string
  effective_date: string
  expected_arrival: string
  deadline: string
  status: string
  late: string
  minutes_late: string
  satisfied_by: string
  recorded_by: string
  recorded_by_role: string
  satisfied_at: string
}

const COLUMNS: CsvColumn<ExportRow>[] = [
  { header: 'Guard Code',           accessor: (r) => r.guard_code },
  { header: 'Guard Name',           accessor: (r) => r.guard_name },
  { header: 'Detachment',           accessor: (r) => r.detachment },
  { header: 'Shift',                accessor: (r) => r.shift },
  { header: 'Effective Date',       accessor: (r) => r.effective_date },
  { header: 'Expected Arrival',     accessor: (r) => r.expected_arrival },
  { header: 'Deadline',             accessor: (r) => r.deadline },
  { header: 'Status',               accessor: (r) => r.status },
  { header: 'Late',                 accessor: (r) => r.late },
  { header: 'Minutes Late',         accessor: (r) => r.minutes_late },
  { header: 'Satisfied By',         accessor: (r) => r.satisfied_by },
  { header: 'Recorded By',          accessor: (r) => r.recorded_by },
  { header: 'Recorded By Role',     accessor: (r) => r.recorded_by_role },
  { header: 'Satisfied/Recorded At', accessor: (r) => r.satisfied_at },
]

// PHT-explicit timestamp/time formatters (Asia/Manila) so the CSV reads in the
// operator's zone regardless of where the export runs (CLAUDE.md §5).
function fmtTsPHT(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return formatPhtDateTime(d, 'medium')
}

const SHIFT_LABEL: Record<string, string> = { DS: 'Day', NS: 'Night' }
const SATISFIER_LABEL: Record<string, string> = {
  verified: 'Verified (guard self-file)',
  relayed: 'Relayed (officer)',
  dar: 'DAR time-in',
  soundoff: 'Daily sound-off',
}
const ROLE_LABEL: Record<string, string> = {
  admin: 'Admin', supervisor: 'Supervisor', sa: 'SA', guard: 'Guard',
}

function statusLabel(state: string, late: boolean): string {
  if (state === 'confirmed') return late ? 'Confirmed (late)' : 'Confirmed'
  if (state === 'overdue') return 'Overdue'
  return 'Pending'
}

export async function GET(req: NextRequest) {
  // Deployment-section view gate (redirects to /login or the no-access page).
  const access = await requireAdminSection('deployment')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the arrival reader uses the service-role client.
  if (!access.isAdmin) redirect('/dashboard')

  const sp = req.nextUrl.searchParams
  const status = resolveArrivalStatusFilter(sp.get('status'))
  const detachment = sp.get('detachment') || undefined
  const dateFrom = sp.get('from') || undefined
  const dateTo = sp.get('to') || undefined

  // No pagination → the full filtered set, ordered to MATCH the on-screen view
  // (same `sort` param the table uses; defaults to most-overdue-first). The
  // reader caps work to enabled detachments on/after launch.
  const { rows: obligations } = await getArrivalObligations({
    detachmentIds: detachment ? [detachment] : null,
    status,
    dateFrom,
    dateTo,
    sort: resolveArrivalSort(sp.get('sort')),
  })

  const rows: ExportRow[] = obligations.map((r) => ({
    guard_code: r.guardCode ?? '',
    guard_name: r.guardName ?? '',
    detachment: r.detachmentName ?? '',
    shift: r.shift ? (SHIFT_LABEL[r.shift] ?? r.shift) : '',
    effective_date: r.effectiveDate,
    expected_arrival: fmtTsPHT(r.status.expectedArrival),
    deadline: fmtTsPHT(r.status.deadline),
    status: r.status.arrivalUnrecorded ? 'Arrival not recorded' : statusLabel(r.status.state, r.status.late),
    late: r.status.state === 'confirmed' && !r.status.arrivalUnrecorded ? (r.status.late ? 'Yes' : 'No') : '',
    minutes_late: r.status.minutesLate != null ? String(r.status.minutesLate) : '',
    satisfied_by: r.status.satisfiedBy ? (SATISFIER_LABEL[r.status.satisfiedBy] ?? r.status.satisfiedBy) : '',
    recorded_by: r.recordedByName ?? '',
    recorded_by_role: r.recordedByRole ? (ROLE_LABEL[r.recordedByRole] ?? r.recordedByRole) : '',
    satisfied_at: fmtTsPHT(r.status.satisfiedAt),
  }))

  const csv = toCsv(COLUMNS, rows)
  const today = todayPHT()
  return csvResponse(`arrival-soundoffs-${today}.csv`, csv)
}
