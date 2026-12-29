// components/sa-home/SaHomeView.tsx
import { Suspense } from 'react'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { findEmployeeIdForUser, getAuthUser } from '@/lib/auth'
import { hasRole, isAdminRole, activeRolesOf } from '@/lib/roles'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canShowGuideLink } from '@/lib/guard-guide/link-visibility'
import { RoleHomeHeader } from '@/components/dashboard/role-home/RoleHomeHeader'
import { RoleHomeGrid } from '@/components/dashboard/role-home/RoleHomeGrid'
import SaClientTiles from '@/components/sa-home/SaClientTiles'
import SAHomeBottomBar from '@/components/sa-home/SAHomeBottomBar'
import SaTerritoriesLink from '@/components/sa-home/SaTerritoriesLink'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { SubjectHomePicker } from '@/components/dashboard/role-home/SubjectHomePicker'
import { getSaScopeForEmployee, isOperationalDetachmentStatus, loadDetachmentStatuses } from '@/lib/dashboard/role-home/fetchers/sa/scope'
import { getHeadClientIds, loadHeadDetachmentIds, loadHeadStores } from '@/lib/sa-scope/head'
import { excludeTerminated, headBoardDetachmentIds, headDetachmentClients, withHeadScope } from '@/lib/sa-scope/home'
import { HeadSaChip } from '@/components/sa-home/HeadSaChip'
import { ReasonsToFile } from '@/components/seven-day/ReasonsToFile'
import { getSaTodaySoundoffState, saDutyPill } from '@/lib/dashboard/role-home/fetchers/sa/soundoff-state'
import type { RoleHomeContext, SaClientFilter } from '@/lib/dashboard/role-home/types'
import type { UserRole } from '@/types/auth'

function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center">
      <p className="text-sm font-medium text-gray-700">{title}</p>
      <p className="mt-1 text-sm text-gray-400">{body}</p>
    </div>
  )
}

/**
 * The Security Assistant dashboard, shared by the standalone SA home
 * (`/dashboard/reports/securityassistant`) and the per-client Dashboard tabs
 * (`…/mcdonalds/dashboard`, `…/planet-sports/dashboard`).
 *
 * - `forcedClient` pins the client filter (McDonald's / Planet Sports) and hides
 *   the All/McDo/PS/Other tiles — the per-client tabs are already client-scoped.
 *   When omitted, the standalone home reads `?client=` and shows the tiles.
 * - Gate: real SAs see their own home; admin viewers (admin / department_manager
 *   / super_admin) pick a subject via `?as=<employeeId>` and otherwise get a
 *   subject picker + prompt.
 * - `variant`: 'standalone' (default) is the full-page SA home; 'dashboard' is the
 *   full-width "My day" section inside a client Dashboard — the page wrapper owns
 *   the phone bottom-bar clearance.
 */
