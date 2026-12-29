import { loadTrainingDashboard } from '@/lib/training/dashboard-loader'
import { getBulkInviteCandidates } from '@/lib/training/bulk-invite-candidates'
import { loadTrainingCoverage } from '@/lib/training/coverage-queries'
import TrainingDashboardClient from './TrainingDashboardClient'
import BulkInviteDialog from './BulkInviteDialog'
import TrainingCoveragePanel from './TrainingCoveragePanel'
import InviteFunnelStat from './InviteFunnelStat'
import { getRequestNow } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Training Dashboard' }


export const dynamic = 'force-dynamic'
// Server actions POST to the page route and inherit this segment config —
// a 25-guard invite batch (insert + paced Resend send each) needs headroom
// beyond the default function window.
export const maxDuration = 120

// Only `det` is read server-side: search / module / track / sort are applied
// CLIENT-side over the full det-scoped row set (they're in-memory filters, so
// a chip click resolves instantly instead of re-running the whole loader
// fan-out — see TrainingDashboardClient). The params still live in the URL for
// deep links; the client reads them via useSearchParams on SSR and hydration.
export default async function TrainingHrDashboardPage({
  searchParams,
}: { searchParams: Promise<{ det?: string }> }) {
  const sp = await searchParams
  const detachmentId = sp.det ?? null
  // One `now` for the loader AND the client's metric recomputation, so the
  // server-derived row states and the client-derived KPI cards can't disagree.
  const now = new Date(getRequestNow())
  // Layout gate (requireAdminSection('training')) already applied by the parent layout.
  // Each read fails on its own: a lost one is said in its own place and the rest of the page still shows.
  const [list, candidates, coverage, access] = await Promise.all([
    loadTrainingDashboard({ scopeDetachmentIds: null, detachmentId, now }).catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-dashboard] the training list did not load', { error })
      return null
    }),
    getBulkInviteCandidates().catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-dashboard] the invite candidates did not load', { error })
      return null
    }),
    loadTrainingCoverage().catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-dashboard] the training coverage did not load', { error })
      return null
    }),
    getAdminAccess(),
  ])
  const canEdit = canEditSection(access, 'training')
  const canInvite = canEdit && !!candidates
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <TrainingDashboardClient
        rows={list?.rows ?? []}
        loadFailed={!list}
        nowIso={now.toISOString()}
        noRequiredCurriculum={list?.noRequiredCurriculum}
        modules={list?.modules ?? []}
        initialDetachment={detachmentId}
        isAdminSurface
        canEdit={canEdit}
        links={{ employees: canViewSection(access, 'human-resources'), detachments: canViewSection(access, 'clients') }}
        introSlot={
          <>
            <InviteFunnelStat />
            {canEdit && !candidates && <LoadFailedAlert what="the people to invite" />}
          </>
        }
        bulkInviteSlot={canInvite ? <BulkInviteDialog initial={candidates} /> : undefined}
        coverageSlot={coverage ? <TrainingCoveragePanel data={coverage} canInvite={canInvite} /> : <LoadFailedAlert what="the training coverage" />}
        exportParams={{ scope: null, detachmentId }}
      />
    </div>
  )
}
