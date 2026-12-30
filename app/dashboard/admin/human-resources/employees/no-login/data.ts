// One loader for the "Employees with no login" page and its CSV export, so the download can never disagree
// with the screen. It gates itself: the layout does not run for the export route.
import 'server-only'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { applyCohortFilter } from '@/lib/employees/list-filter'
import { getRequestNow } from '@/lib/datetime/request-now'
import { EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST, PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import {
  hasNoLogin, inviteStateFor, summarizeByDetachment, type DetachmentSummary, type NoLoginRow,
} from '@/lib/employees/no-login'
import type { EmployeeType } from '@/types/master-lists'

export interface NoLoginData {
  /** everyone without a login, by name then id (unique, so pages never overlap) */
  rows: NoLoginRow[]
  summary: DetachmentSummary[]
  currentTotal: number
}

interface EmployeeRead {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string
  employee_type: EmployeeType
  position: string | null
  is_placeholder: boolean | null
  detachment_id: string | null
  user_id: string | null
  linked_user_ids: (string | null)[] | null
  detachments: { name: string } | null
}

interface InviteRead {
  id: string
  employee_id: string
  consumed_at: string | null
  expires_at: string
}

export async function loadNoLogin(): Promise<NoLoginData> {
  const access = await requireAdminSection('human-resources')
  // The e-mail and invite reads below are service-role: admin tier only, as the employee profile (requireAdmin).
  if (!access.isAdmin) redirect('/dashboard')

  // Who is listed is read as the signed-in viewer, so RLS decides which employees they may see.
  const supabase = await createClient()
  // Office staff are outside the field cohort by type, whatever their status says (as on the Employees list).
  const current = await fetchAllRows<EmployeeRead>(() => applyCohortFilter((supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status, employee_type, position, is_placeholder, detachment_id, user_id, linked_user_ids, detachments!detachment_id(name)')
    .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
    .not('status', 'in', EMPLOYEE_TRAINING_ONLY_STATUS_IN_LIST), 'field'))
  const missing = current.filter((e) => hasNoLogin(e.user_id, e.linked_user_ids))
  const ids = missing.map((e) => e.id)

  const admin = createAdminClient()
  const [pii, invites] = await Promise.all([
    loadEmployeePii(ids, ['email'], "requireAdminSection('human-resources') + isAdmin in loadNoLogin"),
    // A failed read throws: read as "no invites" it would show everyone as never invited and e-mail them again.
    selectAllInChunks<InviteRead>(ids, (chunk) => (admin as any)
      .from('training_invites')
      .select('id, employee_id, consumed_at, expires_at')
      .in('employee_id', chunk)),
  ])
  const invitesById = new Map<string, InviteRead[]>()
  for (const i of invites) invitesById.set(i.employee_id, [...(invitesById.get(i.employee_id) ?? []), i])

  const now = getRequestNow()
  const rows = missing.map((e): NoLoginRow => {
    const invite = inviteStateFor(invitesById.get(e.id) ?? [], now)
    return {
      id: e.id,
      name: e.full_name ?? '',
      code: e.guard_code,
      type: e.employee_type,
      position: e.position,
      status: e.status,
      detachmentId: e.detachment_id,
      detachment: e.detachments?.name ?? null,
      email: pii.get(e.id)?.email ?? null,
      isPlaceholder: !!e.is_placeholder,
      invite: invite.state,
      inviteExpiresAt: invite.expiresAt,
    }
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

  const summary = summarizeByDetachment(current.map((e) => ({
    detachmentId: e.detachment_id,
    detachment: e.detachments?.name ?? null,
    noLogin: hasNoLogin(e.user_id, e.linked_user_ids),
  })))

  return { rows, summary, currentTotal: current.length }
}
