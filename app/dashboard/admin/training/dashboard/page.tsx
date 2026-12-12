import { loadTrainingDashboard } from '@/lib/training/dashboard-loader'
import { getBulkInviteCandidates } from '@/lib/training/bulk-invite-candidates'
import { loadTrainingCoverage } from '@/lib/training/coverage-queries'
import TrainingDashboardClient from './TrainingDashboardClient'
import BulkInviteDialog from './BulkInviteDialog'
import TrainingCoveragePanel from './TrainingCoveragePanel'
import InviteFunnelStat from './InviteFunnelStat'
import { getRequestNow } from '@/lib/datetime/request-now'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'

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
  const [{ rows, noRequiredCurriculum, modules }, candidates, coverage, access] = await Promise.all([
    loadTrainingDashboard({ scopeDetachmentIds: null, detachmentId, now }),
    getBulkInviteCandidates(),
    loadTrainingCoverage(),
    getAdminAccess(),
  ])
  return (
    <div className="p-4 md:p-6">
      <TrainingDashboardClient
        rows={rows}
        nowIso={now.toISOString()}
        noRequiredCurriculum={noRequiredCurriculum}
        modules={modules}
        initialDetachment={detachmentId}
        isAdminSurface
        canEdit={canEditSection(access, 'training')}
        bulkInviteSlot={
          <>
            <InviteFunnelStat key="invite-funnel" />
            {canEditSection(access, 'training') && <BulkInviteDialog key="bulk-invite" initial={candidates} />}
          </>
        }
        coverageSlot={<TrainingCoveragePanel key="coverage" data={coverage} />}
        exportParams={{ scope: null, detachmentId }}
      />
    </div>
  )
}
