// app/dashboard/admin/human-resources/experience/awol-90d/page.tsx
// The 90-day AWOL deep-dive (insights backlog D1b). The Experience page's
// "Early exits by reason" panel established that ~half of all permanent AWOLs
// happen inside a guard's first 90 days; this page answers WHERE that
// concentrates (detachments / clients / hire cohorts) and WHEN inside the 90
// days, and names the high-churn sites the planned 90-day retention worklist
// (D4) will build on. Company-wide + trailing-12-month by design — per-unit
// counts are single digits and a page window would leave only noise.
import Link from 'next/link'
import { Download } from 'lucide-react'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { ExperienceReadError } from '@/lib/experience/read-error'
import { HealthBarChart, type BarSeries, type HealthBarChartRow } from '@/components/dashboard/charts/HealthBarChart'
import { AWOL_EXIT_REASON, AWOL_TIMING_BUCKETS, HIGH_CHURN_MIN_EARLY_AWOL, type AwolUnitRow } from '@/lib/experience/awol90'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { monthTick } from '@/lib/experience/trend-clip'
import { loadAwol90 } from './data'
import { Awol90Table } from './Awol90Table'

export const metadata = { title: 'Experience — AWOL 90 Days' }


export const dynamic = 'force-dynamic'

const EXPERIENCE_PATH = '/dashboard/admin/human-resources/experience'
const EXPORT_BASE = `${EXPERIENCE_PATH}/awol-90d/export`
const TOP_UNITS = 12

function Panel({ title, subtitle, action, children }: {
  title: string; subtitle?: string; action?: React.ReactNode; children: React.ReactNode
}) {
  return (
    <div className="rounded-lg border bg-white p-4">
      <div className="mb-2 flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-800">{title}</h2>
          {subtitle && <p className="text-xs text-gray-500">{subtitle}</p>}
        </div>
        {action}
      </div>
      {children}
    </div>
  )
}

function CsvButton({ type, what }: { type: string; what: string }) {
  return (
    // Three of these render on one page — without distinct accessible names a
    // screen-reader links list reads "CSV, CSV, CSV" (WCAG 2.4.4).
    <a href={`${EXPORT_BASE}?type=${type}`} download aria-label={`Download ${what} CSV`}
      className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50', TAP_MD)}>
      <Download className="size-3.5" aria-hidden />CSV
    </a>
  )
}

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg border bg-white p-4">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs text-gray-500">{sub}</p>
    </div>
  )
}

