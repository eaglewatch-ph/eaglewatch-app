import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { loadClientExamSummary } from '@/lib/client-exams/loader'
import ExamSummaryClient from './ExamSummaryClient'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'

export const metadata = { title: "McDonald's GADC Exams" }

// Encoded live by SAs — never serve a cached grid.
export const dynamic = 'force-dynamic'

export default async function ExamSummaryPage({
  searchParams,
}: {
  searchParams: Promise<{ period?: string; sa?: string; filter?: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  const isAdmin = isAdminRole(roles) || roles.includes('supervisor')
  const isSA = roles.includes('sa')
  if (!isAdmin && !isSA) redirect('/dashboard')

  // Admins see every store; an SA sees the stores they supervise. Same route,
  // same component — the widening happens here, matching the sibling McDo tabs.
  // The ADMIN TIER only is unscoped: the client_exam_duty_* RPCs read dtr_entries as the viewer, and row-scoped RLS gives a
  // supervisor (or SA) just their own sites' rows, so a supervisor lists their own stores (a head SA: own + the client's).
  const accessibleDetachmentIds = await getSaActionableDetachmentIds(supabase, user.id, isAdminRole(roles))

  // Admins whose classification denies write on the SA reports section get the
  // read-only grid; SAs are authorised by role, not classification.
  // Classification half: requireSectionEdit / requireAdminSectionEdit narrow only when
  // access.isAdmin, which getAdminAccess() derives from the admin tier (isAdminRole). Super
  // admins and department managers bypass classification (canEditSection is always true
  // for them), so loading the access snapshot for the whole tier is the exact mirror.
  const access = isAdminRole(roles) ? await getAdminAccess() : null
  // Encoding is a write: the actions sit behind requireSAScope(), which admits sa / supervisor /
  // the admin tier (isAdminRole) — the same set read here.
  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const canWrite = isAdminRole(roles) || roles.some((r) => ['sa', 'supervisor'].includes(r))
  const canEdit = canWrite && (isAdminRole(roles) ? canEditSection(access, 'reports-sa') : true)

  const payload = await loadClientExamSummary({
    supabase,
    clientName: 'McDonalds',
    // Resolved inside the loader, against the quarters that are actually open.
    requestedPeriod: params.period,
    isAdmin: isAdminRole(roles),
    accessibleDetachmentIds,
    canEdit,
    // Opening a quarter is an admin act — `isAdmin` above is the wider
    // supervisor-or-admin scope flag, so re-check the tier here.
    canManagePeriods: isAdminRole(roles) && canEdit,
    saFilter: params.sa,
    // Both filters are URL-backed so "encoded 3/25" is a shareable link; the
    // loader validates them, the client just renders what comes back.
    rowFilter: params.filter,
  })

  return (
    <div>
      <McDonaldsTabBar />
      <ExamSummaryClient payload={payload} />
    </div>
  )
}
