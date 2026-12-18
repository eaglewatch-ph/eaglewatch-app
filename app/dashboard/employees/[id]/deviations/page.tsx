import Link from 'next/link'
import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import type { Crumb } from '@/lib/nav/breadcrumbs/build-trail'
import DeviationsPanel, { defaultDeviationsPeriod } from './DeviationsPanel'
import SevenDayHistory from './SevenDayHistory'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { isAdminRole } from '@/lib/roles'
import { canViewDutyPattern } from '@/lib/dtr/duty-pattern-access'

export const metadata = { title: 'Guard Deviations' }


export const revalidate = 30

export default async function EmployeeDeviationsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ periodStart?: string; periodEnd?: string }>
}) {
  const { id } = await params
  const sp = await searchParams
  const supabase = await createClient()

  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  // 'supervisor' is NOT admin (row-scoped sound-offs / DTR): canViewDutyPattern below scopes supervisors and SAs.
  const isAdmin = isAdminRole(roles)
  if (!isAdmin && !roles.includes('sa') && !roles.includes('supervisor')) redirect('/dashboard')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: employee } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, employee_type, status, detachment_id, detachments!detachment_id(name, client_id, clients(name))')
    .eq('id', id)
    .single()
  if (!employee) notFound()

  // The guard is theirs (home detachment in scope, alias-aware, head scope) or they can already see a row of the guard's under RLS
  // (a borrowed guard). Out of scope -> the existing not-allowed redirect. Same gate as the Duty Pattern page.
  const allowed = await canViewDutyPattern(supabase, {
    userId: user.id, roles, guardId: id, guardDetachmentId: employee.detachment_id ?? null,
  })
  if (!allowed) redirect('/dashboard')

  const { periodStart, periodEnd } = defaultDeviationsPeriod(sp)

  const detachmentName: string = employee.detachments?.name ?? ''
  const clientName: string = employee.detachments?.clients?.name ?? ''

  // Pick the right Non-Compliance breadcrumb target based on the employee's
  // home detachment's client. Falls back to no breadcrumb for other clients.
  const clientKey = clientName.toLowerCase()
  const nonComplianceHref =
      clientKey === 'mcdonalds'     ? '/dashboard/reports/securityassistant/mcdonalds/noncompliance'
    : clientKey === 'planet sports' ? '/dashboard/reports/securityassistant/planet-sports/noncompliance'
    : null

  // Profile page is admin-gated — only render the link for elevated viewers so
  // SAs don't tap a link that just redirects them away. Admin viewers are
  // redirected straight to the consolidated profile page with the right tab
  // pre-selected so they get the same in-place UX as the rest of the tabs.
  const profileHref = isAdmin
    ? `/dashboard/admin/human-resources/employees/${id}?tab=Deviations&periodStart=${periodStart}&periodEnd=${periodEnd}`
    : null

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-3 sm:py-4 md:py-6 pb-24 sm:pb-6 space-y-4 md:space-y-6')}>
      <SetBreadcrumbs items={(() => {
        const items: Crumb[] = []
        if (nonComplianceHref) items.push({ label: 'Non-Compliance', href: nonComplianceHref })
        items.push({ label: 'Deviations' })
        items.push({ label: 'Duty Pattern', href: `/dashboard/employees/${id}/consecutive-duty` })
        return items
      })()} />

      <div>
        <h1 className="text-2xl font-bold text-gray-900">Deviations</h1>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl p-4 md:p-5">
        <div className="flex items-baseline justify-between gap-3 flex-wrap">
          <div>
            {profileHref ? (
              <Link
                href={profileHref}
                className="text-base font-semibold text-gray-900 hover:underline"
              >
                {employee.full_name ?? '(unnamed employee)'}
              </Link>
            ) : (
              <div className="text-base font-semibold text-gray-900">{employee.full_name ?? '(unnamed employee)'}</div>
            )}
            <div className="text-sm text-gray-500 mt-0.5">
              {employee.guard_code && <span>{employee.guard_code} · </span>}
              {detachmentName && <span>{detachmentName}</span>}
              {clientName && <span> · {clientName}</span>}
              {employee.status && (
                <span className="ml-2 inline-block text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-700 border border-gray-300">
                  {String(employee.status).replaceAll('_', ' ')}
                </span>
              )}
            </div>
            <div className="mt-1">
              {/* tap-ok: inline data link under the guard line in a header card — growing it breaks the card's line box */}
              <Link href={`/dashboard/employees/${id}/site-history`} className="text-sm text-blue-600 hover:underline">
                Site history
              </Link>
            </div>
          </div>
          <div className="text-xs text-gray-500">
            {periodStart} → {periodEnd}
          </div>
        </div>
      </div>

      <DeviationsPanel guardId={id} periodStart={periodStart} periodEnd={periodEnd} />

      <SevenDayHistory guardId={id} />
    </div>
  )
}
