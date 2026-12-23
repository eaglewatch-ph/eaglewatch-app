// app/dashboard/admin/human-resources/experience/retention-worklist/page.tsx
// The 90-day retention worklist (insights backlog D4): every guard currently
// inside their first 90 days at the high-churn sites the AWOL deep-dive
// names, as a standing supervisor check-in list — plus an all-sites view for
// the rest of the company. The deep-dive established WHEN the risk sits
// (median day-to-AWOL ~23, ~58% gone inside the first month), so the list
// front-loads attention on the first 30 days.
import Link from 'next/link'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { HIGH_CHURN_MIN_EARLY_AWOL } from '@/lib/experience/awol90'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { CHECK_IN_CRITICAL_DAYS } from '@/lib/experience/retention-worklist'
import { loadRetentionWorklist } from './data'
import { RetentionWorklistClient } from './RetentionWorklistClient'

export const metadata = { title: 'Retention Worklist' }


export const dynamic = 'force-dynamic'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg border bg-white p-4">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs text-gray-500">{sub}</p>
    </div>
  )
}

export default async function RetentionWorklistPage({
  searchParams,
}: {
  // `?scope=all` deep-links the company-wide view (e.g. from a site outside
  // the high-churn seed); the default is the worklist proper.
  searchParams: Promise<{ scope?: string }>
}) {
  await requireAdminSection('human-resources')
  const params = await searchParams
  const admin = createAdminClient()
  const d = await loadRetentionWorklist(admin).catch((e: unknown) => {
    // Only a read error (the experience reads and this list's own paged ones) becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    if (e instanceof ExperienceReadError || e instanceof FetchAllRowsError) return null
    throw e
  })
  // The back link keeps its target (the page that seeds this list), only its look changes.
  const backLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={`${EXPERIENCE_PATH}/awol-90d`}>Back to the 90-day deep-dive</Link>
    </Button>
  )

  if (!d) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="90-day retention worklist" secondary={backLink} />
        <LoadFailedAlert what="the experience figures" />
      </div>
    )
  }
  const k = d.kpis

  const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '—')

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <PageHeading
        title="90-day retention worklist"
        caption={<>
          Guards currently inside their first {EARLY_EXIT_DAYS} days at the high-churn sites
          ({HIGH_CHURN_MIN_EARLY_AWOL}+ early AWOLs in 12 months) — the standing supervisor
          check-in list the AWOL deep-dive seeds.
        </>}
        secondary={backLink}
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Kpi
          label="On watch now"
          value={k.onWatch.toLocaleString('en-US')}
          sub={`first-${EARLY_EXIT_DAYS}-day guards at ${d.sites.length} high-churn site${d.sites.length === 1 ? '' : 's'}`}
        />
        <Kpi
          label={`In the critical first ${CHECK_IN_CRITICAL_DAYS} days`}
          value={k.critical.toLocaleString('en-US')}
          sub={`${pct(k.critical, k.onWatch)} of the watch list`}
        />
        <Kpi
          label="High-churn sites"
          value={String(d.sites.length)}
          sub={`carry ${d.siteEarlyAwol} of ${d.totalEarlyAwol} early AWOLs (12 mo)`}
        />
        <Kpi
          label="Company-wide"
          value={k.companyWide.toLocaleString('en-US')}
          sub={`guards in their first ${EARLY_EXIT_DAYS} days anywhere — see All sites`}
        />
      </div>

      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
        <h2 className="text-sm font-semibold text-amber-900">Check-ins belong in the first weeks, not at day 80</h2>
        {/* Live deep-dive figures, not prose — a hardcoded "day 23 / 58%"
            would silently contradict the deep-dive the quarter the mix
            shifts. */}
        <p className="mt-1 text-xs leading-snug text-amber-800">
          {d.medianDaysToAwol != null && d.firstMonthSharePct != null
            ? <>Among early AWOLs of the last 12 months, the median guard was gone by
              day {Math.round(d.medianDaysToAwol)} and {Math.round(d.firstMonthSharePct)}% never reached
              day {CHECK_IN_CRITICAL_DAYS}. </>
            : null}
          Guards marked <span className="font-medium text-red-700">critical</span> are inside that window —
          a check-in this week reaches them while it can still change the outcome; later rows are
          lower-urgency follow-ups.
        </p>
      </div>

      <RetentionWorklistClient
        sites={d.sites}
        rows={d.rows}
        initialScope={params.scope === 'all' ? 'all' : 'high-churn'}
        trailing12From={d.trailing12From}
        today={d.today}
      />

      <div className="space-y-0.5 text-xs text-gray-400">
        <p>
          A guard&rsquo;s day count starts at their current stint&rsquo;s first episode (rehires restart the
          clock; a mid-stint transfer does NOT — a {'>'}90-day guard moved to a new site last week is not a new
          hire and is not listed). Guards count at their CURRENT site, so someone hired into a high-churn site
          and since transferred out appears under their new site in the All-sites view. Any non-separated
          status qualifies — a new hire already on leave or AWOL-unverified is exactly who a check-in should
          reach, and the Status column says so.
        </p>
        <p>
          High-churn sites and their 12-month figures are the AWOL deep-dive&rsquo;s
          ({HIGH_CHURN_MIN_EARLY_AWOL}+ early AWOLs, trailing 12 months); the set changes as sites cross the
          threshold, so the list is standing but not static.
          {d.unplaced > 0 && <> {d.unplaced} recently-started guard{d.unplaced === 1 ? '' : 's'} could not be
          placed (no usable stint start on record) and {d.unplaced === 1 ? 'is' : 'are'} not listed.</>}
          {d.unassessable > 0 && <> {d.unassessable} active guard{d.unassessable === 1 ? ' has' : 's have'} no
          dated stint start anywhere on record — their tenure is unknowable, so this list can neither include
          nor rule them out.</>}
        </p>
      </div>
    </div>
  )
}