export async function SaHomeView({
  searchParams,
  forcedClient,
  variant = 'standalone',
}: {
  searchParams: Promise<{ preview?: string; as?: string; client?: string }>
  forcedClient?: 'McDonalds' | 'Planet Sports'
  variant?: 'standalone' | 'dashboard'
}) {
  const dash = variant === 'dashboard'
  // Standalone keeps its plain <div>; the embedded section is a labelled landmark.
  const Shell = dash ? 'section' : 'div'
  const shell = dash ? 'w-full space-y-4' : 'mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4'
  const { preview, as, client } = await searchParams
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const supabase = await createClient()

  const { data: profile } = await supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: UserRole[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isSa = hasRole(roles, 'sa')
  // Same notion of admin as requireSaOrAdmin / requireSaOrAdminPage: admin, super_admin or
  // department_manager — a profile carrying only super_admin must not bounce (invariant #18).
  const isAdminViewer = isAdminRole(roles)

  if (!isSa && !isAdminViewer) redirect('/dashboard')

  // Admin viewers pick a subject via ?as=<employeeId>; real SAs always see their
  // own home (the `as` param is honoured for admin viewers only). `preview` is
  // accepted for backward-compat with old preview URLs but no longer required.
  void preview
  const viewingAsSubject = isAdminViewer && !!as
  const subjectEmployeeId = viewingAsSubject
    ? (as as string)
    : isSa
      ? await findEmployeeIdForUser(supabase, user.id)
      : null

  // Admin viewer hasn't picked an SA yet → show the picker + prompt (no fetches).
  if (!subjectEmployeeId && isAdminViewer) {
    if (dash) return <SubjectHomePicker role="sa" currentAsId="" />
    return (
      <div className="mx-auto w-full max-w-2xl p-4 sm:p-6 space-y-4">
        <h1 className="text-lg font-bold text-gray-900">Security Assistant — Dashboard</h1>
        <SubjectHomePicker role="sa" currentAsId="" />
        <EmptyState title="Select a Security Assistant" body="Choose a Security Assistant above to view their dashboard." />
      </div>
    )
  }
  if (!subjectEmployeeId) {
    return (
      <div className={shell}>
        {/* The Dashboard page already owns the <h1>; only the standalone SA home needs one. */}
        {dash
          ? <h2 className="text-lg font-bold text-gray-900">My day</h2>
          : <h1 className="text-lg font-bold text-gray-900">Dashboard</h1>}
        <EmptyState title="No SA profile found" body="We couldn't match your account to a Security Assistant record. Contact your administrator." />
      </div>
    )
  }

  // Head scope applies only to the viewer's OWN home: sa_head_client_ids() answers for the VIEWER, so an
  // admin previewing a subject (?as=) keeps the subject's own scope.
  const [{ data: emp }, ownScope, todayState, headClientIds, viewerAdminAccess] = await Promise.all([
    supabase.from('employees').select('full_name').eq('id', subjectEmployeeId).maybeSingle<{ full_name: string }>(),
    getSaScopeForEmployee(supabase, subjectEmployeeId),
    getSaTodaySoundoffState(supabase, subjectEmployeeId),
    !viewingAsSubject && isSa ? getHeadClientIds() : Promise.resolve<string[]>([]),
    getAdminAccess(),
  ])
  let scope = ownScope
  let headClientNames: string[] = []
  let headBoardDetIds: string[] = []
  if (headClientIds.length) {
    const [headStores, headDetachmentIds, headClientRes, headDetRes] = await Promise.all([
      loadHeadStores(supabase, headClientIds),
      loadHeadDetachmentIds(supabase, headClientIds),
      supabase.from('clients').select('id, name')
        // wide-scope-ok: head clients (1-2 ids)
        .in('id', headClientIds),
      supabase.from('detachments').select('id, clients(name)')
        // wide-scope-ok: head clients (1-2 ids)
        .in('client_id', headClientIds),
    ])
    // A failed read degrades to "no head detail" (a warn, not a crash) — same as loadHeadStores /
    // loadHeadDetachmentIds above; the head's stores then show under "Other" for this render.
    if (headClientRes.error) console.warn('[head-sa] head client names read failed', { error: headClientRes.error })
    if (headDetRes.error) console.warn('[head-sa] head detachments read failed', { error: headDetRes.error })
    headBoardDetIds = headBoardDetachmentIds((headDetRes.data ?? []) as unknown as Array<{ id: string; clients: { name: string | null } | null }>)
    headClientNames = [...new Set(((headClientRes.data ?? []) as Array<{ name: string | null }>).map((c) => c.name).filter((n): n is string => !!n))]
    scope = withHeadScope(ownScope, {
      headStores, headDetachmentIds, headClientNames,
      headDetachmentClients: headDetachmentClients((headDetRes.data ?? []) as unknown as Array<{ id: string; clients: { name: string | null } | null }>),
    })
    // The head scope is client-wide with no status filter (it also backs history access, so it stays that
    // way). Hide closed stores from the operational home AFTER the merge; ownScope was already filtered.
    const statusById = await loadDetachmentStatuses(supabase, [
      ...scope.detachmentIds,
      ...scope.stores.map((s) => s.detachmentId).filter((id): id is string => !!id),
      ...headBoardDetIds,
    ])
    scope = excludeTerminated(scope, statusById)
    headBoardDetIds = headBoardDetIds.filter((id) => isOperationalDetachmentStatus(statusById[id]))
  }

  // forcedClient pins the filter for the per-client Dashboard tabs; otherwise
  // honour ?client= when the subject actually has that client.
  const requested = client as SaClientFilter | undefined
  const clientFilter: SaClientFilter = forcedClient
    ? forcedClient
    : requested && requested !== 'all' && scope.clients.includes(requested)
      ? requested
      : 'all'

  const pill = saDutyPill(todayState)

  const ctx: RoleHomeContext = {
    role: 'sa',
    viewerUserId: user.id,
    detachmentIds: scope.detachmentIds,
    employeeId: subjectEmployeeId,
    previewEmployeeId: viewingAsSubject ? subjectEmployeeId : null,
    sa: {
      viewerIsAdmin: isAdminViewer,
      viewerIsSa: isSa,
      headClientIds,
      headBoardDetachmentIds: headBoardDetIds,
      storeIds: scope.storeIds,
      stores: scope.stores,
      detachmentClients: scope.detachmentClients,
      clients: scope.clients,
      clientFilter,
      todayState,
    },
  }

  // The VIEWER's visibility, never the subject's: an admin previewing an SA via ?as= gets the slot only
  // if the admin could open the guide. Server-computed so the client bar never sees the switch.
  const showGuide = canShowGuideLink(roles, viewerAdminAccess)
  // The map page's own gate (section view; every SA passes, a restricted admin does not). The per-client Dashboard tabs
  // already carry a Territories tab, so only the standalone home needs the link. Fail closed with no access.
  const showTerritories = !forcedClient && !!viewerAdminAccess && passesSectionView(viewerAdminAccess, 'reports-sa')

  const inspectionHref =
    clientFilter === 'McDonalds' ? '/dashboard/reports/securityassistant/mcdonalds/inspection/new'
    : clientFilter === 'Planet Sports' ? '/dashboard/reports/securityassistant/planet-sports/inspection/new'
    : '/dashboard/reports/securityassistant/inspection/other/new'

  return (
    <Shell {...(dash ? { 'aria-label': 'My day' } : {})} className={dash ? shell : `${shell} pb-24 md:pb-6`}>
      {/* A visual label, not a heading: the section landmark is already named "My day" and the
          greeting below is the section's h2 (the analytics title further down is the page h1). */}
      {dash && <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">My day</p>}
      {isAdminViewer && (
        <SubjectHomePicker role="sa" currentAsId={subjectEmployeeId} currentLabel={emp?.full_name ?? ''} />
      )}
      <RoleHomeHeader name={emp?.full_name ?? 'there'} roleLabel="Security Assistant" statusPill={pill} extraPills={<HeadSaChip clientNames={headClientNames} />} headingLevel={dash ? 2 : 1} />
      {!forcedClient && scope.clients.length > 1 && <SaClientTiles clients={scope.clients} selected={clientFilter} />}
      {showTerritories && <SaTerritoriesLink />}
      {clientFilter !== 'Other' && (
        <Suspense fallback={null}>
          <ReasonsToFile roles={roles} saId={isAdminViewer ? subjectEmployeeId : null}
            client={clientFilter === 'McDonalds' ? 'mcdonalds' : clientFilter === 'Planet Sports' ? 'planet-sports' : null} />
        </Suspense>
      )}
      <RoleHomeGrid ctx={ctx} />
      <SAHomeBottomBar inspectionHref={inspectionHref} showGuide={showGuide} />
    </Shell>
  )
}
