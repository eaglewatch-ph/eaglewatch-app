import Link from 'next/link'
import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import type { Crumb } from '@/lib/nav/breadcrumbs/build-trail'
import DutyPatternPanel, { defaultDutyPatternFocusDate } from './DutyPatternPanel'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { isAdminRole } from '@/lib/roles'
import { canViewDutyPattern } from '@/lib/dtr/duty-pattern-access'

export const metadata = { title: 'Consecutive Duty' }


export const revalidate = 30

export default async function ConsecutiveDutyPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ around?: string }>
}) {
  const { id } = await params
  const sp = await searchParams
  const supabase = await createClient()

  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  // 'supervisor' is NOT admin: sound-offs / DTR are row-scoped by RLS, so a supervisor or SA gets only what
  // canViewDutyPattern admits below.
  const isAdmin = isAdminRole(roles)
  if (!isAdmin && !roles.includes('sa') && !roles.includes('supervisor')) redirect('/dashboard')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supa = supabase as any

  const { data: employee } = await supa
    .from('employees')
    .select('id, full_name, guard_code, employee_type, status, detachment_id, detachments!detachment_id(name, clients(name))')
    .eq('id', id)
    .single()
  if (!employee) notFound()

  // The guard is theirs (home detachment in scope, alias-aware, head scope) or they can already see a row of the
  // guard's under RLS (a borrowed guard). Out of scope -> the existing not-allowed redirect.
  const allowed = await canViewDutyPattern(supabase, {
    userId: user.id, roles, guardId: id, guardDetachmentId: employee.detachment_id ?? null,
  })
  if (!allowed) redirect('/dashboard')

  const focusDate = defaultDutyPatternFocusDate(sp.around)

  const detachmentName: string = employee.detachments?.name ?? ''
  const clientName: string = employee.detachments?.clients?.name ?? ''
  // Guard name links to the guard's full profile. Admin only — SAs can't open
  // the admin profile route, so for them the name stays plain text.
  const profileHref = isAdmin
    ? `/dashboard/admin/human-resources/employees/${id}`
    : null

  // Same breadcrumb logic as the Deviations page — link back to the right
  // client's noncompliance dashboard when there is one.
  const clientKey = clientName.toLowerCase()
  const nonComplianceHref =
      clientKey === 'mcdonalds'     ? '/dashboard/reports/securityassistant/mcdonalds/noncompliance'
    : clientKey === 'planet sports' ? '/dashboard/reports/securityassistant/planet-sports/noncompliance'
    : null

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-3 sm:py-4 md:py-6 pb-24 sm:pb-6 space-y-4 md:space-y-6')}>
      <SetBreadcrumbs items={(() => {
        const items: Crumb[] = []
        if (nonComplianceHref) items.push({ label: 'Non-Compliance', href: nonComplianceHref })
        items.push({ label: 'Deviations', href: `/dashboard/employees/${id}/deviations` })
        items.push({ label: 'Duty Pattern' })
        return items
      })()} />

      <div>
        <h1 className="text-2xl font-bold text-gray-900">Duty Pattern</h1>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl p-4 md:p-5">
        <div className="flex items-baseline justify-between gap-3 flex-wrap">
          <div>
            {profileHref ? (
              <Link
                href={profileHref}
                className="text-base font-semibold text-blue-600 hover:underline"
              >
                {employee.full_name ?? '(unnamed employee)'}
              </Link>
            ) : (
              <div className="text-base font-semibold text-gray-900">{employee.full_name ?? '(unnamed employee)'}</div>
            )}
            <div className="text-sm text-gray-500 mt-0.5">
              {employee.guard_code && <span>{employee.guard_code} · </span>}
              {detachmentName && (
                isAdmin && employee.detachment_id ? (
                  <Link
                    href={`/dashboard/admin/clients/detachments/${employee.detachment_id}`}
                    className="text-blue-600 hover:underline"
                  >
                    {detachmentName}
                  </Link>
                ) : (
                  <span>{detachmentName}</span>
                )
              )}
              {clientName && <span> · {clientName}</span>}
            </div>
            <div className="mt-1">
              {/* tap-ok: inline data link under the guard line in a header card — growing it breaks the card's line box */}
              <Link href={`/dashboard/employees/${id}/site-history`} className="text-sm text-blue-600 hover:underline">
                Site history
              </Link>
            </div>
          </div>
        </div>
      </div>

      <DutyPatternPanel guardId={id} focusDate={focusDate} isAdmin={isAdmin} />
    </div>
  )
}
