import { requireSupervisorOrAdminPage, getAuthUser } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import Beyond12Form from '@/components/beyond-12/Beyond12Form'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import PickDetachment from '@/components/supervisors-portal/PickDetachment'
import { PORTAL_BASE } from '@/components/nav/portal-nav-config'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES } from '@/lib/employee-statuses'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'New Beyond 12 Hours Report' }

export const dynamic = 'force-dynamic'

export default async function NewBeyond12Page({
  searchParams,
}: {
  searchParams: Promise<{ det?: string; dets?: string; sup?: string; client?: string; view?: string }>
}) {
  const scope = await searchParams
  const { det } = scope
  const access = await requireSupervisorOrAdminPage()
  // The service worker caches this path by pathname, so EVERY branch below renders inside the gate
  // (the picker lists this supervisor's detachments): the next account on the phone gets a refusal.
  const user = await getAuthUser()
  if (!det) {
    return (
      <ShellOwnerGate userId={user!.id}>
        <PickDetachment
          access={access}
          path={`${PORTAL_BASE}/daily-reports/beyond-12-hours/new`}
          params={scope}
          title="Pick a detachment"
          body="Pick a detachment from the header first."
        />
      </ShellOwnerGate>
    )
  }
  if (!access.detachmentIds.includes(det)) {
    return (
      <ShellOwnerGate userId={user!.id}>
        <EmptyState title="Access denied" body="You don't have access to this detachment." />
      </ShellOwnerGate>
    )
  }

  const supabase = await createClient()
  const { data: detRow } = await (supabase as any)
    .from('detachments').select('id, name').eq('id', det).single() as { data: { id: string; name: string } | null }
  if (!detRow) {
    return (
      <ShellOwnerGate userId={user!.id}>
        <div className="px-6 py-6">Detachment not found.</div>
      </ShellOwnerGate>
    )
  }

  const [{ data: roster, error: rosterError }, { data: me }] = await Promise.all([
    (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code')
      .eq('detachment_id', det)
      .eq('employee_type', 'guard')
      .in('status', [...EMPLOYEE_ACTIVE_WORKFORCE_STATUSES])
      .order('full_name', { ascending: true })
      .order('id', { ascending: true }) as Promise<{ data: { id: string; full_name: string; guard_code: string | null }[] | null; error: unknown }>,
    (supabase as any).from('profiles').select('full_name').eq('id', user!.id).maybeSingle() as Promise<{ data: { full_name: string | null } | null }>,
  ])
  if (rosterError) throw new Error('Could not load the guards of this detachment.')

  return (
    <ShellOwnerGate userId={user!.id}>
      <Beyond12Form
        mode="new"
        detachmentId={detRow.id}
        detachmentName={detRow.name}
        userId={user!.id}
        rosterGuards={roster ?? []}
        defaultReportedBy={me?.full_name ?? ''}
        todayPht={getRequestTodayPHT()}
        nowMs={getRequestNow()}
      />
    </ShellOwnerGate>
  )
}
