import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin, getAuthUser } from '@/lib/auth'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { BackLink } from '@/components/nav/BackLink'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { cn } from '@/lib/utils'
import { FORM_PAGE } from '@/lib/ui/page-width'
import { loadOptionListOrEmpty } from '@/lib/option-lists/load'
import EditAccessibilityForm from './EditAccessibilityForm'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { isUuid } from '@/lib/uuid'

export const metadata = { title: 'Edit Accessibility Report' }


type Report = {
  id: string
  employee_id: string
  submitted_by: string | null
  submitted_at: string
  contact_number: string | null
  civil_status: string | null
  address_line_1: string | null
  address_line_2: string | null
  city: string | null
  mode_of_transportation: string | null
  travel_time_to_detachment: string | null
  travel_time_home: string | null
  children_visit_frequency: string | null
  spouse_visit_frequency: string | null
}

export default async function EditAccessibilityReportPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const { id } = await params
  // A malformed id would make Postgres reject the read (a Retry that can never work): it is a 404, same as an unknown id.
  if (!isUuid(id)) notFound()
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: report, error: reportError, status: reportStatus } = await supabase
    .from('accessibility_reports')
    .select('*')
    .eq('id', id)
    .maybeSingle<Report>()
  // A failed read is not "this report does not exist": say so, with Retry. Only a clean "no row" is a 404.
  if (reportError || (reportStatus === 0 && !report)) {
    console.error('[accessibility] report read failed', { error: reportError })
    return (
      <div className={cn(FORM_PAGE, 'py-4 sm:py-6 space-y-4')}>
        <BackLink href={`/dashboard/admin/deployment/accessibility/${id}`}>Back to the report</BackLink>
        <PageHeading title="Edit accessibility report" />
        <LoadFailedAlert what="this report" />
      </div>
    )
  }
  if (!report) notFound()

  const [{ data: emp, error: empError }, { data: profile }, { options: cityOptions, perms: cityPerms, degraded: cityDegraded }] = await Promise.all([
    supabase.from('employees').select('id, full_name, guard_code').eq('id', report.employee_id).maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>(),
    supabase.from('profiles').select('roles, status').eq('id', user.id).maybeSingle<{ roles: string[] | null; status: string }>(),
    loadOptionListOrEmpty('city'),
  ])

  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(activeRolesOf(profile))
  if (!isAdmin && report.submitted_by !== user.id) {
    redirect(`/dashboard/admin/deployment/accessibility/${id}`)
  }

  return (
    <div className={cn(FORM_PAGE, 'py-4 sm:py-6 space-y-4')}>
      <BreadcrumbName value={id} label={emp?.full_name} />
      <BackLink href={`/dashboard/admin/deployment/accessibility/${id}`}>Back to the report</BackLink>
      <PageHeading
        title="Edit accessibility report"
        caption={empError
          ? 'Couldn\u2019t load the guard\u2019s name'
          : `${emp?.full_name ?? 'Employee'}${emp?.guard_code ? ` · Guard Code ${emp.guard_code}` : ''}`}
      />
      <EditAccessibilityForm report={report} cityOptions={cityOptions} cityPerms={cityPerms} cityDegraded={cityDegraded} />
    </div>
  )
}
