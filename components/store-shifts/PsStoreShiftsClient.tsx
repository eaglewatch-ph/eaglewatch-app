'use client'
// Planet Sports Dashboard body: To fix, today's tiles and staffing requirement, Brand × Area, By area, the trend and the
// way to Territories, where the SA list and the store list live. On paper it adds the SA workload table and every store.
import { useMemo, Suspense } from 'react'
import Link from 'next/link'
import { Building2, Store, Clock, Users, AlertTriangle, Grid3x3 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { StatTile } from '@/components/reports/StatTile'
import { HealthBarChart, type BarSeries } from '@/components/dashboard/charts/HealthBarChart'
import { PS_BASIS_LABEL } from '@/lib/sa-territories/stores-csv'
import { PLANET_SPORTS_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import { territoriesHref } from '@/lib/sa-territories/dashboard-links'
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { windowCoverage } from '@/lib/store-shifts/window-coverage'
import { buildPsAreaRows } from '@/lib/store-shifts/region-overview'
import type { StoreRollup, DqItem, ManpowerAgg } from '@/lib/store-shifts/manpower-rollup'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import { describeAuthAsOf, authDateLabel, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import { AUTH_LABELS, closedStoresNote, manHoursHint, relieversHint, temporaryNote } from '@/lib/store-shifts/auth-labels'
import { buildSaWorkload, type StoreShiftCounts } from '@/lib/store-shifts/sa-workload'
import { missingTimeSites } from '@/lib/store-shifts/to-fix'
import ToFixPanel from './ToFixPanel'
import { usePrintableReport } from './DashboardHeading'
import WindowCoverageNote from './WindowCoverageNote'
import PsAreaTable from './PsAreaTable'
import { DRILL_LINK, TerritoriesPanel, ToFixSaNames } from './DashboardSections'
import PrintOnlyHeader from '@/components/print/PrintOnlyHeader'
import StorePrintTable from '@/components/reports/StorePrintTable'
import { psStoreFlags } from '@/lib/store-shifts/store-print-text'
import { buildTrendDays, tileTrend, type TrendMetric } from '@/lib/store-shifts/trend-series'
import { formatRangeLabel } from '@/lib/store-shifts/date-range'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'
import { SectionCard } from './SectionCard'
import { DateRangeBar } from './DateRangeBar'
import { AuthAsOfBar } from './AuthAsOfBar'
import { ShiftTrendCard, type TrendViewDef } from './ShiftTrendCard'
import { SaWorkloadTable } from './SaWorkloadTable'
import type { DqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'
import { manhourDeviationLinker } from '@/lib/store-shifts/manhour-deviation-href'
import DqIdofSavedToast from '@/components/reports/dq-fix/DqIdofSavedToast'

const BASE = '/dashboard/reports/securityassistant/planet-sports'
// The printed store list's columns (guard and phone included).
const PRINT_COLUMNS = [
  { id: 'store', label: 'Store' },
  { id: 'brand', label: 'Brand' },
  { id: 'area', label: 'Area' },
  { id: 'sa', label: 'SA' },
  { id: 'city', label: 'City' },
  { id: 'guard', label: 'Guard' },
  { id: 'authorized', label: AUTH_LABELS.authorizedHeadcount, align: 'right' as const },
  { id: 'basis', label: 'Basis' },
  { id: 'relievers', label: 'Relievers', align: 'right' as const },
  { id: 'coverage', label: 'Coverage', align: 'right' as const },
  { id: 'flags', label: 'Flags' },
]

/** integer, else up to 2dp */
function fmt1(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '')
}

// PS is day-only; brand/area matrix uses chart tones (spec §4.2). Full hsl() strings —
// a bare var(--chart-N) renders black in Recharts. The bar series is derived from
// matrix.areas at render time so it always covers every column the table shows
// (incl. an out-of-config 'Other' region); this palette cycles if a client ever
// has more areas than tones.
const AREA_COLORS = [
  'hsl(var(--chart-1))', 'hsl(var(--chart-2))', 'hsl(var(--chart-3))',
  'hsl(var(--chart-4))', 'hsl(var(--chart-5))',
]

// Day-only client: no day/night split. "Authorized guards" history starts the
// day the nightly job began stamping auth_posts (hence authHistory).
const PS_TREND_VIEWS: TrendViewDef[] = [
  { key: 'posts', label: 'Store-shifts', integer: true, series: [{ metric: 'totalPosts', label: 'Store-shifts', color: 'hsl(var(--chart-1))' }] },
  { key: 'auth', label: 'Authorized guards', integer: true, authHistory: true, series: [{ metric: 'authPosts', label: 'Authorized guards', color: 'hsl(var(--chart-3))' }] },
  { key: 'manHours', label: 'Man-hours', integer: true, series: [
    { metric: 'authManHours', label: 'Authorized man-hours', color: 'hsl(var(--chart-2))' },
    { metric: 'manHours', label: 'Scheduled man-hours (windowed sites)', color: 'hsl(var(--chart-1))' },
  ] },
  { key: 'relievers', label: 'Relievers', integer: false, series: [{ metric: 'netRelievers', label: 'Net relievers (guards)', color: 'hsl(var(--chart-4))' }] },
  { key: 'vacancies', label: 'Vacancies', integer: true, vacancyHistory: true, series: [{ metric: 'vacancies', label: 'Vacant posts', color: 'hsl(var(--chart-5))' }] },
  { key: 'dq', label: 'Data quality', integer: true, series: [{ metric: 'dqCount', label: 'Data-quality items', color: 'hsl(var(--chart-5))' }] },
]

// Brand monogram: initials in a stable, brand-derived colour tone. No external
// logo assets (CSP-safe), so we render initials — a lightweight visual anchor per
// brand row in the matrix.
const MONO_TONES = [
  'bg-rose-100 text-rose-700', 'bg-amber-100 text-amber-700', 'bg-emerald-100 text-emerald-700',
  'bg-sky-100 text-sky-700', 'bg-violet-100 text-violet-700', 'bg-slate-200 text-slate-700',
  'bg-teal-100 text-teal-700', 'bg-orange-100 text-orange-700',
]
function brandInitials(brand: string): string {
  const words = brand.replace(/&/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return (words[0][0] + words[1][0]).toUpperCase()
}
function brandTone(brand: string): string {
  let h = 0
  for (let i = 0; i < brand.length; i++) h = (h * 31 + brand.charCodeAt(i)) >>> 0
  return MONO_TONES[h % MONO_TONES.length]
}

export default function PsStoreShiftsClient({
  stores, dq, agg, matrix, authMatrix, auth, authAdjusted, kpis, trend, shiftCounts, canEditMasterLists, canViewEmployees,
  canEditClients, canViewDetachments, fixContext, phonesUnavailable = false,
}: {
  stores: StoreRollup[]
  dq: DqItem[]
  /** TODAY — KPIs, staffing gap, DQ, scheduled man-hours, roster. */
  agg: ManpowerAgg
  /** TODAY's Brand × Area (KPI tile, staffing gap, filter options). */
  matrix: BrandMatrix
  /** Brand × Area as of the Dashboard's "authorized as of" date (== matrix when that is today). */
  authMatrix: BrandMatrix
  /** The IDOF-authorized figures as of that date — man-hours, relievers, the Authorized column. */
  auth: AuthAsOfView
  /** the requested ?asof was invalid / in the future and the server fell back to today */
  authAdjusted: boolean
  kpis: { distinctStores: number }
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
  // Authorized man-hours (IDOF headcount today × hours) is the meaningful figure for a
  // fallback-basis client — scheduled/window man-hours only reflects the ~6 windowed sites.
  const authManCombined = agg.authManHours.find((m) => m.region === 'Combined')?.cell.total ?? 0
  // "as of Sep 1, 2026" / "as of today (Oct 6, 2026)" — every IDOF table states its date; Scheduled columns say "(today)"
  // whenever the two dates differ.
  const asOfText = describeAuthAsOf(auth)
  const tempNote = temporaryNote(auth.temporary)
  const closedNote = auth.isToday ? null : closedStoresNote(auth.closedSince, auth.undatedClosed, auth.closedPeriod)

  // Reliever-shortfall headline (spec §2 insight). Required roster strength =
  // regular guards to man the posts (authorized guard-days) + net required relievers
  // (daily authorized ÷ work-rest ratio, per store). Deployed = filled roster slots.
  // gap > 0 → short, < 0 → surplus.
  const regularRequired = matrix.grandTotal
  const relieversRequired = agg.relieverTotal
  const totalRequired = regularRequired + relieversRequired
  // every occupied roster slot (reliever included): agg.slotsFilled counts line posts only
  const deployed = stores.reduce((n, s) => n + s.guards.length, 0)
  const staffingGap = Math.round(totalRequired - deployed)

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

  const mhd = useMemo(() => manhourDeviationLinker('planet-sports', trend.range), [trend.range])
  const period = { from: trend.range.from, to: trend.range.to }
  const territories = territoriesHref(PLANET_SPORTS_TERRITORY_CLIENT, {}, period)
  // The links open today's stores: a cell only the as-of table has gets none (Territories reads an unknown filter as "All").
  const hasStore = (area: string, brand: string) => stores.some((s) => s.region === area && (s.brand ?? 'Other') === brand)
  const cellHref = (area: string, brand: string) =>
    territoriesHref(PLANET_SPORTS_TERRITORY_CLIENT, { region: { kind: 'value', value: area }, brand }, period)
  // Which stores lack a usable duty window (the coverage note).
  const coverage = useMemo(() => windowCoverage(stores, dq, PS_CONFIG), [stores, dq])
  const saWorkload = useMemo(() => buildSaWorkload(stores, dq, shiftCounts), [stores, dq, shiftCounts])
  const printRows = useMemo(() => [...stores].sort((a, b) => a.name.localeCompare(b.name)), [stores])
  // The printed Authorized figure is TODAY's headcount, so off-today its header says so.
  const printColumns = useMemo(
    () => PRINT_COLUMNS.map((c) => (c.id === 'authorized' && !auth.isToday ? { ...c, label: `${c.label} (today)` } : c)),
    [auth.isToday],
  )
  const areaRows = useMemo(() => buildPsAreaRows({ stores, agg, auth, config: PS_CONFIG }), [stores, agg, auth])
  const combinedDays = useMemo(() => buildTrendDays(trend.points, trend.live, trend.range, 'Combined'), [trend])
  const tile = (metric: TrendMetric) => tileTrend(combinedDays, metric, trend.range, trend.today)

  return (
    <div className="print-root space-y-6 p-4 md:p-6 print:p-0">
      <Suspense fallback={null}>
        <DqIdofSavedToast storeNames={storeNames} />
      </Suspense>
      <PrintOnlyHeader
        title="Planet Sports Stores — Shift Count"
        meta={[
          `Trend range: ${formatRangeLabel(trend.range.from, trend.range.to)} · Roster as of ${formatRangeLabel(trend.today, trend.today)}`,
          `IDOF authorization ${asOfText}`,
          `All ${stores.length} stores · no filters`,
        ]}
      />

      <ToFixPanel
        dq={dq} fixContext={fixContext} dayOnly={PS_CONFIG.dayOnly} clientKey="ps"
        scheduledHours={agg.manHoursTotal} authorizedHours={agg.authManHoursTotal}
        canEditMasterLists={canEditMasterLists} canEditClients={canEditClients} canViewDetachments={canViewDetachments}
        manpowerHref={`${BASE}/manpower`} manhourHref={(d) => mhd({ det: d.detId, shift: d.shift })}
        renderSa={(refs, onFilter) => <ToFixSaNames refs={refs} onFilter={onFilter} canViewEmployees={canViewEmployees} />}
      />

      {/* KPI strip — day-only, no Night tile (spec §5). "Authorized posts" is authorized
          GUARDS (authPosts; history from the day the nightly job began stamping it);
          "Manned posts" is not snapshotted, so it carries no spark/note. */}
      <section className="space-y-2">
      <h2 className="text-base font-semibold">Today</h2>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <div title={AUTH_LABELS.headcountTip} className="contents">
          <StatTile icon={Building2} label="Authorized posts" value={matrix.grandTotal} sub="permanent IDOF · guards / weekday" {...tile('authPosts')} />
        </div>
        <StatTile icon={Store} label="Stores" value={kpis.distinctStores} sub={`with a post · of ${stores.length}`} {...tile('distinctStores')} />
        <StatTile
          icon={Users} label="Manned posts" value={agg.slotsTotal - agg.vacancies}
          sub={`of ${agg.slotsTotal} required`}
          tone={agg.vacancies > 0 ? 'amber' : 'green'}
        />
        <StatTile icon={Clock} label="Man-hours / day" value={Math.round(authManCombined).toLocaleString('en-PH')} sub="authorized" tone="blue" {...tile('authManHours')} />
        <StatTile icon={Users} label="Net relievers" value={fmt1(agg.relieverTotal)} sub="required" tone="amber" {...tile('netRelievers')} />
        <StatTile
          icon={AlertTriangle} label="Unfilled posts (roster)" value={agg.vacancies}
          sub={`${agg.slotsTotal - agg.vacancies}/${agg.slotsTotal} posts filled`}
          tone={agg.vacancies > 0 ? 'red' : 'green'}
          {...tile('vacancies')}
          footer={<Link href={territories} className={`${DRILL_LINK} text-xs print:hidden`}>See them on Territories</Link>}
        />
      </div>

      </section>

      {/* Reliever-shortfall headline — the "N guards short" insight (spec §2) */}
      <div className={`flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border p-3 text-sm ${staffingGap > 0 ? 'border-red-200 bg-red-50/60' : 'border-emerald-200 bg-emerald-50/60'}`}>
        <span className="flex items-center gap-2 font-semibold text-gray-900">
          <Users className="h-4 w-4 text-gray-500" />
          Staffing requirement
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5 text-gray-600">
          <span className="font-medium tabular-nums text-gray-900">{regularRequired}</span> posts
          <span className="text-gray-400">+</span>
          <span className="font-medium tabular-nums text-gray-900">{fmt1(relieversRequired)}</span> relievers
          <span className="text-gray-400">=</span>
          <span className="font-semibold tabular-nums text-gray-900">{Math.round(totalRequired)}</span> required
          <span className="text-gray-400">·</span>
          <span className="font-medium tabular-nums text-gray-900">{deployed}</span> deployed
        </span>
        <span className={`ml-auto rounded-md px-2 py-0.5 font-semibold ${staffingGap > 0 ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
          {staffingGap > 0 ? `${staffingGap} short` : staffingGap < 0 ? `${-staffingGap} surplus` : 'Fully covered'}
        </span>
        <p className="w-full text-xs text-gray-400">
          Relievers = daily authorized regular (permanent) ÷ work-rest ratio (per store); deployed = filled roster slots.
        </p>
      </div>

      <AuthAsOfBar asOf={auth.asOf} isToday={auth.isToday} today={trend.today} rangeTo={trend.range.to} adjusted={authAdjusted}
        closedSince={auth.closedSince} undatedClosed={auth.undatedClosed} closedPeriod={auth.closedPeriod}
        dataCompletenessHref={canViewDetachments ? DATA_COMPLETENESS_HREF : null}
      />

      {/* Brand × Area matrix (spec §3/§5). Cells = authorized posts as of the chosen date. A cell opens those (live, today's)
          stores on Territories. */}
      <SectionCard
        icon={Grid3x3}
        title="Brand × Area"
        hint={`Authorized posts ${asOfText} per brand and area. A cell opens those stores on Territories.`}
      >
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="bg-indigo-700 text-white">
                <th className="px-3 py-2 text-left font-semibold">Brand</th>
                {authMatrix.areas.map((a) => (
                  <th key={a} className="px-3 py-2 text-right font-semibold">{a}</th>
                ))}
                <th className="px-3 py-2 text-right font-semibold">Total</th>
                <th className="px-3 py-2 text-right font-semibold">{auth.isToday ? 'Sites' : `Sites on ${authDateLabel(auth.asOf)}`}</th>
              </tr>
            </thead>
            <tbody>
              {authMatrix.rows.map((r) => (
                <tr key={r.brand} className="border-b last:border-0 hover:bg-gray-50/60">
                  <td className="px-3 py-1.5 font-medium text-gray-900">
                    <span className="flex items-center gap-2">
                      <span aria-hidden="true" className={`grid size-6 shrink-0 place-items-center rounded text-[10px] font-bold ${brandTone(r.brand)}`}>
                        {brandInitials(r.brand)}
                      </span>
                      {r.brand}
                    </span>
                  </td>
                  {authMatrix.areas.map((a) => {
                    const n = r.cells[a] ?? 0
                    return (
                      <td key={a} className="px-3 py-1.5 text-right tabular-nums">
                        {n === 0 ? (
                          '—'
                        ) : !hasStore(a, r.brand) ? (
                          n
                        ) : (
                          <Link href={cellHref(a, r.brand)} aria-label={`Open ${r.brand} in ${a} on Territories`} className={`${DRILL_LINK} justify-end`}>
                            {n}
                          </Link>
                        )}
                      </td>
                    )
                  })}
                  <td className="px-3 py-1.5 text-right font-semibold tabular-nums">{r.total}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-gray-500">{r.siteCount}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 bg-gray-50 font-semibold">
                <td className="px-3 py-2">All brands</td>
                {authMatrix.areas.map((a) => (
                  <td key={a} className="px-3 py-2 text-right tabular-nums">{authMatrix.areaTotals[a] ?? 0}</td>
                ))}
                <td className="px-3 py-2 text-right tabular-nums">{authMatrix.grandTotal}</td>
                <td className="px-3 py-2 text-right tabular-nums text-gray-500">{authMatrix.totalSites}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div className="mt-4">
          <HealthBarChart
            rows={authMatrix.rows.map((r) => ({ label: r.brand, ...r.cells }))}
            xKey="label"
            series={authMatrix.areas.map((a, i): BarSeries => ({ dataKey: a, label: a, color: AREA_COLORS[i % AREA_COLORS.length] }))}
            stacked
            // Sideways bars, one row per brand: upright, the chart skipped names that did not fit side by side.
            layout="vertical"
            categoryWidth={150}
            // 28px a row, plus 120 for the number axis and a legend that wraps to 3 lines on a phone: with less, names are skipped again.
            height={120 + Math.max(3, authMatrix.rows.length) * 28}
          />
        </div>
        <p className="mt-2 text-xs text-gray-400">
          Cells count permanent IDOF headcount {asOfText}; a store may contribute more than one.
          Rows are ordered by number of sites.
          {closedNote && <span className="mt-1 block">{closedNote}</span>}
        </p>
      </SectionCard>

      <PsAreaTable rows={areaRows} isToday={auth.isToday} asOfText={asOfText}>
        {auth.relieverByRatio.length > 0 ? (
          <div className="flex flex-wrap gap-2 px-4 pt-3">
            {auth.relieverByRatio.map((rb) => (
              <Badge key={rb.ratio} variant="outline" className="text-xs">
                {rb.ratio}: {rb.stores} sites → {fmt1(rb.reliever)} relievers
              </Badge>
            ))}
          </div>
        ) : null}
        <div className="space-y-1 px-4 py-3 text-xs text-muted-foreground">
          {tempNote && <p>{tempNote}</p>}
          <p>{manHoursHint(auth.asOf)}</p>
          <p>{relieversHint(asOfText)}</p>
        </div>
        <WindowCoverageNote
          coverage={coverage} isToday={auth.isToday} canEdit={canEditMasterLists} canFill={canEditMasterLists && !!fixContext}
          sites={missingSites} dayOnly={PS_CONFIG.dayOnly}
          storesHref={territoriesHref(PLANET_SPORTS_TERRITORY_CLIENT, { noWindowOnly: true }, period)}
          clientKey="ps"
          className="px-4 pb-3"
        />
      </PsAreaTable>

      <DateRangeBar from={trend.range.from} to={trend.range.to} today={trend.today} earliest={trend.earliest} adjusted={trend.adjusted} clampedToEarliest={trend.clampedToEarliest} />
      <ShiftTrendCard trend={trend} views={PS_TREND_VIEWS} regionOrder={PS_CONFIG.regions} combinedLabel="All areas" />

      <TerritoriesPanel href={territories} />

      <SaWorkloadTable rows={saWorkload} manHours="auth" showNight={false} />
      <StorePrintTable phonesUnavailable={phonesUnavailable} rows={printRows} columns={printColumns} options={{ fmtNum: fmt1, flags: psStoreFlags, basisLabel: (b) => PS_BASIS_LABEL[b] }} />
    </div>
  )
}
