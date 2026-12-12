import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import InspectionDetail from './InspectionDetail'
import type { SaInspectionSP } from '@/types/reports'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { canViewSaInspection } from '@/app/dashboard/reports/securityassistant/_shared/inspection-view-access'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { spInspectionClient } from '@/lib/sa-inspections/visit-fields'

export const metadata = { title: 'Planet Sports Inspection' }


export default async function SAInspectionSPDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Filter detachments to the Planet Sports client.
  const { data: psClient, error: clientError } = await spInspectionClient(supabase, 'Planet Sports')
  // A failed read is not "no client row": throw to the route error boundary (constant text), never the not-set-up message.
  if (clientError) throw new Error('Could not load the inspection client.')
  const psId = (psClient as { id: string } | null)?.id
  // No client row: fail closed (the actions and the store trigger refuse every store), never the unfiltered store list.
  // The report still renders with an empty picker list (the picker is clientScoped); only the store choices depend on the client row.
  const detachmentsPromise = psId
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ? (supabase as any)
        .from('detachments')
        .select('id, name, area, client_id')
        .eq('status', 'single_post')
        .order('name')
        .eq('client_id', psId)
    : Promise.resolve({ data: [] })

  const admin = createAdminClient()
  const nowIso = new Date(getRequestNow()).toISOString()
  const [{ data }, { data: profileData }, { data: detachmentsData, error: detachmentsError }, { data: liveTok }] = await Promise.all([
    supabase
      .from('sa_inspections_planet_sports_sp')
      .select('*, detachments(name), security_assistants:employees!sa_id(full_name)')
      .eq('id', id)
      .is('deleted_at', null)
      .single(),
    supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>(),
    detachmentsPromise,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('inspection_share_tokens')
      .select('token')
      .eq('resource_kind', 'ps_sp')
      .eq('resource_id', id)
      .is('revoked_at', null)
      .gt('expires_at', nowIso)
      .limit(1)
      .maybeSingle(),
  ])
  const shareLinkLive = !!liveTok

  if (!data) notFound()
  // A failed store-list read is not an empty list (the picker would look like "no stores"): throw to the error boundary, after the not-found check.
  if (detachmentsError) throw new Error('Could not load the inspection stores.')
  // Owner decision 2026-10-06: a supervisor who is not also an SA no longer
  // opens this page (every real SA carries `supervisor`, so SAs are unaffected).
  // Gated here, not inside canViewSaInspection, which the generic
  // Other-Detachments detail page shares and which stays open to supervisors.
  if (!canOpenSoundoffInspection(activeRolesOf(profileData))) notFound()
  // Submitter, the SA it is filed under (primary or linked login), or admin /
  // supervisor — the table's SELECT policy, checked here too. The gate above
  // has already turned away supervisors who are not SAs or admins.
  if (!(await canViewSaInspection(supabase, user.id, activeRolesOf(profileData), data as { submitted_by?: string | null; sa_id?: string | null }))) notFound()

  const r = data as unknown as SaInspectionSP & {
    detachments: { name: string } | null
    security_assistants: { full_name: string } | null
  }

  // Tier, not the literal role: the backing RLS policy is still literal until the RLS admin-tier batch; profiles_elevated_implies_admin keeps them equal meanwhile.
  const isAdmin = isAdminRole(activeRolesOf(profileData))
  const canEdit = isAdmin || user.id === r.submitted_by

  // Resolve photo to signed URL (handle both full URLs and storage paths)
  let photoUrl: string | null = null
  if (r.photo_url) {
    if (r.photo_url.startsWith('http')) {
      photoUrl = r.photo_url
    } else {
      const { data: signed } = await supabase.storage
        .from('photos')
        .createSignedUrl(r.photo_url, 60 * 60 * 24 * 365)
      photoUrl = signed?.signedUrl ?? null
    }
  }

  // Active guards across all clients (form is multi-client today). Same status
  // exclusion list as the new-form page.
  const EXCLUDED_GUARD_STATUSES = ['dismissed', 'resigned', 'backout']
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: guardsData } = await (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status')
    .eq('employee_type', 'guard')
    .eq('is_placeholder', false)
    .not('status', 'in', `(${EXCLUDED_GUARD_STATUSES.join(',')})`)
    .order('full_name')
  type GuardRow = { id: string; full_name: string; guard_code: string | null }
  const initialGuards: GuardRow[] = ((guardsData ?? []) as GuardRow[]).map((g) => ({
    id: g.id, full_name: g.full_name, guard_code: g.guard_code,
  }))

  const breadcrumbLabel = r.detachments?.name
    ? `${r.detachments.name} · ${new Date(r.submitted_at).toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })}`
    : null

  return (
    <>
      <BreadcrumbName value={id} label={breadcrumbLabel} />
      <InspectionDetail
        record={r}
        photoUrl={photoUrl}
        canEdit={canEdit}
        canDelete={canEdit}
        inspectionRef={r.inspection_ref ?? undefined}
        detachments={(detachmentsData ?? []) as { id: string; name: string; area: string | null }[]}
        initialGuards={initialGuards}
        kind="ps_sp"
        shareLinkLive={shareLinkLive}
        isAdmin={isAdmin}
        todayPht={getRequestTodayPHT()}
      />
    </>
  )
}
