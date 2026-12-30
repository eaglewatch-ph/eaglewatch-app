import { notFound } from 'next/navigation'
import Link from 'next/link'
import { getAuthUser, requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import Beyond12Form, { type Beyond12EditValues } from '@/components/beyond-12/Beyond12Form'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'
import { BEYOND_12_MESSAGES } from '@/lib/beyond-12/action-types'
import { BEYOND_12_LIST_PATH } from '@/lib/beyond-12/paths'
import { getBeyond12ForView } from '@/lib/beyond-12/read'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'Edit Beyond 12 Hours Report' }

export const dynamic = 'force-dynamic'

export default async function EditBeyond12Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  await requireSupervisorOrAdminPage()
  const user = await getAuthUser()
  const view = await getBeyond12ForView(id)
  if (!view) notFound()
  const { row } = view
  const back = (
    <Link href={`${BEYOND_12_LIST_PATH}/${id}`} className="text-sm text-blue-600 hover:underline">Back to the report</Link>
  )
  if (!view.canEdit) {
    const closed = !!row.deployment_ack_at && !!row.manhour_ack_at
    const body = row.filed_via === 'guard' ? BEYOND_12_MESSAGES.legacy : closed ? BEYOND_12_MESSAGES.locked : "You don't cover this detachment, so you can't change this report."
    return (
      <ShellOwnerGate userId={user!.id}>
        <EmptyState title="This report can't be changed" body={body}>{back}</EmptyState>
      </ShellOwnerGate>
    )
  }

  const supabase = await createClient()
  // The roster of the report's own detachment (a guard already on the report stays selectable even if they have since moved).
  const { data: roster, error } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code')
    .eq('detachment_id', row.detachment_id)
    .eq('employee_type', 'guard')
    .in('status', [...EMPLOYEE_ACTIVE_WORKFORCE_STATUSES])
    .order('full_name', { ascending: true })
    .order('id', { ascending: true }) as { data: { id: string; full_name: string; guard_code: string | null }[] | null; error: unknown }
  if (error) throw new Error('Could not load the guards of this detachment.')

  const initial: Beyond12EditValues = {
    id: row.id, updated_at: view.updatedAt, stage: row.stage, report_type: row.report_type,
    guard_id: row.guard_id, guard_name: view.guardName, incident_date: row.incident_date, shift: row.shift,
    post_assigned: row.post_assigned, reason: row.reason, regular_end_at: row.regular_end_at, time_out_at: row.time_out_at,
    recalled_guard_id: row.recalled_guard_id, recalled_guard_name: view.recalledGuardName, recalled_at: row.recalled_at,
    recalled_time_in_at: row.recalled_time_in_at, recalled_duty_end_at: row.recalled_duty_end_at, unmanned_from_at: row.unmanned_from_at,
    hazard_pay: row.hazard_pay, reported_by_name: row.reported_by_name, no_guard_recalled: row.no_guard_recalled === true,
  }
  return (
    <ShellOwnerGate userId={user!.id}>
      <Beyond12Form
        mode="edit"
        detachmentId={row.detachment_id ?? ''}
        detachmentName={view.detachmentName ?? ''}
        userId={user!.id}
        rosterGuards={roster ?? []}
        defaultReportedBy={row.reported_by_name ?? ''}
        initial={initial}
        todayPht={getRequestTodayPHT()}
      />
    </ShellOwnerGate>
  )
}