export default async function Awol90Page() {
  await requireAdminSection('human-resources')
  const admin = createAdminClient()
  const d = await loadAwol90(admin).catch((e: unknown) => {
    // Only an experience read error becomes the "Couldn't load" panel; anything else (a redirect, a bug) keeps propagating.
    if (e instanceof ExperienceReadError) return null
    throw e
  })
  const backLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={EXPERIENCE_PATH}>Back to Experience</Link>
    </Button>
  )

  if (!d) {
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
        <PageHeading title="90-day AWOL deep-dive" secondary={backLink} />
        <LoadFailedAlert what="the experience figures" />
      </div>
    )
  }
  const k = d.kpis

  // Drill target: the Experience page's Lost table narrowed to permanent AWOLs
  // under 90 days at that unit, over the matching trailing-12 window — the
  // exact composition the `?reason=` + `?tenure=` filters were built for.
  const drillHref = (unit: 'detachment' | 'client', id: string) => {
    const sp = new URLSearchParams()
    sp.set(unit, id)
    if (unit === 'client') sp.set('group', 'client')
    sp.set('reason', AWOL_EXIT_REASON)
    sp.set('tenure', 'lt90')
    sp.set('from', d.trailing12From)
    sp.set('to', d.today)
    return `${EXPERIENCE_PATH}?${sp.toString()}`
  }
  // Hrefs are keyed by the chart's category label; duplicate labels can't be
  // told apart at click time, so they get no link (same rule as page.tsx).
  const uniqueLabelHrefs = (rows: AwolUnitRow[], unit: 'detachment' | 'client') => {
    const seen = new Map<string, number>()
    for (const r of rows) seen.set(r.label, (seen.get(r.label) ?? 0) + 1)
    return Object.fromEntries(
      rows.filter(r => seen.get(r.label) === 1).map(r => [r.label, drillHref(unit, r.id)]),
    )
  }

  // Chart rows: only units with an EARLY AWOL (a zero bar under rowHrefs would
  // render as a phantom 3px clickable bar — HealthBarChart's minPointSize),
  // capped for readability; the CSV carries the full list including the
  // early=0 units the cap and filter drop.
  const unitChart = (rows: AwolUnitRow[]) =>
    rows.filter(r => r.earlyAwol > 0).slice(0, TOP_UNITS).map(r => ({
      unit: r.label,
      early: r.earlyAwol,
      hires: r.hires,
      // Omitted (not 0) when the unit had no window hires — the rate is then
      // unknowable and tooltipRatioKey drops the line for a non-number.
      ...(r.ratePerHirePct == null ? {} : { rate: Math.round(r.ratePerHirePct) }),
    }))
  const detChartRows: HealthBarChartRow[] = unitChart(d.byDetachment.rows)
  const clientChartRows: HealthBarChartRow[] = unitChart(d.byClient.rows)
  const detEligible = d.byDetachment.rows.filter(r => r.earlyAwol > 0).length
  const clientEligible = d.byClient.rows.filter(r => r.earlyAwol > 0).length
  const unitSeries: BarSeries[] = [
    { dataKey: 'early', label: `AWOL under ${EARLY_EXIT_DAYS} days`, color: 'hsl(var(--chart-4))' },
  ]
  const hireCountTooltip = { key: 'hires', noun: 'new hire' }
  const rateTooltip = { key: 'rate', label: 'Early AWOLs per new hire', suffix: '%' }

  // Timing histogram — the median marker snaps to the bucket the median day
  // falls in (categorical axis); the label carries the precise value. Bucket
  // on the ROUNDED value the label displays: an even count yields an x.5
  // median, and bucketing the raw value would pin "Median 30 days" onto the
  // "Days 15–29" bar.
  const timingRows: HealthBarChartRow[] = d.timing.map(b => ({ bucket: b.label, count: b.count }))
  const timingSeries: BarSeries[] = [
    { dataKey: 'count', label: 'Early AWOLs', color: 'hsl(var(--chart-4))' },
  ]
  const medianDays = k.medianDaysToAwol == null ? null : Math.round(k.medianDaysToAwol)
  const medianBucket = medianDays == null
    ? null
    : AWOL_TIMING_BUCKETS.find(b => medianDays >= b.lo && medianDays < b.hi) ?? null

  // Hire cohorts — immature months (newest hires without 90 days of exposure
  // yet) are muted: their bar is a floor, not a result.
  const cohortRows: HealthBarChartRow[] = d.cohorts.map(c => ({
    month: monthTick(c.month),
    awol: c.awolLt90,
    hires: c.hires,
    ...(c.pct == null ? {} : { rate: Math.round(c.pct) }),
  }))
  const cohortSeries: BarSeries[] = [
    { dataKey: 'awol', label: 'AWOL within 90 days of hire', color: 'hsl(var(--chart-4))' },
  ]
  const cohortColors = Object.fromEntries(
    d.cohorts.filter(c => !c.mature).map(c => [monthTick(c.month), 'hsl(var(--muted-foreground))']),
  )
  const firstImmature = d.cohorts.find(c => !c.mature)

  const fmtPct = (v: number | null) => (v == null ? '—' : `${Math.round(v)}%`)

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      {/* Live share, not prose — a hardcoded "about half" would silently
          contradict the KPI tile below it the quarter the mix shifts. */}
      <PageHeading
        title="90-day AWOL deep-dive"
        caption={<>
          {k.pctOfAwol == null
            ? <>Permanent AWOLs concentrate in a guard&rsquo;s first {EARLY_EXIT_DAYS} days.</>
            : <>{Math.round(k.pctOfAwol)}% of dated permanent AWOLs happen inside a guard&rsquo;s first {EARLY_EXIT_DAYS} days.</>}
          {' '}This page shows where that concentrates — all Eagle Watch, trailing 12 months.
        </>}
        secondary={backLink}
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Kpi
          label="Early AWOLs (12 mo)"
          value={k.early.toLocaleString('en-US')}
          sub={`${fmtPct(k.pctOfAwol)} of ${k.dated.toLocaleString('en-US')} dated AWOL exits${k.undated > 0 ? ` · ${k.undated} undated excluded` : ''}`}
        />
        <Kpi
          label="Median days to AWOL"
          value={medianDays == null ? '—' : String(medianDays)}
          sub="among the early AWOLs"
        />
        <Kpi
          label="Gone within 30 days"
          value={fmtPct(k.firstMonthSharePct)}
          sub="of the early AWOLs"
        />
        <Kpi
          label="High-churn sites"
          value={String(d.highChurn.length)}
          sub={`≥${HIGH_CHURN_MIN_EARLY_AWOL} early AWOLs — retention-worklist seed`}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="When inside the first 90 days"
          subtitle="Days on post before going AWOL — the earlier the cluster, the earlier check-ins must happen"
        >
          <HealthBarChart
            rows={timingRows} xKey="bucket" series={timingSeries} height={200}
            referenceLine={medianBucket && medianDays != null
              ? { x: medianBucket.label, label: `Median ${medianDays} day${medianDays === 1 ? '' : 's'}` }
              : undefined}
          />
        </Panel>

        <Panel
          title="By hire month"
          subtitle="Of each month's new hires, how many were gone to permanent AWOL within 90 days of joining — muted months are still maturing (their newest hires haven't had 90 days yet), so their bar is a floor"
          action={<CsvButton type="cohorts" what="hire-cohorts" />}
        >
          {/* Ratio label is NOT the series label again — the tooltip would
              show two identically-named lines (count vs percent). */}
          <HealthBarChart
            rows={cohortRows} xKey="month" series={cohortSeries} height={200}
            barColors={cohortColors}
            tooltipCountKey={hireCountTooltip}
            tooltipRatioKey={{ key: 'rate', label: "Share of that month's hires", suffix: '%' }}
            referenceLine={firstImmature
              ? { x: monthTick(firstImmature.month), label: 'maturing →' }
              : undefined}
          />
        </Panel>

        <Panel
          title="By detachment"
          subtitle={`Early AWOLs per site${detEligible > TOP_UNITS ? ` (top ${TOP_UNITS} of ${detEligible})` : ''} — click a bar to list those leavers; hover for the site's hire volume and burn rate. Sites with AWOLs but none early are in the CSV.`}
          action={<CsvButton type="by-detachment" what="by-detachment" />}
        >
          {detChartRows.length > 0
            ? (
              <HealthBarChart
                rows={detChartRows} xKey="unit" series={unitSeries}
                layout="vertical" categoryWidth={170}
                height={Math.max(160, detChartRows.length * 28)}
                rowHrefs={uniqueLabelHrefs(d.byDetachment.rows.filter(r => r.earlyAwol > 0).slice(0, TOP_UNITS), 'detachment')}
                tooltipCountKey={hireCountTooltip}
                tooltipRatioKey={rateTooltip}
              />
            )
            : <p className="py-8 text-center text-sm text-gray-400">No permanent AWOLs inside the first {EARLY_EXIT_DAYS} days in the last 12 months.</p>}
          {d.byDetachment.unresolvedEarly > 0 && (
            <p className="mt-1.5 text-[11px] leading-snug text-gray-500">
              {d.byDetachment.unresolvedEarly} early {d.byDetachment.unresolvedEarly === 1 ? 'AWOL' : 'AWOLs'} with no
              recorded detachment {d.byDetachment.unresolvedEarly === 1 ? 'is' : 'are'} not shown above (still counted
              in the KPIs and the table below).
            </p>
          )}
        </Panel>

        <Panel
          title="By client"
          subtitle={`Early AWOLs per client${clientEligible > TOP_UNITS ? ` (top ${TOP_UNITS} of ${clientEligible})` : ''} — click a bar to list those leavers; hover for the client's hire volume and burn rate`}
          action={<CsvButton type="by-client" what="by-client" />}
        >
          {clientChartRows.length > 0
            ? (
              <HealthBarChart
                rows={clientChartRows} xKey="unit" series={unitSeries}
                layout="vertical" categoryWidth={170}
                height={Math.max(160, clientChartRows.length * 28)}
                rowHrefs={uniqueLabelHrefs(d.byClient.rows.filter(r => r.earlyAwol > 0).slice(0, TOP_UNITS), 'client')}
                tooltipCountKey={hireCountTooltip}
                tooltipRatioKey={rateTooltip}
              />
            )
            : <p className="py-8 text-center text-sm text-gray-400">No permanent AWOLs inside the first {EARLY_EXIT_DAYS} days in the last 12 months.</p>}
          {/* The client resolver drops BOTH client-less sites and exits with
              no recorded detachment at all — the wording must cover both, or
              this note and the by-detachment note beside it read as two
              different populations. */}
          {d.byClient.unresolvedEarly > 0 && (
            <p className="mt-1.5 text-[11px] leading-snug text-gray-500">
              {d.byClient.unresolvedEarly} early {d.byClient.unresolvedEarly === 1 ? 'AWOL' : 'AWOLs'} with no
              recorded detachment or client {d.byClient.unresolvedEarly === 1 ? 'is' : 'are'} not shown above
              (still counted in the KPIs and the table below).
            </p>
          )}
        </Panel>
      </div>

      <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 className="text-sm font-semibold text-amber-900">Feeds the 90-day retention worklist</h2>
          <Link href={`${EXPERIENCE_PATH}/retention-worklist`}
            className={cn('shrink-0 text-xs font-medium text-amber-900 underline hover:text-amber-700 inline-flex items-center', TAP_MD)}>
            Open the retention worklist →
          </Link>
        </div>
        <p className="mt-1 text-xs leading-snug text-amber-800">
          {d.highChurn.length > 0
            ? <>{d.highChurn.length === 1
                ? 'This is the site'
                : `These are the ${d.highChurn.length} sites`} with{' '}
              {HIGH_CHURN_MIN_EARLY_AWOL}+ early AWOLs in the last 12 months. The retention worklist lists
              every guard currently inside their first {EARLY_EXIT_DAYS} days at these sites as a standing
              supervisor check-in list
              {/* Live figure, not prose — the timing chart above renders the
                  same distribution, and a hardcoded share would contradict it
                  the quarter the mix shifts. */}
              {k.firstMonthSharePct != null
                ? <> — with {Math.round(k.firstMonthSharePct)}% of early AWOLs gone inside their first month, the
                  check-ins that matter are in the first few weeks, not at day 80.</>
                : '.'}</>
            : <>No site has {HIGH_CHURN_MIN_EARLY_AWOL}+ early AWOLs in the last 12 months — the retention
              worklist currently has no high-churn site to watch (its All-sites view still lists every guard
              in their first {EARLY_EXIT_DAYS} days).</>}
        </p>
        {d.highChurn.length > 0 && (
          <p className="mt-2 flex flex-wrap gap-2">
            {d.highChurn.map(u => (
              <Link key={u.id} href={drillHref('detachment', u.id)}
                className={cn('rounded-full border border-amber-300 bg-white px-2.5 py-0.5 text-xs font-medium text-amber-900 hover:bg-amber-100 inline-flex items-center', TAP_MD)}>
                {u.label} · {u.earlyAwol}
              </Link>
            ))}
          </p>
        )}
      </div>

      <Awol90Table rows={d.guards} />

      <div className="space-y-0.5 text-xs text-gray-400">
        <p>
          Counts are permanent AWOLs whose closing stint lasted under {EARLY_EXIT_DAYS} days — the KPIs, timing
          chart, site/client charts and table share the exact rows behind the AWOL bar on the Experience
          page&rsquo;s &ldquo;Early exits by reason&rdquo; panel (one exit per guard, the latest). The hire-month
          chart instead attributes per hiring stint, so a guard rehired within the year can appear there and not
          here. Exits with no recorded stint start can&rsquo;t be placed in a tenure bucket and are excluded from
          every early figure{k.undated > 0 ? ` (currently ${k.undated})` : ''}; the May-2026 bulk-close placeholder
          exits never reach this page, and none of them are AWOLs, so the backfill artifact does not distort these
          counts.
        </p>
        <p>
          &ldquo;Early AWOLs per new hire&rdquo; is an approximate burn rate: AWOLs count by exit date at the
          CLOSING site, hires by start date at the HIRE site, over the same 12 months — the populations overlap
          but don&rsquo;t coincide, and a tiny site can read over 100%. The hire-month chart is the exact cohort
          view. Bar drill-throughs list exits scoped to that one site, which in rare rehired-across-sites cases
          can run a row higher than the bar counted here.
        </p>
      </div>
    </div>
  )
}
