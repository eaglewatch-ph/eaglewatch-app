'use client'
// McDonald's Dashboard body: To fix, today's tiles, By region, the trend and the way to Territories, where the SA list
// and the store list live. On paper it adds the SA workload table and every store.
import { useMemo, Suspense } from 'react'
import Link from 'next/link'
import { AlertTriangle, Building2, Clock, Moon, Store, Sun, Users } from 'lucide-react'
import type { StoreRollup, DqItem, ManpowerAgg } from '@/lib/store-shifts/manpower-rollup'
import { MCDO_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import { territoriesHref } from '@/lib/sa-territories/dashboard-links'
import { Badge } from '@/components/ui/badge'
import { StatTile } from '@/components/reports/StatTile'
import { buildSaWorkload, type StoreShiftCounts } from '@/lib/store-shifts/sa-workload'
import { MCDO_CONFIG } from '@/lib/store-shifts/clients'
import { windowCoverage } from '@/lib/store-shifts/window-coverage'
import { buildMcdoRegionRows } from '@/lib/store-shifts/region-overview'
import { missingTimeSites } from '@/lib/store-shifts/to-fix'
import ToFixPanel from './ToFixPanel'
import { usePrintableReport } from './DashboardHeading'
import WindowCoverageNote from './WindowCoverageNote'
import McdoRegionTable from './McdoRegionTable'
import { DRILL_LINK, TerritoriesPanel, ToFixSaNames } from './DashboardSections'
import PrintOnlyHeader from '@/components/print/PrintOnlyHeader'
import StorePrintTable from '@/components/reports/StorePrintTable'
import { mcdoStoreFlags } from '@/lib/store-shifts/store-print-text'
import { buildTrendDays, tileTrend, type TrendMetric } from '@/lib/store-shifts/trend-series'
import { formatRangeLabel } from '@/lib/store-shifts/date-range'
import { describeAuthAsOf, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import { idofPostsWeekLabel, manHoursHint, relieversHint, temporaryNote } from '@/lib/store-shifts/auth-labels'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'
import { DateRangeBar } from './DateRangeBar'
import { AuthAsOfBar } from './AuthAsOfBar'
import { ShiftTrendCard, type TrendViewDef } from './ShiftTrendCard'
import { SaWorkloadTable } from './SaWorkloadTable'
import type { DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'
import { manhourDeviationLinker } from '@/lib/store-shifts/manhour-deviation-href'
import DqIdofSavedToast from '@/components/reports/dq-fix/DqIdofSavedToast'

export interface SummaryCell { hours: number; day: number; night: number }
export interface SummaryRegion {
  region: string
  totalPosts: number
  cells: SummaryCell[]
}
export interface SummaryView {
  clientName: string
  hoursPresent: number[]
  totalPosts: number
  distinctStores: number
  dayPosts: number
  nightPosts: number
  regions: SummaryRegion[]
}

const BASE = '/dashboard/reports/securityassistant/mcdonalds'
// The printed store list's columns.
const PRINT_COLUMNS = [
  { id: 'store', label: 'Store' },
  { id: 'region', label: 'Region' },
  { id: 'sa', label: 'SA' },
  { id: 'day', label: 'Day' },
  { id: 'night', label: 'Night' },
  { id: 'relievers', label: 'Relievers', align: 'right' as const },
  { id: 'coverage', label: 'Coverage', align: 'center' as const },
  { id: 'flags', label: 'Flags' },
]
const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''))

const MCDO_TREND_VIEWS: TrendViewDef[] = [
  { key: 'posts', label: 'Store-shifts', integer: true, series: [
    { metric: 'totalPosts', label: 'Store-shifts (total)', color: 'hsl(var(--chart-3))' },
    { metric: 'dayPosts', label: 'Day store-shifts', color: 'hsl(var(--chart-1))' },
    { metric: 'nightPosts', label: 'Night store-shifts', color: 'hsl(var(--chart-2))' },
  ] },
  { key: 'manHours', label: 'Man-hours', integer: true, series: [
    { metric: 'manHours', label: 'Scheduled man-hours', color: 'hsl(var(--chart-1))' },
    { metric: 'authManHours', label: 'Authorized man-hours', color: 'hsl(var(--chart-2))' },
  ] },
  { key: 'auth', label: 'Authorized guards', integer: true, authHistory: true, series: [
    { metric: 'authPosts', label: 'Authorized guards (total)', color: 'hsl(var(--chart-3))' },
    { metric: 'authDayPosts', label: 'Authorized day guards', color: 'hsl(var(--chart-1))' },
    { metric: 'authNightPosts', label: 'Authorized night guards', color: 'hsl(var(--chart-2))' },
  ] },
  { key: 'relievers', label: 'Relievers', integer: false, series: [{ metric: 'netRelievers', label: 'Net relievers (guards)', color: 'hsl(var(--chart-4))' }] },
  { key: 'vacancies', label: 'Vacancies', integer: true, vacancyHistory: true, series: [{ metric: 'vacancies', label: 'Vacant posts', color: 'hsl(var(--chart-5))' }] },
  { key: 'dq', label: 'Data quality', integer: true, series: [{ metric: 'dqCount', label: 'Data-quality items', color: 'hsl(var(--chart-5))' }] },
]

export default function StoreShiftsClient({
  summary,
  stores,
  dq,
  agg,
  auth,
  authAdjusted,
  trend,
  shiftCounts,
  canEditMasterLists,
  canViewEmployees,
  canEditClients,
  canViewDetachments,
  fixContext,
  phonesUnavailable = false,
}: {
  summary: SummaryView
  stores: StoreRollup[]
  dq: DqItem[]
  /** TODAY — KPIs, staffing, DQ, scheduled man-hours. */
  agg: ManpowerAgg
  /** The IDOF-authorized figures as of the Dashboard's "authorized as of" date (today's when no date is chosen). */
  auth: AuthAsOfView
  /** the requested ?asof was invalid / in the future and the server fell back to today */
  authAdjusted: boolean
  trend: DashboardTrend
  shiftCounts: StoreShiftCounts
  canEditMasterLists: boolean
  /** Gates the SA-name → employee-profile link. That page's layout gates on
   *  requireAdminSection('human-resources'); a non-admin SA must never see a
   *  link that would bounce them there. */
  canViewEmployees: boolean
  /** Fix buttons: `clients` edit right — terminate / IDOF options. */
  canEditClients: boolean
  /** `clients` VIEW right — the store-name link to the detachment page. */
  canViewDetachments: boolean
  /** The guard-phone read failed: the guards list says so instead of silently showing no phones. */
  phonesUnavailable?: boolean
  /** Server-loaded fix suggestions; null for viewers with no edit right or no DQ items. */
  fixContext: DqFixContext | null
}) {
  usePrintableReport()
  const mhd = useMemo(() => manhourDeviationLinker('mcdonalds', trend.range), [trend.range])
  const period = { from: trend.range.from, to: trend.range.to }
  // Which stores lack a usable duty window (the coverage note).
  const coverage = useMemo(() => windowCoverage(stores, dq, MCDO_CONFIG), [stores, dq])
  const saWorkload = useMemo(() => buildSaWorkload(stores, dq, shiftCounts), [stores, dq, shiftCounts])
  const printRows = useMemo(() => [...stores].sort((a, b) => a.name.localeCompare(b.name)), [stores])
  const regionRows = useMemo(
    () => buildMcdoRegionRows({ summary, stores, agg, auth, config: MCDO_CONFIG }),
    [summary, stores, agg, auth],
  )

  // Sites for the coverage note's fill dialog, with the server's sound-off suggestions. Memoized: the dialog keys on its content.
  const missingSites = useMemo(() => missingTimeSites(dq, fixContext?.backfill), [dq, fixContext])

  // detId → store name for the "IDOF saved" toast. Built from `stores` first (the
  // store the admin just fixed has usually dropped OUT of the DQ list by the time
  // the redirect lands), with DQ items as a backstop.
  const storeNames = useMemo(() => {
    const m: Record<string, string> = {}
    for (const d of dq) m[d.detId] = d.store
    for (const s of stores) m[s.id] = s.name
    return m
  }, [dq, stores])

  const manCombined = agg.manHours.find((m) => m.region === 'Combined')!.cell
  const asOfText = describeAuthAsOf(auth)
  const tempNote = temporaryNote(auth.temporary)
  const combinedDays = useMemo(() => buildTrendDays(trend.points, trend.live, trend.range, 'Combined'), [trend])
  const tile = (metric: TrendMetric) => tileTrend(combinedDays, metric, trend.range, trend.today)
  const territories = territoriesHref(MCDO_TERRITORY_CLIENT, {}, period)

  return (
    <div className="print-root space-y-6 p-4 md:p-6 print:p-0">
      <Suspense fallback={null}>
        <DqIdofSavedToast storeNames={storeNames} />
      </Suspense>
      <PrintOnlyHeader
        title="McDonald's Stores — Shift Count"
        meta={[
          `Trend range: ${formatRangeLabel(trend.range.from, trend.range.to)} · Roster as of ${formatRangeLabel(trend.today, trend.today)}`,
          `IDOF authorization ${asOfText}`,
          `All ${stores.length} stores · no filters`,
        ]}
      />

      <ToFixPanel
        dq={dq} fixContext={fixContext} dayOnly={MCDO_CONFIG.dayOnly} clientKey="mcdo"
        scheduledHours={agg.manHoursTotal} authorizedHours={agg.authManHoursTotal}
        canEditMasterLists={canEditMasterLists} canEditClients={canEditClients} canViewDetachments={canViewDetachments}
        manpowerHref={`${BASE}/manpower`} manhourHref={(d) => mhd({ det: d.detId, shift: d.shift })}
        renderSa={(refs, onFilter) => <ToFixSaNames refs={refs} onFilter={onFilter} canViewEmployees={canViewEmployees} />}
      />

      <section className="space-y-2">
        <h2 className="text-base font-semibold">Today</h2>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
          <StatTile icon={Building2} label="Total posts" value={summary.totalPosts} sub="day + night" {...tile('totalPosts')} />
          <StatTile icon={Store} label="Distinct stores" value={summary.distinctStores} sub={`with a post · of ${stores.length}`} {...tile('distinctStores')} />
          <StatTile icon={Sun} label="Day posts" value={summary.dayPosts} tone="amber" {...tile('dayPosts')} />
          <StatTile icon={Moon} label="Night posts" value={summary.nightPosts} tone="blue" {...tile('nightPosts')} />
          <StatTile icon={Clock} label="Man-hours / day" value={manCombined.total.toLocaleString('en-PH')} sub="scheduled" tone="blue" {...tile('manHours')} />
          <StatTile icon={Users} label="Net relievers" value={fmt1(agg.relieverTotal)} sub="required" tone="amber" {...tile('netRelievers')} />
          <StatTile
            icon={AlertTriangle} label="Unfilled posts (roster)" value={agg.vacancies} sub={`${agg.slotsTotal - agg.vacancies}/${agg.slotsTotal} posts filled`}
            tone={agg.vacancies > 0 ? 'red' : 'green'} {...tile('vacancies')}
            footer={<Link href={territories} className={`${DRILL_LINK} text-xs print:hidden`}>See them on Territories</Link>}
          />
        </div>
      </section>

      <McdoRegionTable
        rows={regionRows} asOf={auth.asOf} isToday={auth.isToday} period={period}
        controls={
          <AuthAsOfBar asOf={auth.asOf} isToday={auth.isToday} today={trend.today} rangeTo={trend.range.to} adjusted={authAdjusted}
            closedSince={auth.closedSince} undatedClosed={auth.undatedClosed} closedPeriod={auth.closedPeriod}
            dataCompletenessHref={canViewDetachments ? DATA_COMPLETENESS_HREF : null}
          />
        }
      >
        <div className="flex flex-wrap gap-2 px-4 pt-3">
          {auth.relieverByRatio.map((r) => (
            <Badge key={r.ratio} variant="secondary" className="font-normal">
              {r.ratio} · {r.stores} store{r.stores === 1 ? '' : 's'} · {fmt1(r.reliever)} relievers
            </Badge>
          ))}
        </div>
        <div className="space-y-1 px-4 py-3 text-xs text-muted-foreground">
          {tempNote && <p>{tempNote}</p>}
          <p>{manHoursHint(auth.asOf)}</p>
          <p>{relieversHint(asOfText)}</p>
          <p>
            {auth.isToday
              ? `Authorized posts: ${idofPostsWeekLabel(auth.asOf)} = a net-positive IDOF post on any day that week (the contractual source). A gap is a schedule↔contract drift to reconcile.`
              : `Authorized posts: ${idofPostsWeekLabel(auth.asOf)}. A difference here compares two dates and is not a drift to fix.`}
          </p>
          <p>
            Distinct stores ({summary.distinctStores}) differ from total posts ({summary.totalPosts}): a store with both a
            day &amp; night post is counted twice.
          </p>
          <p>
            For billed-vs-worked hours per period, see the{' '}
            <Link href={mhd()} className="text-link underline">Manhour Deviation</Link> tab.
          </p>
        </div>
        <WindowCoverageNote
          coverage={coverage} isToday={auth.isToday} canEdit={canEditMasterLists} canFill={canEditMasterLists && !!fixContext}
          sites={missingSites} dayOnly={MCDO_CONFIG.dayOnly}
          storesHref={territoriesHref(MCDO_TERRITORY_CLIENT, { noWindowOnly: true }, period)}
          clientKey="mcdo"
          className="px-4 pb-3"
        />
      </McdoRegionTable>

      <DateRangeBar from={trend.range.from} to={trend.range.to} today={trend.today} earliest={trend.earliest} adjusted={trend.adjusted} clampedToEarliest={trend.clampedToEarliest} />
      <ShiftTrendCard trend={trend} views={MCDO_TREND_VIEWS} regionOrder={MCDO_CONFIG.regions} regionLabel={MCDO_CONFIG.regionLabel} />

      <TerritoriesPanel href={territories} />

      <SaWorkloadTable rows={saWorkload} manHours="sched" showNight />
      <StorePrintTable phonesUnavailable={phonesUnavailable} rows={printRows} columns={PRINT_COLUMNS} options={{ fmtNum: fmt1, flags: mcdoStoreFlags }} />
    </div>
  )
}
