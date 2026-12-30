// CSV of the filtered "Employees with no login" list: same loader, gate and filters as the page.
import type { NextRequest } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { toCsv, csvResponse, type CsvColumn } from '@/lib/csv'
import { employeeStatusText, EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import { phtDateOf } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  emailText, filterNoLoginRows, parseNoLoginFilters, INVITE_STATE_LABELS, NO_DETACHMENT_LABEL, type NoLoginRow,
} from '@/lib/employees/no-login'
import { loadNoLogin } from '../data'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const COLUMNS: CsvColumn<NoLoginRow>[] = [
  { header: 'Name', accessor: (r) => r.name },
  { header: 'Guard code', accessor: (r) => r.code ?? '' },
  { header: 'Type', accessor: (r) => EMPLOYEE_TYPE_LABELS[r.type] ?? r.type },
  { header: 'Position', accessor: (r) => r.position ?? '' },
  { header: 'Detachment', accessor: (r) => r.detachment ?? NO_DETACHMENT_LABEL },
  { header: 'Status', accessor: (r) => employeeStatusText(r.status) },
  { header: 'E-mail', accessor: (r) => emailText(r.email) },
  { header: 'Invite', accessor: (r) => INVITE_STATE_LABELS[r.invite] },
  { header: 'Invite expires', accessor: (r) => (r.inviteExpiresAt ? phtDateOf(r.inviteExpiresAt) : '') },
]

export async function GET(req: NextRequest) {
  // Route handlers don't run the HR layout's gate; a section gate alone admits a classified non-admin.
  const access = await requireAdminSection('human-resources')
  if (!access.isAdmin) redirect('/dashboard')
  const { rows } = await loadNoLogin()
  const filters = parseNoLoginFilters((key) => req.nextUrl.searchParams.get(key))
  return csvResponse(`employees-no-login-${getRequestTodayPHT()}.csv`, toCsv(COLUMNS, filterNoLoginRows(rows, filters)))
}
