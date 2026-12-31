import { createClient } from '@/lib/supabase/server'
import { getAuthUser, getMyActiveRoles } from '@/lib/auth'
import { redirect } from 'next/navigation'
import SoundoffBoard from '../../_shared/board/SoundoffBoard'
import { loadBoardExtras } from '../../_shared/soundoff-board-extras'
import { getRequestLayout } from '@/lib/ui/request-layout'
import { getManpowerEditableDetachmentIds } from '@/lib/dtr-scope'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { buildSoundoffPageData } from '../../_shared/soundoff-page-data'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import { viewerOwnEmployeeIds } from '@/lib/dtr/own-record'
import { resolveSoundoffHeadView } from '../../_shared/soundoff-head-view'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { resolveCanEditGroups } from '@/lib/store-groups/server'
import { GroupsUnavailableNotice } from '@/components/store-groups/GroupsStrip'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isAdminRole } from '@/lib/roles'

export const metadata = { title: "McDonald's Sound-offs" }


export const revalidate = 30

export default async function GuardDutyMonitorPage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string; mine?: string }>
}) {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const params = await searchParams
  const dateStr = params.date || getRequestTodayPHT()

  // Active roles only: a deactivated / pending account keeps its stored roles but acts on none (lib/auth activeRoles).
  const roles = await getMyActiveRoles()
  const isAdminTier = isAdminRole(roles)
  const isAdmin = isAdminTier || roles.includes('supervisor')
  const isSA    = roles.includes('sa')
  // Role gate (was missing — any signed-in account, including a plain guard,
  // could open this page). Mirrors the admin twin
  // /admin/manhour/manpower-deviation: isAdmin above already includes
  // supervisors, so the admitted set is supervisor + admin tier + SA. Deliberately
  // NOT requireSaOrAdmin() — that helper does not admit supervisors.
  if (!isAdmin && !isSA) redirect('/dashboard')

  // Compute SA scope for anyone who isn't in the admin tier — including
  // supervisors. Supervisors can still see the page with admin-level
  // visibility, but for shift-time edits they go through the approval
  // queue just like SAs (only the admin tier bypasses approval).
  // Head SA of this client: sees the "My stores / All" switch (server-read ?mine=1, default All). The
  // switch narrows the LIST only; cell-action permission stays on saScopeIds below. Resolve the client id
  // here only for a viewer who heads some client (everyone else skips the extra read).
  const { headClients, isHead, mine, ownDetachmentIds } = await resolveSoundoffHeadView(supabase, {
    userId: user.id, clientName: 'McDonalds', isSA, isAdminTier, mineParam: params.mine,
  })

  const [data, saScopeIds, adminAccess, ownEmployeeIds] = await Promise.all([
    buildSoundoffPageData({
      supabase, clientName: 'McDonalds', userId: user.id, isAdmin: isAdminTier, isSA, dateStr,
      headClientIds: headClients, restrictToDetachmentIds: ownDetachmentIds,
    }),
    isAdminTier ? Promise.resolve<string[]>([]) : getSaActionableDetachmentIds(supabase, user.id, false).then((r) => r ?? []),
    isAdminTier ? getAdminAccess() : Promise.resolve(null),
    // Their own employee ids: the card hides Create Start / End of Duty on their own row (the server refuses it).
    viewerOwnEmployeeIds(user.id, isAdminTier),
  ])
  // Scope (admin tier || SA assignment) and classification are different
  // axes — mixed form since this page also admits SAs/supervisors, who hold
  // no classifications and must be unaffected.
  const canEditMasterLists = !isAdminTier || canEditSection(adminAccess, 'master-lists')
  // Group edit controls: admin tier with master-lists edit, or an SA supervising this client
  // (a supervisor is neither, so false). A snapshot load failure forces read-only.
  const canEditGroups = !data.groupsUnavailable && await resolveCanEditGroups(supabase, {
    isAdmin: isAdminTier, isSa: isSA, adminAccess, clientId: data.clientId,
  })

  // Read after the page data: the reports, streaks and numbers are keyed on the duties it lists.
  const [extras, initialLayout, hoursEditableIds] = await Promise.all([
    loadBoardExtras({ supabase, data, ownSiteIds: saScopeIds }),
    getRequestLayout(),
    // The save action's own rule: the admin tier everywhere, an SA at their client's sites, nobody else.
    isAdminTier ? Promise.resolve(null)
      : isSA ? getManpowerEditableDetachmentIds(supabase, user.id, false).then((r) => r ?? [])
        : Promise.resolve<string[]>([]),
  ])

  return (
    <div>
      <McDonaldsTabBar />
      {data.groupsUnavailable && <div className="px-4 pt-4"><GroupsUnavailableNotice /></div>}
      <SoundoffBoard
        client="mcdonalds"
        extras={extras}
        initialLayout={initialLayout}
        isSA={isSA}
        hoursEditableIds={hoursEditableIds}
        saSections={data.saSections}
        saGroups={data.saGroups}
        dayOffTotal={data.dayOffTotal}
        today={data.today}
        dateValue={data.dateValue}
        viewing={data.viewing}
        nowMs={data.nowMs}
        nextChangeAt={data.nextChangeAt}
        isAdmin={isAdmin}
        userIsAdminTier={isAdminTier}
        canEditMasterLists={canEditMasterLists}
        canEditGuardReports={!isAdminTier || canEditSection(adminAccess, 'reports-guard')}
        userId={user.id}
        saDetachmentIds={saScopeIds}
        ownEmployeeIds={ownEmployeeIds}
        unmatchedSoundoffs={data.unmatchedSoundoffs}
        hiddenActiveNoIdof={data.hiddenActiveNoIdof}
        canEditGroups={canEditGroups}
        scopeToggle={{ isHead, mine }}
        reusedPhotoIds={data.reusedPhotoIds}
      />
    </div>
  )
}
