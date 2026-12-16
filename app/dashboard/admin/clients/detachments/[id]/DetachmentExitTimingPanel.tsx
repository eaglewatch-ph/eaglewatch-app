// app/dashboard/admin/clients/detachments/[id]/DetachmentExitTimingPanel.tsx
// Per-detachment exit timing (Experience backlog D3) — the Experience page's
// "Exit timing" chart scoped to this site, on the profile's Deployment tab.
//
// Parity contract: this panel must show EXACTLY what the Experience page
// shows under `?detachment=<id>` (the drill links below land there, and a
// mismatch between panel and destination reads as a bug). It therefore reuses
// the page's pipeline verbatim — loadExperienceData → resolveUnitFilter
// (same `episode det ?? guard's current det` attribution) → lostRows (same
// per-guard dedupe + facts-required drop) → exitTimingSeries — rather than a
// bespoke per-detachment query, which would silently diverge on episodes with
// no detachment_id and on guards with multiple in-window exits.
import { Suspense } from 'react'
import Link from 'next/link'
import { ExternalLink, Download } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadExperienceData } from '@/lib/experience/load'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { resolveUnitFilter } from '@/lib/experience/unit-filter'
import { lostRows, trailing12Months } from '@/lib/experience/flow'
import { exitTimingSeries, exitTimingSummary } from '@/lib/experience/exit-timing'
import { earlyAwolRows, HIGH_CHURN_MIN_EARLY_AWOL, AWOL_EXIT_REASON } from '@/lib/experience/awol90'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { fmtYears } from '@/lib/experience/format'
import {
  EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE, TERMINAL_EXIT_REASONS,
} from '@/lib/experience/constants'
import { ExperienceExitTimingChart } from '@/app/dashboard/admin/human-resources/experience/ExperienceExitTimingChart'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'

