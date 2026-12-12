import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { loadReconcileData } from '@/lib/mcdo-stores/reconcile-data'
import ReconcileClient from './ReconcileClient'
import { compareReconRows } from './types'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadHeldCountsByDetachment, loadRovingPickCounts } from '@/lib/mcdo-stores/mcdo-sends'
import { loadUnsentIncidentDaysByDetachment } from '@/lib/mcdo-stores/closed-store-link'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { isActionRender } from '@/lib/next/is-action-render'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: "McDonald's Store Reconcile" }


export const revalidate = 0

export default async function ReconcilePage() {
  await requireSectionViewPage('reports-sa')

  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isAdmin = isAdminRole(roles)
  const isSupervisor = roles.includes('supervisor')
  const isSa = roles.includes('sa')
  if (!isAdmin && !isSupervisor && !isSa) redirect('/dashboard')
  const canEdit = isAdmin || isSupervisor

  const today = getRequestTodayPHT()
  const nowIso = new Date(getRequestNow()).toISOString()
  // A confirm / classify / unlink response re-renders this page behind revalidatePath (hard rule h21) but the client
  // keeps its own lists and guard snapshot, so the guard reads are skipped there; a load or router.refresh() reads them.
  const data = await loadReconcileData(supabase, { today, nowIso, coverage: !(await isActionRender()) })

  // Held-UIR counts (service role: uir_mcdo_sends is not readable by SAs). Runs after the access checks above.
  // A failed read keeps the screen and linking working; the client shows a retry line instead of counts.
  const held = await (async () => {
    try { return await loadHeldCountsByDetachment(createAdminClient()) } catch (error) {
      console.error('[mcdo-reconcile] held count setup failed', { error })
      return { error: true as const }
    }
  })()
  const heldFailed = 'error' in held
  const counted = heldFailed
    ? data.rows
    : data.rows.map((r) => ({ ...r, heldCount: held.counts[r.detachment.id] ?? 0 })).sort(compareReconRows)
  // Roving posts' "store not picked" counts, same service-role read and failure handling: a failed read hides the counts (no number is better than a wrong 0).
  // Only for viewers who may read every send row (admin tier, supervisor: the uir_mcdo_sends read policy). An SA is scoped to their assigned stores, and this count
  // is a service-role total of the whole post, so it is not computed for them (the Held page shows an SA their own scoped reports).
  const seesAllSends = isAdmin || isSupervisor
  const rovingHeld = await (async () => {
    if (!seesAllSends) return { error: true as const }
    try { return await loadRovingPickCounts(createAdminClient()) } catch (error) {
      console.error('[mcdo-reconcile] roving count setup failed', { error })
      return { error: true as const }
    }
  })()
  const report = 'error' in rovingHeld
    ? data.report
    : { ...data.report, classified: data.report.classified.map((r) => (r.classification === 'roving' ? { ...r, rovingPickHeld: rovingHeld.counts[r.detachment.id] ?? 0 } : r)) }
  // A closed store is offered in the manual picker of a post whose held / approved-unsent UIRs ALL happened on or before the store's
  // closure day (they send normally once linked). The closed stores ship ONCE (closedStores); each held post carries only the day of its
  // latest waiting UIR and the client filters. The days of ALL held posts come from ONE grouped read (a constant number of set-based
  // requests, however many posts are held), on every render: an action render too, because the client re-syncs from those props. A failed
  // read offers nothing for any post: the open-store picker is unaffected.
  const rows = [...counted]
  if (data.closedUnlinkedStores.length > 0) {
    const held = rows.map((r, i) => ({ r, i })).filter(({ r }) => (r.heldCount ?? 0) > 0)
    if (held.length > 0) {
      try {
        const daysBy = await loadUnsentIncidentDaysByDetachment(createAdminClient(), held.map(({ r }) => r.detachment.id))
        for (const { r, i } of held) {
          const days = daysBy.get(r.detachment.id.toLowerCase()) ?? []
          // One unreadable day offers nothing (closedStoreLinkable fails closed on it the same way).
          if (days.length > 0 && days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) rows[i] = { ...r, latestUnsentDay: [...days].sort()[days.length - 1] }
        }
      } catch (error) {
        console.error('[mcdo-reconcile] closed-store offer check failed', { error })
      }
    }
  }
  // Only the stores some post can actually take travel to the client.
  const closedStores = rows.some((r) => r.latestUnsentDay) ? data.closedUnlinkedStores : []

  return (
    <div>
      <McDonaldsTabBar />
      <div className="flex items-center justify-between border-b border-gray-200 bg-white px-4 md:px-6 py-3">
        <div>
          <div className="flex items-center gap-2 text-sm text-gray-500">
            <Link href="/dashboard/reports/securityassistant/mcdonalds/stores" className="hover:underline">Stores</Link>
            <span aria-hidden>›</span><span className="text-gray-700">Reconcile</span>
          </div>
          <h1 className="text-lg font-semibold text-gray-900">Reconcile detachments ↔ stores</h1>
          <p className="text-sm text-gray-500">Link each McDonald&apos;s detachment to its store; mark roving / non-store sites.</p>
        </div>
      </div>
      <ReconcileClient
        initialRows={rows}
        heldFailed={heldFailed}
        linkedRows={data.linkedRows}
        unlinkedStores={data.unlinkedStores}
        closedStores={closedStores}
        report={report}
        openStores={data.openStores}
        counts={data.counts}
        coverageLoaded={data.coverageLoaded}
        canEdit={canEdit}
        today={today}
        asOf={nowIso}
        canOpenAdmin={isAdmin}
        canOpenHeld={isAdmin || isSa}
      />
    </div>
  )
}
