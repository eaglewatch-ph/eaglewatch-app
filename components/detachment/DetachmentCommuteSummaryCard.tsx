// components/detachment/DetachmentCommuteSummaryCard.tsx
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { loadTravelRows } from '@/lib/accessibility/travel-loader'
import { formatMinutes } from '@/lib/accessibility/travel-bands'
import { DetachmentCommuteDistribution } from './DetachmentCommuteDistribution'
import GlanceCell from './GlanceCell'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export async function DetachmentCommuteSummaryCard({ detachmentId }: { detachmentId: string }) {
  // Query-level scope: fetches only this detachment's roster (~5–30 rows), and
  // the stats describe exactly that roster. Profiles read skipped (no
  // lastConfirmedAt on this card).
  const { stats } = await loadTravelRows({}, { scopeDetachmentId: detachmentId, includeLastConfirmed: false })
  if (stats.totalCount === 0) return null // no assigned guards — nothing to summarize

  const travelHref = `/dashboard/admin/deployment/accessibility?tab=travel&detachment=${detachmentId}`
  // 90/120 are the band C/D ceilings from TRAVEL_BANDS: a median past D (> 2h)
  // means the typical guard here is in E–F territory.
  const medianStatus =
    stats.medianMinutes == null ? 'nodata'
      : stats.medianMinutes > 120 ? 'red'
        : stats.medianMinutes > 90 ? 'amber'
          : 'ok'

  return (
    <div data-glance="commute" className="min-w-0 lg:flex-[2]">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Roster commute</h3>
        <Link href={travelHref} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-600 hover:underline')}>
          View travel grades →
        </Link>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <GlanceCell label="Median one-way"
          value={formatMinutes(stats.medianMinutes)}
          sub={`${stats.gradedCount} graded`}
          status={medianStatus}
          href={travelHref} />
        <GlanceCell label="Graded coverage"
          value={`${stats.gradedCount}/${stats.totalCount}`}
          sub={`${stats.coveragePct}% of roster`}
          status={stats.coveragePct >= 80 ? 'ok' : 'amber'}
          href={travelHref} />
        <GlanceCell label="Long commutes"
          value={stats.gradedCount > 0 ? `${stats.longCommutePct}%` : '—'}
          sub="grade E–F"
          status={stats.longCommutePct >= 25 ? 'red' : stats.longCommutePct > 0 ? 'amber' : 'ok'}
          href={`${travelHref}&grade=E,F`} />
        <GlanceCell label="Flagged claims"
          value={String(stats.flaggedCount)}
          sub="claim vs computed"
          status={stats.flaggedCount > 0 ? 'amber' : 'ok'}
          href={travelHref} />
      </div>
      <details className="group mt-2">
        <summary className={cn(TAP_MD, 'inline-flex cursor-pointer select-none items-center text-xs font-medium text-blue-600 hover:underline')}>
          <ChevronRight aria-hidden className="mr-1 size-3.5 transition-transform group-open:rotate-90" />
          <span className="group-open:hidden">Show grades</span>
          <span className="hidden group-open:inline">Hide grades</span>
        </summary>
        <div className="mt-2">
          <DetachmentCommuteDistribution distribution={stats.distribution} detachmentId={detachmentId} />
        </div>
      </details>
    </div>
  )
}
