import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { loadTrainingDashboard } from '@/lib/training/dashboard-loader'
import TrainingDashboardClient from '@/app/dashboard/admin/training/dashboard/TrainingDashboardClient'
import { getRequestNow } from '@/lib/datetime/request-now'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { PORTAL_SCOPE_KEYS } from '@/components/nav/portal-nav-config'
import { resolveRosterScope, type RosterScopeParams } from '@/lib/supervisors-portal/scope'

export const metadata = { title: 'Training' }


export const dynamic = 'force-dynamic'

// The portal scope keys are read server-side; search / module / track / sort are applied
// CLIENT-side over the scoped row set (see TrainingDashboardClient) — a module
// id belongs to a curriculum, not a detachment, so client filtering can only
// ever NARROW rows the scope already admitted.
export default async function SupervisorTrainingPage({
  searchParams,
}: { searchParams: Promise<RosterScopeParams> }) {
  // The gate redirects on denial, so no local catch is needed. The previous
  // `.catch(() => null)` also swallowed the NEXT_REDIRECT thrown by the
  // signed-out redirect('/login') — see CLAUDE.md #7.
  const access = await requireSupervisorOrAdminPage()
  const sp = await searchParams
  let scope: string[] | null = access.isAdmin ? null : access.detachmentIds
  // An admin with nothing picked sees the whole company; a supervisor with no site keeps the empty list.
  if (access.isAdmin ? PORTAL_SCOPE_KEYS.some((k) => sp[k]) : access.detachmentIds.length > 0) {
    const picked = resolveRosterScope(sp, access)
    if (!picked.ok) return <EmptyState title={picked.title} body={picked.body} />
    scope = picked.scopeIds
  }
  const detachmentId = sp.det && scope?.includes(sp.det) ? sp.det : null
  // One `now` for the loader AND the client's metric recomputation, so the
  // server-derived row states and the client-derived KPI cards can't disagree.
  const now = new Date(getRequestNow())
  // A site lookup that did not load is not "no sites": say so, never show an empty roster.
  const list = !access.isAdmin && access.readFailed
    ? null
    : await loadTrainingDashboard({ scopeDetachmentIds: scope, detachmentId, now }).catch((error: unknown) => {
        if (isNextRedirect(error)) throw error
        console.error('[supervisor-training] the training list did not load', { error })
        return null
      })
  // An admin browsing the portal can open the records behind the names; real supervisors get plain text.
  const adminAccess = access.isAdmin ? await getAdminAccess() : null
  return (
    <div className="p-4 md:p-6">
      <TrainingDashboardClient
        rows={list?.rows ?? []}
        loadFailed={!list}
        nowIso={now.toISOString()}
        noRequiredCurriculum={list?.noRequiredCurriculum}
        modules={list?.modules ?? []}
        initialDetachment={detachmentId}
        isAdminSurface={false}
        links={{ employees: canViewSection(adminAccess, 'human-resources'), detachments: canViewSection(adminAccess, 'clients') }}
        exportParams={{ scope, detachmentId }}
      />
    </div>
  )
}
