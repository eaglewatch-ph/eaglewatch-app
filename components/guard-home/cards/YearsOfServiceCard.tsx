import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardServiceSnapshot } from '@/lib/dashboard/role-home/fetchers/guard/service-milestone'
import { fmtDate, humanizeDaysAway } from '@/lib/experience/format'
import { loadEmploymentHistory } from '@/lib/experience/employment-history-load'
import { EmploymentHistoryReadError } from '@/lib/experience/employment-history-read-error'
import { formatDaysYrMo } from '@/lib/experience/employment-history'
import { sumMergedDays } from '@/lib/experience/intervals'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

// Guard-facing recognition surface — Eagle Watch tenure, next milestone, and
// (once HR has actually issued it) a small acknowledgement badge. Deliberately
// modest: no charts, no drain figures, no comparisons to other guards — see
// lib/dashboard/role-home/fetchers/guard/service-milestone.ts for the data
// contract and the RLS boundary behind it.
export default async function YearsOfServiceCard({ ctx }: { ctx: RoleHomeContext }) {
  if (!ctx.employeeId) return null

  const supabase = await createClient()
  const [snapshot, history] = await Promise.all([
    getGuardServiceSnapshot(supabase, ctx.employeeId),
    // The tenure above comes from a separate read and must still show when this one errors.
    loadEmploymentHistory(supabase, ctx.employeeId).catch((e: unknown) => {
      if (e instanceof EmploymentHistoryReadError) return null
      throw e
    }),
  ])

  // Unknown start date (or not actually a tracked guard record) — show
  // nothing rather than a wrong or zero figure, matching the admin profile
  // header chip's own has_usable_start gate.
  if (!snapshot) return null

  const { years, nextMilestone, awardedMilestoneYears } = snapshot
  const yearsLabel = years < 1 ? 'Less than 1 year of service' : `${years} year${years === 1 ? '' : 's'} of service`
  // CardShell dims the whole card when heroNum === 0 (its "nothing to show"
  // heuristic, tuned for cards like Duty Streak). A brand-new guard's 0
  // completed years is a real, dignified value, not an empty state — use
  // the string '<1' so that heuristic doesn't fire.
  const heroNum = years < 1 ? '<1' : years

  return (
    <CardShell cardKey="gd-years-of-service" title="Years of Service" subtitle="Eagle Watch tenure" heroNum={heroNum} severity="ok">
      <p className="text-sm font-medium text-gray-700">{yearsLabel}</p>
      {nextMilestone && (
        <p className="mt-1 text-xs text-gray-500">
          Next milestone: {nextMilestone.years} years on {fmtDate(nextMilestone.anniversaryDate)}
          {' — '}
          {humanizeDaysAway(nextMilestone.daysAway)}.
        </p>
      )}
      {awardedMilestoneYears != null && (
        <p className="mt-2 inline-block rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-700">
          🏅 {awardedMilestoneYears} Years of Service
        </p>
      )}
      {history === null && (
        <p className="mt-2 text-xs text-muted-foreground" title="Could not load earlier employment">
          Earlier employment: —
        </p>
      )}
      {history?.hasPrior && (
        <p className="mt-2 text-xs text-gray-500">
          {(() => {
            const priors = history.employments.filter(e => !e.isCurrent)
            const codes = priors.map(e => e.guardCode ?? '—').join(', ')
            const dated = priors.every(e => e.startDate && e.endDate)
            if (!dated) return <>+ earlier employment under {codes} — dates not yet on file</>
            // Interval-merge before summing (same as buildEmploymentHistory's
            // totalDays) — priors can overlap and must not be double-counted.
            const days = sumMergedDays(priors.map(e => ({ start: e.startDate!, end: e.endDate! })))
            return <>+ {formatDaysYrMo(days)} under {codes}</>
          })()}
        </p>
      )}
    </CardShell>
  )
}
