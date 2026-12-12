import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import type { SaInspectionDet } from '@/types/reports'
import InspectionDetDetail from './InspectionDetDetail'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { detEditBlock } from '@/lib/sa-inspections/det-edit-block'
import { canViewSaInspection } from '@/app/dashboard/reports/securityassistant/_shared/inspection-view-access'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

export const metadata = { title: 'Detachment Inspection' }


export default async function SAInspectionDetDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const access = await requireSectionViewPage('reports-sa')
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const admin = createAdminClient()
  const nowIso = new Date(getRequestNow()).toISOString()

  const [{ data }, { data: profile }] = await Promise.all([
    supabase
      .from('sa_inspections_det')
      .select('*, detachments(name), security_assistants:employees(full_name)')
      .eq('id', id)
      .is('deleted_at', null)
      .single(),
    supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>(),
  ])

  if (!data) notFound()
  // Owner decision 2026-10-06: a supervisor who is not also an SA no longer
  // opens this page (every real SA carries `supervisor`, so SAs are unaffected).
  // Gated here, not inside canViewSaInspection, which all four detail pages share.
  if (!canOpenSoundoffInspection(activeRolesOf(profile))) notFound()
  // Submitter, the SA it is filed under (primary or linked login), or admin /
  // supervisor — the table's SELECT policy, checked here too. The gate above
  // has already turned away supervisors who are not SAs or admins.
  if (!(await canViewSaInspection(supabase, user.id, activeRolesOf(profile), data as { submitted_by?: string | null; sa_id?: string | null }))) notFound()

  const report = data as unknown as SaInspectionDet & {
    detachments: { name: string } | null
    security_assistants: { full_name: string } | null
  }

  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(activeRolesOf(profile))
  // Review form = admin tier AND write access to the section — the same gate the review action enforces, so the UI never offers what the server refuses.
  const canReview = isAdmin && canEditSection(access, 'reports-sa')

  // Edit + delete are gated to admin OR the original submitter (mirrors SP).
  const canEdit = isAdmin || report.submitted_by === user.id

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: liveTok } = await (admin as any)
    .from('inspection_share_tokens')
    .select('token')
    .eq('resource_kind', 'det')
    .eq('resource_id', id)
    .is('revoked_at', null)
    .gt('expires_at', nowIso)
    .limit(1)
    .maybeSingle()
  const shareLinkLive = !!liveTok

  // Detachments for the edit form's picker — exclude Planet Sports (they have
  // their own form) so this list stays scoped to the same pool the create
  // form uses.
  const { data: psClient } = await supabase
    .from('clients').select('id').eq('name', 'Planet Sports').single()
  const psId = (psClient as { id: string } | null)?.id
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let detQuery = (supabase as any)
    .from('detachments')
    .select('id, name, client_id')
    .eq('status', 'operational')
    .order('name')
  if (psId) detQuery = detQuery.neq('client_id', psId)
  const { data: detachments } = await detQuery

  // Advance notice for the edit button (older than 7 days / period submitted or approved); updateSAInspectionDet and the DB guard stay the authority.
  // Only the owner's own edit is judged (the admin tier is exempt), so a viewer who cannot edit at all costs no read.
  const todayPht = getRequestTodayPHT()
  const editBlock = canEdit ? await detEditBlock(supabase, report, { isAdmin, today: todayPht }) : null

  const breadcrumbLabel = report.detachments?.name
    ? `${report.detachments.name} · ${new Date(report.submitted_at).toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })}`
    : null

  return (
    <>
      <BreadcrumbName value={id} label={breadcrumbLabel} />
      <InspectionDetDetail
        record={report}
        canReview={canReview}
        canEdit={canEdit}
        detachments={(detachments ?? []) as { id: string; name: string }[]}
        kind="det"
        shareLinkLive={shareLinkLive}
        todayPht={todayPht}
        isAdmin={isAdmin}
        editBlock={editBlock}
      />
    </>
  )
}
