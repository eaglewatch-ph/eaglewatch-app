// app/dashboard/admin/human-resources/experience/retention-worklist/page.tsx
// The 90-day retention worklist (insights backlog D4): every guard currently
// inside their first 90 days at the high-churn sites the AWOL deep-dive
// names, as a standing supervisor check-in list — plus an all-sites view for
// the rest of the company. The deep-dive established WHEN the risk sits
// (median day-to-AWOL ~23, ~58% gone inside the first month), so the list
// front-loads attention on the first 30 days.
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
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

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-bold tabular-nums">{value}</dd>
      <dd className="text-xs text-muted-foreground">{sub}</dd>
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
    // ExperienceReadError logged itself when thrown; a paged read's error has not been logged yet.
    if (e instanceof FetchAllRowsError) console.error('[experience] read error', { read: 'retention-worklist', code: e.code })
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
          Guards currently inside their first {EARLY_EXIT_DAYS} days at the watched sites
          ({HIGH_CHURN_MIN_EARLY_AWOL}+ early AWOLs in 12 months) — the standing supervisor
          check-in list that follows from the AWOL deep-dive.
        </>}
        secondary={backLink}
      />

      <Panel>
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Tile
            label="On watch now"
            value={k.onWatch.toLocaleString('en-US')}
            sub={`first-${EARLY_EXIT_DAYS}-day guards at ${d.sites.length} watched site${d.sites.length === 1 ? '' : 's'}`}
          />
          <Tile
            label={`In the critical first ${CHECK_IN_CRITICAL_DAYS} days`}
            value={k.critical.toLocaleString('en-US')}
            sub={`${pct(k.critical, k.onWatch)} of the watch list`}
          />
          <Tile
            label="Watched sites"
            value={String(d.sites.length)}
            sub={`carry ${d.siteEarlyAwol} of ${d.totalEarlyAwol} early AWOLs (12 mo)`}
          />
          <Tile
            label="Company-wide"
            value={k.companyWide.toLocaleString('en-US')}
            sub={`guards in their first ${EARLY_EXIT_DAYS} days anywhere — see All sites`}
          />
        </dl>
      </Panel>

      <Panel title="Check-ins belong in the first weeks, not at day 80">
        {/* Live deep-dive figures, not prose — a hardcoded "day 23 / 58%"
            would silently contradict the deep-dive the quarter the mix
            shifts. */}
        <p className="text-sm text-muted-foreground">
          {d.medianDaysToAwol != null && d.firstMonthSharePct != null
            ? <>Among early AWOLs of the last 12 months, the median guard was gone by
              day {Math.round(d.medianDaysToAwol)} and {Math.round(d.firstMonthSharePct)}% never reached
              day {CHECK_IN_CRITICAL_DAYS}. </>
            : null}
          Guards marked <span className="font-medium text-foreground">Critical</span> are inside that window —
          a check-in this week reaches them while it can still change the outcome; later rows are
          lower-urgency follow-ups.
        </p>
      </Panel>

      <RetentionWorklistClient
        sites={d.sites}
        rows={d.rows}
        initialScope={params.scope === 'all' ? 'all' : 'high-churn'}
        trailing12From={d.trailing12From}
        today={d.today}
      />

      {/* Outside the collapsed explanation: these say the list above is incomplete. */}
      {(d.unplaced > 0 || d.unassessable > 0) && (
        <p className="text-sm text-muted-foreground">
          {d.unplaced > 0 && <> {d.unplaced} recently-started guard{d.unplaced === 1 ? '' : 's'} could not be
          placed (no usable start date on record) and {d.unplaced === 1 ? 'is' : 'are'} not listed.</>}
          {d.unassessable > 0 && <> {d.unassessable} active guard{d.unassessable === 1 ? ' has' : 's have'} no
          dated start anywhere on record — how long they have served is unknowable, so this list can neither
          include nor rule them out.</>}
        </p>
      )}

      <details className="group rounded-lg border bg-card">
        <summary className={cn(TAP_MD, 'flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-base font-semibold [&::-webkit-details-marker]:hidden')}>
          <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />
          How this list is built
        </summary>
        <div className="space-y-2 border-t p-4 text-sm text-muted-foreground">
          <p>
            A guard&rsquo;s day count starts at the first record of their current period of employment (rehires
            restart the clock; a transfer partway through does NOT — a guard with more than {EARLY_EXIT_DAYS} days
            who moved to a new site last week is not a new hire and is not listed). Guards count at their CURRENT
            site, so someone hired into a watched site and since transferred out appears under their new site in
            the All sites view. Any non-separated status qualifies — a new hire already on leave or AWOL-unverified
            is exactly who a check-in should reach, and the Status column says so.
          </p>
          <p>
            Watched sites and their 12-month figures are the AWOL deep-dive&rsquo;s; the set changes as sites
            cross the threshold, so the list is standing but not static.
          </p>
        </div>
      </details>
    </div>
  )
}
