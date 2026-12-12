import Link from 'next/link'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { hasSupervisorCoverage } from '@/lib/dar-scope'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { loadFilingHome } from '@/lib/post-inspections/load-filing'
import { assignmentProgress } from '@/lib/post-inspections/filing'
import {
  defaultShiftForMinute, inspectionDateForShift, phtMinuteOfDay,
} from '@/lib/post-inspections/rounds'
import type { InspectionShift } from '@/lib/post-inspections/types'
import RoundCountdown from './RoundCountdown'
import FilingDraftChip from './FilingDraftChip'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import PickDetachment from '@/components/supervisors-portal/PickDetachment'
import { PORTAL_BASE, portalScopeHref } from '@/components/nav/portal-nav-config'
import { getRequestNow } from '@/lib/datetime/request-now'

export const metadata = { title: 'Inspections' }


export const dynamic = 'force-dynamic'

export default async function InspectionsHome({
  searchParams,
}: {
  searchParams: Promise<{ det?: string; dets?: string; sup?: string; client?: string; view?: string }>
}) {
  const scope = await searchParams
  const { det } = scope
  const access = await requireSupervisorOrAdminPage()

  if (!det) {
    return (
      <PickDetachment
        access={access}
        path={`${PORTAL_BASE}/inspections`}
        params={scope}
        title="Pick a detachment"
        body="Choose a detachment from the header to see and file post inspections."
      />
    )
  }

  const nowMs = getRequestNow()
  const currentShift = defaultShiftForMinute(phtMinuteOfDay(nowMs))
  // Home shows the CURRENT shift's operational day (NS after midnight → yesterday).
  const date = inspectionDateForShift(currentShift, nowMs)

  if (!access.detachmentIds.includes(det)) {
    // Not a direct member — fall back to an active DAR covering-supervisor
    // window for the inspection's operational date (DAR precedent).
    const covered = await hasSupervisorCoverage(det, date)
    if (!covered) {
      return <EmptyState title="Access denied" body="You don't have access to this detachment." />
    }
  }

  const data = await loadFilingHome(det, date)

  if (!data || !data.settings.config?.enabled) {
    return <EmptyState title="Post inspections not set up" body="This detachment doesn't have post inspections enabled. An admin can enable it under Reports → Post Inspections." />
  }
  if (!data.publishedVersionId) {
    return <EmptyState title="No inspection form yet" body="An admin needs to publish this detachment's inspection form before filing can start." />
  }

  const { settings, submissions, supervisoryDar } = data
  const active = settings.assignments.filter((a) => a.is_active)

  // "Your area today": the assignment whose supervisory post you hold on today's DAR.
  const mine = new Set(
    supervisoryDar
      .filter((d) => d.guard_id && d.guard_id === access.employeeId)
      .map((d) => `${d.post_id}:${d.shift}`),
  )
  const ordered = [...active].sort((a, b) => {
    const aMine = mine.has(`${a.supervisory_post_id}:${a.shift}`) ? 0 : 1
    const bMine = mine.has(`${b.supervisory_post_id}:${b.shift}`) ? 0 : 1
    if (aMine !== bMine) return aMine - bMine
    const aCur = a.shift === currentShift ? 0 : 1
    const bCur = b.shift === currentShift ? 0 : 1
    return aCur - bCur
  })

  const postById = new Map(settings.posts.map((p) => [p.id, p]))
  const supervisorNameFor = (a: (typeof active)[number]) =>
    supervisoryDar.find((d) => d.post_id === a.supervisory_post_id && d.shift === a.shift)?.guard_name ?? null

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-4')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Post Inspections</h2>
          <p className="text-sm text-gray-500">{settings.detachment.name} · {date} · {currentShift} shift</p>
        </div>
      </div>

      {ordered.length === 0 && (
        <EmptyState title="No inspection assignments" body="An admin needs to add inspection assignments (who covers which areas) in settings." />
      )}

      {ordered.map((a) => {
        const supervisory = postById.get(a.supervisory_post_id)
        const isMine = mine.has(`${a.supervisory_post_id}:${a.shift}`)
        const heldBy = supervisorNameFor(a)
        const progress = assignmentProgress(a, settings.posts, settings.quadrantPosts, submissions)
        return (
          <section key={a.id} className={cn('bg-white border rounded-lg', isMine ? 'border-blue-300 ring-1 ring-blue-100' : 'border-gray-200')}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3">
              <div>
                <p className="text-sm font-semibold text-gray-900">
                  {supervisory ? `${supervisory.post_name}` : 'Assignment'} — {a.shift}
                  {isMine && <span className="ml-2 rounded-full bg-blue-50 border border-blue-200 px-2 py-0.5 text-[10px] font-medium text-blue-700">Your area today</span>}
                </p>
                <p className="text-xs text-gray-500">
                  {heldBy ? `Held today by ${heldBy} (from today's DAR)` : 'No DAR entry on this supervisory post today'}
                  {' · '}{a.rounds_per_shift} round{a.rounds_per_shift === 1 ? '' : 's'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {a.shift === currentShift && <RoundCountdown windows={settings.roundWindows} shift={a.shift} initialNowMs={nowMs} />}
                <span className={cn(
                  'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold border',
                  progress.filed >= progress.required
                    ? 'bg-green-50 text-green-700 border-green-200'
                    : 'bg-gray-100 text-gray-700 border-gray-200',
                )}>
                  {progress.filed}/{progress.required}
                </span>
              </div>
            </div>
            <div className="divide-y divide-gray-100">
              {progress.perPost.map((p) => (
                <div key={p.postId} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-gray-900 truncate">{p.postCode} — {p.postName}</p>
                    <p className="text-xs text-gray-400 tracking-widest" aria-label={`${p.dots.filter(Boolean).length} of ${p.dots.length} rounds checked`}>
                      {p.dots.map((d) => (d ? '●' : '○')).join(' ')}
                      {p.extra > 0 && <span className="ml-1 tracking-normal">+{p.extra}</span>}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <FilingDraftChip userId={access.userId} detachmentId={det} postId={p.postId} shift={a.shift} />
                    <Link
                      href={portalScopeHref(`${PORTAL_BASE}/inspections/file`, scope, { det, post: p.postId, shift: a.shift })}
                      aria-label={`File inspection for ${p.postCode} ${p.postName} (${a.shift})`}
                      className="inline-flex min-h-11 items-center rounded-lg bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700"
                    >File</Link>
                  </div>
                </div>
              ))}
              {progress.perPost.length === 0 && (
                <p className="px-4 py-3 text-sm text-gray-500">No posts in this assignment's quadrants yet.</p>
              )}
            </div>
          </section>
        )
      })}
    </div>
  )
}
