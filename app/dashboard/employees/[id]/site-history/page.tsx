import Link from 'next/link'
import { redirect, notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles, getMyEmployeeId } from '@/lib/auth'
import { SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import SiteHistoryTab from '@/app/dashboard/admin/human-resources/employees/[id]/site-history/SiteHistoryTab'
import { cn } from '@/lib/utils'
import { isUuid } from '@/lib/uuid'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { isAdminRole } from '@/lib/roles'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'

export const metadata = { title: 'Site History' }

export const revalidate = 30

// A guard's site history (#3061) for the readers employees_detachment_audit_read admits besides the admin-gated HR profile tab: a scoped
// supervisor / SA, or the guard themself. The page only decides who may ask; RLS on the audit table decides which rows come back (the cookie
// client is the only one used). The same rule also gates the page itself: site_history_header returns the guard's header only when the policy's
// predicate holds, in ONE statement (a transfer committed between a separate check and a separate header read could show the new site). A supervisor
// outside the guard's scope gets a 404 like the sibling pages, never the guard's header over a false "no changes recorded".
export default async function EmployeeSiteHistoryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  // A malformed id is a 404 before any RPC (a non-uuid argument would make the whole request error out).
  if (!isUuid(id)) notFound()
  const supabase = await createClient()

  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  const isAdmin = isAdminRole(roles)
  const isOwnRecord = !isAdmin && (await getMyEmployeeId()) === id
  if (!isAdmin && !isOwnRecord && !roles.includes('sa') && !roles.includes('supervisor')) notFound()

  // The guard's header, returned only when the read policy's own scope admits THIS guard (no row for an out-of-scope or unknown id), in one statement.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: headerRows, error: headerErr } = await (supabase as any).rpc('site_history_header', { p_employee_id: id })
  // A failed read is an error state (error boundary), not a 404; notFound is only for a successful read with no visible row.
  if (headerErr) throw new Error('site history header read failed')
  const header = Array.isArray(headerRows) ? headerRows[0] : headerRows
  if (!header) notFound()

  const detachmentName: string = header.detachment_name ?? ''
  const clientName: string = header.client_name ?? ''

  // The HR profile sits behind requireAdminSection('human-resources'): link to it (and to its Movement history tab) only for a viewer that section admits,
  // so nobody taps a link that just sends them away.
  const canOpenHrProfile = isAdmin && canViewSection(await getAdminAccess(), 'human-resources')
  const hrProfileBase = `/dashboard/admin/human-resources/employees/${id}`
  const profileHref = canOpenHrProfile ? `${hrProfileBase}?tab=site-history` : null

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-3 sm:py-4 md:py-6 pb-24 sm:pb-6 space-y-4 md:space-y-6')}>
      <SetBreadcrumbs items={[{ label: 'Site History' }]} />

      <div>
        <h1 className="text-2xl font-bold text-foreground">Site history</h1>
      </div>

      <div className="bg-card border rounded-xl p-4 md:p-5">
        {profileHref ? (
          <Link href={profileHref} className="text-base font-semibold text-foreground hover:underline">
            {header.full_name ?? '(unnamed employee)'}
          </Link>
        ) : (
          <div className="text-base font-semibold text-foreground">{header.full_name ?? '(unnamed employee)'}</div>
        )}
        <div className="text-sm text-muted-foreground mt-0.5">
          {header.guard_code && <span>{header.guard_code} · </span>}
          {detachmentName && <span>{detachmentName}</span>}
          {clientName && <span> · {clientName}</span>}
        </div>
      </div>

      <SiteHistoryTab guardId={id} showMovementLink={canOpenHrProfile} profileBase={hrProfileBase} />
    </div>
  )
}