// `showHrLinks` = viewer can view the human-resources section. The panel is
// visible to deployment OR human-resources (page.tsx), but every drill here
// lands on an HR-gated route — for a deployment-only viewer those links would
// 302 to /dashboard, so they render as plain text/hidden instead.
async function PanelBody({ detachmentId, showHrLinks }: { detachmentId: string; showHrLinks: boolean }) {
  const admin = createAdminClient()
  // The chart renders no per-guard labels and never touches the gained side —
  // skip both loads. The placeholder head count is det-scoped (the loader's
  // own count is company-wide); head-only, so no rows cross the wire.
  //
  // factsScope: both reads of `factsById` below are keyed by an employee_id
  // that came off a loaded lost episode (the `inUnit` fallback and lostRows),
  // so the whole-company facts blob was ~2.4 MB of guards this panel can never
  // look up. Parity is unaffected: the scoped RPC applies the same
  // employee_type + experience-view filters, so exactly the same guards resolve
  // a fact and exactly the same ones get dropped by lostRows.
  const read = await Promise.all([
    loadExperienceData(admin, { skipGained: true, skipGuardMeta: true, factsScope: 'episode-guards' }),
    (admin as any)
      .from('employee_employment_episodes')
      .select('employee_id', { count: 'exact', head: true })
      .eq('detachment_id', detachmentId)
      .in('exit_reason', TERMINAL_EXIT_REASONS as string[])
      .eq('end_date', EXIT_BACKFILL_DATE)
      .eq('source', EXIT_BACKFILL_SOURCE),
  ]).catch((e: unknown) => {
    // Only an experience read error becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    if (e instanceof ExperienceReadError) return null
    throw e
  })
  // A short read must not look like an empty chart, and must not blank the whole detachment page.
  if (!read) return <LoadFailedAlert what="the exit timing chart" />
  const [data, placeholderRes] = read

  // Same attribution as the Experience page under ?detachment= (page.tsx:151):
  // an exit belongs to the closing episode's detachment, falling back to the
  // guard's current one when the episode carries none.
  const { inUnit } = resolveUnitFilter({ detachment: detachmentId }, data.detToClient)
  const lostEps = data.lostEpisodes.filter(
    e => inUnit(e.detachment_id ?? data.factsById.get(e.employee_id)?.det ?? null),
  )
  // Full trailing-12-month window (the chart ignores the page's short window
  // — page.tsx:159 does the same). Label resolvers are noops: exitTimingSeries
  // reads only exitDate + tenureAtExitYears, and this panel names no guards.
  const lost12 = lostRows(
    lostEps, data.factsById, { start: '0001-01-01', end: data.today }, 'ew',
    () => '', () => null, () => '',
  )
  const exitTiming = exitTimingSeries(lost12, data.today)
  const summary = exitTimingSummary(lost12)
  const earlyAwolCount = earlyAwolRows(lost12).length

  // First day of the oldest chart bucket — drill links pin the Experience
  // page's window to it so the Lost table there matches this chart's totals.
  const windowStart = `${trailing12Months(data.today)[0]}-01`
  const detQs = `detachment=${detachmentId}`
  const lostTableHref = `${EXPERIENCE_PATH}?${detQs}&from=${windowStart}&to=${data.today}`
  const earlyAwolHref =
    `${EXPERIENCE_PATH}?${detQs}&reason=${AWOL_EXIT_REASON}&tenure=lt90&from=${windowStart}&to=${data.today}`

  if (placeholderRes?.error) {
    console.error('[detachment exit-timing] placeholder-exit count failed', placeholderRes.error)
  }
  // Placeholder-date exits never reach the loader (dropped at the query), so
  // they are invisible to both the chart AND its undated-exit footnote — say
  // so, or a site whose history is mostly bulk-closed reads as low-churn.
  // Count degrades to 0 (no caption) on error, matching the loader's own
  // undated-count posture. Hidden once the placeholder date ages out of the
  // window (same condition as the loader's backfillInWindow).
  const placeholderCount =
    placeholderRes?.error || EXIT_BACKFILL_DATE < windowStart ? 0 : placeholderRes?.count ?? 0

  return (
    <>
      <p className="text-sm text-gray-700">
        {showHrLinks ? (
          <Link href={lostTableHref} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-blue-700 hover:underline')}>
            {summary.exits.toLocaleString()} exit{summary.exits === 1 ? '' : 's'} in the last 12 months
          </Link>
        ) : (
          <span className="font-medium">
            {summary.exits.toLocaleString()} exit{summary.exits === 1 ? '' : 's'} in the last 12 months
          </span>
        )}
        {summary.medianYears != null && (
          <> · median tenure at exit <span className="font-medium">{fmtYears(summary.medianYears)} yrs</span></>
        )}
      </p>
      <ExperienceExitTimingChart rows={exitTiming} height={200} backfillLink={showHrLinks} />
      {placeholderCount > 0 && (
        // No backfill CTA here, deliberately: the worklist's undated_exit
        // action writes START dates only and never touches end_date/source
        // (the pair this exclusion keys on — see dateUndatedExitStart), so no
        // action anywhere can ever bring these exits into a month bucket.
        // Linking it would promise a fix that structurally cannot happen; the
        // chart's own footnote already links the worklist for the rows it CAN
        // help (dated exits missing a start).
        <p className="text-[11px] leading-snug text-gray-500">
          {placeholderCount.toLocaleString()} earlier exit{placeholderCount === 1 ? ' was' : 's were'}{' '}
          bulk-closed with a placeholder date — the real exit date{placeholderCount === 1 ? ' is' : 's are'}{' '}
          unknown (only the physical 201 file has {placeholderCount === 1 ? 'it' : 'them'}), so{' '}
          {placeholderCount === 1 ? 'it' : 'they'} can never appear in this monthly chart.
        </p>
      )}
      {earlyAwolCount >= HIGH_CHURN_MIN_EARLY_AWOL && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="flex items-start justify-between gap-3">
            <p className="text-xs leading-snug text-amber-800">
              <span className="font-semibold text-amber-900">High early-AWOL churn.</span>{' '}
              {showHrLinks ? (
                <Link href={earlyAwolHref} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium underline hover:text-amber-700')}>
                  {earlyAwolCount} guard{earlyAwolCount === 1 ? '' : 's'}
                </Link>
              ) : (
                <span className="font-medium">
                  {earlyAwolCount} guard{earlyAwolCount === 1 ? '' : 's'}
                </span>
              )}{' '}
              went permanent-AWOL within their first {EARLY_EXIT_DAYS} days here in the last 12
              months — at or past the ≥{HIGH_CHURN_MIN_EARLY_AWOL} threshold that puts this site on
              the 90-day retention worklist.
            </p>
            {showHrLinks && (
              <Link
                href={`${EXPERIENCE_PATH}/retention-worklist`}
                className={cn(TAP_MD, 'inline-flex items-center shrink-0 text-xs font-medium text-amber-900 underline hover:text-amber-700')}
              >
                Open worklist →
              </Link>
            )}
          </div>
        </div>
      )}
    </>
  )
}

export default function DetachmentExitTimingPanel({
  detachmentId,
  showHrLinks,
}: {
  detachmentId: string
  showHrLinks: boolean
}) {
  return (
    <section id="exit-timing" className="space-y-2 rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-gray-900">Exit timing</h2>
          <p className="text-xs text-gray-500">
            Median tenure at exit per month, last 12 months — lower = guards leaving this site
            earlier.
          </p>
        </div>
        {/* Both targets self-gate on human-resources (the export route calls
            requireAdminSection itself), so for a deployment-only viewer these
            buttons would 302/deny — hidden instead. */}
        {showHrLinks && (
          <div className="flex shrink-0 items-center gap-2">
            <a
              href={`${EXPERIENCE_PATH}/export?type=exit-timing&detachment=${detachmentId}`}
              download
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50')}
            >
              <Download className="size-3.5" aria-hidden />
              CSV
            </a>
            <Link
              href={`${EXPERIENCE_PATH}?detachment=${detachmentId}`}
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50')}
            >
              <ExternalLink className="size-3.5" aria-hidden />
              Open in Experience
            </Link>
          </div>
        )}
      </div>
      <Suspense
        fallback={
          <div className="space-y-2">
            <Skeleton className="h-5 w-64 rounded" />
            <Skeleton className="h-[200px] w-full rounded-lg" />
          </div>
        }
      >
        <PanelBody detachmentId={detachmentId} showHrLinks={showHrLinks} />
      </Suspense>
    </section>
  )
}
