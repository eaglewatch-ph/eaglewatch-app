// app/dashboard/admin/clients/detachments/[id]/AssignedTrainingTracks.tsx
import { Suspense } from 'react'
import Link from 'next/link'
import { createAdminClient } from '@/lib/supabase/admin'
import { Skeleton } from '@/components/ui/skeleton'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { getTracksForDetachment } from '@/lib/training/assignment'
import { loadRecertAnalytics } from '@/lib/training/recert-admin'
import { RECERT_SLA_TARGET } from '@/lib/training/recert'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** Card chrome renders immediately; the track list + recert analytics suspend.
 *  Same shape as DetachmentExitTimingPanel — the boundary lives with the
 *  component because this is passed into the client `DetachmentForm` as a slot,
 *  and an un-suspended async slot blocks the whole page's RSC response. */
export function AssignedTrainingTracks({ detachmentId }: { detachmentId: string }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <h3 className="text-sm font-semibold text-gray-700">Assigned training tracks</h3>
      <p className="text-xs text-gray-500 mb-2">Curricula guards at this detachment must complete. Manage in the training editor.</p>
      <Suspense
        fallback={
          <div className="space-y-2">
            <Skeleton className="h-3.5 w-56 rounded" />
            <Skeleton className="h-4 w-72 rounded" />
          </div>
        }
      >
        <TracksBody detachmentId={detachmentId} />
      </Suspense>
    </div>
  )
}

async function TracksBody({ detachmentId }: { detachmentId: string }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin: any = createAdminClient()
  const [tracks, analytics] = await Promise.all([
    getTracksForDetachment(admin, detachmentId),
    // A failed read loses only the figures, not the tracks or the rest of the detachment page.
    loadRecertAnalytics({ detachmentId }).catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[detachment-training] the compliance figures did not load', { error })
      return null
    }),
  ])
  const { rate, overdue, dueSoon, totalGuards } = analytics?.kpis ?? { rate: 0, overdue: 0, dueSoon: 0, totalGuards: 0 }
  const rateTone = rate >= RECERT_SLA_TARGET ? 'text-emerald-700' : rate >= RECERT_SLA_TARGET - 10 ? 'text-amber-700' : 'text-red-700'
  return (
    <>
      {!analytics && <LoadFailedAlert what="the compliance figures" />}
      {totalGuards > 0 && (
        <div className="mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className={`font-semibold tabular-nums ${rateTone}`}>{rate.toFixed(1)}% compliant</span>
          <span className="text-gray-500 tabular-nums">
            {overdue} overdue · {dueSoon} due soon · {totalGuards} guards
          </span>
          <Link href={`/dashboard/admin/training/refreshers?det=${detachmentId}`} className={cn(TAP_MD, 'inline-flex items-center text-indigo-700 hover:underline')}>
            View →
          </Link>
        </div>
      )}
      {tracks.length === 0 ? (
        <p className="text-sm text-gray-400">Only the default onboarding curriculum applies here.</p>
      ) : (
        <ul className="space-y-1.5">
          {tracks.map((t) => (
            <li key={t.curriculumId} className="text-sm">
              <div className="flex items-center justify-between gap-2">
                <Link href={`/dashboard/admin/training?curriculum=${t.curriculumId}`} className={cn(TAP_MD, 'inline-flex items-center font-medium text-indigo-700 hover:underline')}>{t.name}</Link>
                <span className="text-xs text-gray-500">{t.via === 'client' ? 'via client' : 'direct'}{t.active ? '' : ' · inactive'}</span>
              </div>
              {t.cadence && (
                <span className="text-xs text-slate-500">
                  {t.cadence.mode === 'never'
                    ? 'Never re-certify'
                    : `Every ${t.cadence.value} ${t.cadence.value === 1 ? (t.cadence.unit ?? '').slice(0, -1) : (t.cadence.unit ?? '')}`}
                  {t.cadence.source === 'client' ? ' (client policy)' : ' (site policy)'}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
