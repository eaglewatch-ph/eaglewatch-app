import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { loadTrainingDashboard } from '@/lib/training/dashboard-loader'
import TrainingDashboardClient from '@/app/dashboard/admin/training/dashboard/TrainingDashboardClient'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'Training' }


export const dynamic = 'force-dynamic'

// Only `det` is read server-side: search / module / track / sort are applied
// CLIENT-side over the scoped row set (see TrainingDashboardClient) — a module
// id belongs to a curriculum, not a detachment, so client filtering can only
// ever NARROW rows the scope already admitted.
export default async function SupervisorTrainingPage({
  searchParams,
}: { searchParams: Promise<{ det?: string }> }) {
  // The gate redirects on denial, so no local catch is needed. The previous
  // `.catch(() => null)` also swallowed the NEXT_REDIRECT thrown by the
  // signed-out redirect('/login') — see CLAUDE.md #7.
  const access = await requireSupervisorOrAdminPage()
  const sp = await searchParams
  const detFilter = sp.det ?? null
  const scope = access.isAdmin ? null : access.detachmentIds
  // Defence-in-depth: a supervisor cannot filter to a detachment they don't own.
  const detachmentId = detFilter && (access.isAdmin || access.detachmentIds.includes(detFilter)) ? detFilter : null
  // One `now` for the loader AND the client's metric recomputation, so the
  // server-derived row states and the client-derived KPI cards can't disagree.
  const now = new Date(getRequestNow())
  const { rows, noRequiredCurriculum, modules } =
    await loadTrainingDashboard({ scopeDetachmentIds: scope, detachmentId, now })
  return (
    <div className="p-4 md:p-6">
      {/* Title + "Your guards" subtitle are rendered by the shell (config.title /
          subtitle) — no duplicate <h1> here. */}
      <TrainingDashboardClient
        rows={rows}
        nowIso={now.toISOString()}
        noRequiredCurriculum={noRequiredCurriculum}
        modules={modules}
        initialDetachment={detachmentId}
        isAdminSurface={false}
        // An admin browsing the portal can still open admin pages → keep the
        // card links live for them; real supervisors get plain text.
        canLinkAdmin={access.isAdmin}
        exportParams={{ scope, detachmentId }}
      />
    </div>
  )
}
