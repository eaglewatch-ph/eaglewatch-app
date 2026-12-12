'use client'

import { useMemo, useRef, useState, useCallback, useEffect, Fragment, Suspense, type MouseEvent as ReactMouseEvent } from 'react'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import Link from 'next/link'
import {
  AlertTriangle, ArrowUpRight, Building2, ChevronDown, ChevronRight, ChevronUp,
  Clock, Download, FileDown, Filter, GitCompareArrows, Layers, Moon, Printer, Search, Store, Sun,
  TriangleAlert, Users,
} from 'lucide-react'
import type { StoreRollup, DqItem, ManpowerAgg, DqKind } from '@/lib/store-shifts/manpower-rollup'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'
import { toCsv } from '@/lib/csv'
import {
  DEFAULT_STORE_FILTERS,
  applyStoreFilters,
  parseStoreFilters,
  filterStores,
  sortStores,
  hasActiveFilters as computeHasActiveFilters,
  describeStoreFilters,
  STORE_FILTER_KEYS,
  type StoreListFilters,
  type SortKey,
} from '@/lib/store-shifts/store-filters'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatTile } from '@/components/reports/StatTile'
import { HealthBarChart, type BarSeries } from '@/components/dashboard/charts/HealthBarChart'
import { buildRegionCompareRows } from '@/lib/store-shifts/region-compare'
import { buildRegionSubRows, buildRegionManHourSubRows } from '@/lib/store-shifts/region-subrows'
import { buildIdofMatrixRows } from '@/lib/store-shifts/idof-matrix'
import { buildSaWorkload, buildSaDrillDown, type StoreShiftCounts } from '@/lib/store-shifts/sa-workload'
import { MCDO_CONFIG } from '@/lib/store-shifts/clients'
import { windowCoverage } from '@/lib/store-shifts/window-coverage'
import { mergeManHourRows } from '@/lib/store-shifts/man-hour-rows'
import BackfillWindowsDialog, { fillableSites } from '@/components/reports/BackfillWindowsDialog'
import AskSasButton from '@/components/store-shifts/AskSasButton'
import { distinctStores, partitionAskSaTargets } from '@/lib/store-shifts/backfill-dialog-model'
import WindowCoverageNote from './WindowCoverageNote'
import ColumnControls, { type ColumnPrefs } from '@/components/admin/queue-page/ColumnControls'
import { applyColumnOrder } from '@/components/admin/queue-page/column-reorder'
import { densityPadY } from '@/lib/ui/density'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import MobileCard from '@/components/cards/MobileCard'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { TAP_SELECT_MD, TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import PrintOnlyHeader from '@/components/print/PrintOnlyHeader'
import StorePrintTable from '@/components/reports/StorePrintTable'
import { mcdoStoreFlags, PHONES_UNAVAILABLE_TEXT } from '@/lib/store-shifts/store-print-text'
import TablePagination from '@/components/tables/TablePagination'
import { paginate } from '@/lib/store-shifts/list-url-state'
import { buildTrendDays, tileTrend, type TrendMetric } from '@/lib/store-shifts/trend-series'
import { deltaText, deltaTone } from '@/lib/store-shifts/delta-cell'
import { AS_OF_PARAM, formatRangeLabel, formatShortDatePHT } from '@/lib/store-shifts/date-range'
import { describeAuthAsOf, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import { AUTH_LABELS, idofPostsOnLabel, idofPostsWeekLabel, manHoursHint, relieversHint, temporaryNote } from '@/lib/store-shifts/auth-labels'
import type { DashboardTrend } from '@/lib/store-shifts/load-dashboard-trend'
import { SectionCard } from './SectionCard'
import { useStoreListUrlState } from './useStoreListUrlState'
import { DateRangeBar } from './DateRangeBar'
import { AuthAsOfBar } from './AuthAsOfBar'
import { ShiftTrendCard, type TrendViewDef } from './ShiftTrendCard'
import { SaWorkloadTable } from './SaWorkloadTable'
import type { DqFixContext, BackfillSuggestion } from '@/lib/store-shifts/load-dq-fix-context'
import { dqFixKey } from '@/lib/store-shifts/dq-fix-suggest'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'
import { manhourDeviationLinker } from '@/lib/store-shifts/manhour-deviation-href'
import DqFixButton from '@/components/reports/dq-fix/DqFixButton'
import DqIssueRow from './DqIssueRow'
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
const SIBLINGS = [
  { label: 'ROG Chart', href: `${BASE}/stores` },
  { label: 'Manpower', href: `${BASE}/manpower` },
  { label: 'DMC', href: `${BASE}/dtr` },
  { label: 'Sound-off', href: `${BASE}/soundoff` },
  // The McDo inspection list moved under Sound-off & Inspection (#1292).
  { label: 'Inspection', href: INSPECTION_LIST_PATH.mcdo },
]

const REGION_STYLES: Record<string, string> = {
  NCR: 'bg-white',
  'Region 3': 'bg-rose-50/40',
  Combined: 'bg-amber-50/60',
}

const DQ_META: Record<DqKind, { label: string; color: string }> = {
  window_no_idof: { label: 'Scheduled but not authorized (IDOF)', color: 'border-amber-200 bg-amber-50 text-amber-700' },
  idof_no_window: { label: 'Authorized (IDOF) but not scheduled', color: 'border-red-200 bg-red-50 text-red-700' },
  hours_drift: { label: 'Window hours ≠ IDOF hours', color: 'border-orange-200 bg-orange-50 text-orange-700' },
  // night_idof_dayonly / nonstandard_hours are fallback-basis / day-only kinds — they never fire for McDonald's, but the
  // Record is exhaustive by type. no_idof DOES fire for McDonald's: a store running on its saved guard count has no IDOF entries (#2385).
  no_idof: { label: 'No IDOF entries', color: 'border-red-200 bg-red-50 text-red-700' },
  night_idof_dayonly: { label: 'Night IDOF on a day-only client', color: 'border-red-200 bg-red-50 text-red-700' },
  nonstandard_hours: { label: 'IDOF hours ≠ client standard', color: 'border-orange-200 bg-orange-50 text-orange-700' },
}

const MCDO_LIST_URL = { parse: parseStoreFilters, apply: applyStoreFilters, defaults: DEFAULT_STORE_FILTERS, filterKeys: STORE_FILTER_KEYS }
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

const REGION_BAR_SERIES: BarSeries[] = [
  { dataKey: 'ncr', label: 'NCR', color: 'hsl(var(--chart-1))' },
  { dataKey: 'region3', label: 'Region 3', color: 'hsl(var(--chart-2))' },
]

const REGION3_AREA_BAR_SERIES: BarSeries[] = [
  { dataKey: 'day', label: 'Day', color: 'hsl(var(--chart-1))' },
  { dataKey: 'night', label: 'Night', color: 'hsl(var(--chart-2))' },
]

const fmt1 = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''))
// TAP_SELECT_MD (h-11 md:h-9), not a min-height: WebKit ignores min-height on
// a native <select>, so a `min-h-[44px]` here would ship a 23px control to
// every iPhone. This toolbar is on-screen in the page's phone layout.
const selectClass =
  `${TAP_SELECT_MD} rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50`

function SortIcon({ active, dir }: { active: boolean; dir: 1 | -1 }) {
  if (!active) return <ChevronsMuted />
  return dir === 1 ? <ChevronUp className="ml-0.5 inline size-3.5 text-gray-500" /> : <ChevronDown className="ml-0.5 inline size-3.5 text-gray-500" />
}
function ChevronsMuted() {
  return <ChevronDown className="ml-0.5 inline size-3.5 text-gray-300" />
}

// Store-list column registry. 'store' is pinned first + non-hideable (it carries
// the expand chevron); the rest can be hidden/reordered via ColumnControls.
type StoreColId = 'store' | 'region' | 'sa' | 'day' | 'night' | 'relievers' | 'coverage' | 'flags'
const STORE_COLUMNS: Array<{ id: StoreColId; label: string; nonHideable?: boolean; sortKey?: SortKey; align: 'left' | 'right' | 'center' }> = [
  { id: 'store', label: 'Store', nonHideable: true, sortKey: 'name', align: 'left' },
  { id: 'region', label: 'Region', sortKey: 'region', align: 'left' },
  { id: 'sa', label: 'SA', sortKey: 'sa', align: 'left' },
  { id: 'day', label: 'Day', sortKey: 'day', align: 'left' },
  { id: 'night', label: 'Night', sortKey: 'night', align: 'left' },
  { id: 'relievers', label: 'Relievers', sortKey: 'reliever', align: 'right' },
  { id: 'coverage', label: 'Coverage', sortKey: 'coverage', align: 'center' },
  { id: 'flags', label: 'Flags', align: 'left' },
]
const COLS_STORAGE_KEY = 'queue-cols:mcdo-store-list'
const DENSITY_KEY = 'queue-density'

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
  // Store-list filters + page live in the URL (deep-linkable: ?sa=..., region
  // drills, matrix drills, ?page=) but the table renders off LOCAL state; the URL
  // is a SHALLOW mirror written by the shared hook (the server never reads these
  // keys, so no round-trip). `?from/?to` / `?asof` are server-read and owned by DateRangeBar / AuthAsOfBar.
  const {
    filters, qInput, setQInput, handleQChange, updateFilters, clearFilters, cancelPendingSearch,
    page, updatePage, pageSize, setPageSize,
  } = useStoreListUrlState(MCDO_LIST_URL)

  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<1 | -1>(1)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // Per-SA drill drawer. `undefined` = closed; a value (including `null` for
  // the unassigned bucket) = open on that SA. Kept separate from `undefined`
  // so "closed" and "open on the unassigned bucket" are distinguishable.
  const [drillSa, setDrillSa] = useState<string | null | undefined>(undefined)
  const [dqOpen, setDqOpen] = useState(true)
  const [region3Expanded, setRegion3Expanded] = useState(false)
  const [matrixBasis, setMatrixBasis] = useState<'windows' | 'idof'>('windows')

  const storeListRef = useRef<HTMLDivElement>(null)

  // Column prefs — default (all visible) on first render so SSR and the first
  // client render match; saved prefs load after mount (QueuePageShell pattern).
  const [colPrefs, setColPrefs] = useState<ColumnPrefs>({ hidden: [], order: [] })
  useEffect(() => {
    try {
      const raw = localStorage.getItem(COLS_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ColumnPrefs>
        setColPrefs({
          hidden: Array.isArray(parsed.hidden) ? parsed.hidden.filter((x) => typeof x === 'string') : [],
          order: Array.isArray(parsed.order) ? parsed.order.filter((x) => typeof x === 'string') : [],
        })
      }
    } catch { /* ignore malformed storage */ }
  }, [])
  const updateColPrefs = useCallback((next: ColumnPrefs) => {
    setColPrefs(next)
    try { localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify(next)) } catch { /* quota / private mode */ }
  }, [])

  // Density — GLOBAL pref: DB default via DisplayPrefsProvider, explicit
  // override in the shared 'queue-density' key (same key as the queue shell so
  // "Compact rows" means one thing app-wide).
  const { tableDensity } = useDisplayPrefs()
  const [dense, setDense] = useState<boolean>(tableDensity === 'compact')
  useEffect(() => {
    try {
      const raw = localStorage.getItem(DENSITY_KEY)
      if (raw === 'compact') setDense(true)
      else if (raw === 'comfortable') setDense(false)
    } catch { /* ignore */ }
  }, [])
  const setDensityPref = useCallback((next: boolean) => {
    setDense(next)
    try { localStorage.setItem(DENSITY_KEY, next ? 'compact' : 'comfortable') } catch { /* quota */ }
  }, [])

  // Ordered visible columns: 'store' pinned first (applyColumnOrder drops ids
  // missing from `order` to the END — the pin keeps the chevron column leading).
  const orderedColumns = useMemo(() => {
    const rest = applyColumnOrder(STORE_COLUMNS.slice(1), colPrefs.order)
    const hidden = new Set(colPrefs.hidden)
    return [STORE_COLUMNS[0], ...rest.filter((c) => !hidden.has(c.id))]
  }, [colPrefs])

  // Ordered ALL columns (hidden included) for ColumnControls — its drag/drop
  // indices are positions in this list, so it must reflect the current order.
  const orderedForControls = useMemo(
    () => [STORE_COLUMNS[0], ...applyColumnOrder(STORE_COLUMNS.slice(1), colPrefs.order)],
    [colPrefs.order],
  )

  const headPadY = densityPadY(dense, 'py-2')
  const cellPadY = densityPadY(dense, 'py-2')

  function filterFromMatrix(regionKey: SummaryRegion['region'], hrs: number, shiftLabel: 'Dayshift' | 'Nightshift') {
    // SummaryRegion['region'] widened to `string` for client-config
    // generalization (Task 6), but this McDo-local filter UI didn't. Narrow at
    // runtime: only NCR/Region 3 filter the list; Combined or any stray value
    // degrades to 'all' (never silently empties the table).
    const region = regionKey === 'NCR' || regionKey === 'Region 3' ? regionKey : 'all'
    const shift = shiftLabel === 'Dayshift' ? 'day' : 'night'
    cancelPendingSearch(); setQInput('')
    updateFilters({ region, shift, hours: hrs, sa: 'all', issuesOnly: false, noWindowOnly: false, q: '' })
    // Instant jump (not smooth): app-wide realtime refreshes abort
    // smooth-scroll animations mid-flight. Deferred a frame so the
    // filtered list has committed before we scroll.
    requestAnimationFrame(() => {
      storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
    })
  }

  // coverage note "Show stores": the no-window problem set, nothing else. Cancels a pending search debounce first — it
  // would otherwise re-apply `q` after this reset.
  function showMissingWindowStores() {
    cancelPendingSearch(); setQInput('')
    updateFilters({ ...DEFAULT_STORE_FILTERS, noWindowOnly: true })
    requestAnimationFrame(() => {
      storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
    })
  }

  const hasActiveFilters = computeHasActiveFilters(filters)

  // PDF export carries the CURRENT filters as a query string — the route
  // parses the same params via parseStoreFilters and filters the store
  // list/dq it renders to match. A fresh URLSearchParams (not the live URL)
  // so this never picks up unrelated params.
  const pdfHref = useMemo(() => {
    const sp = new URLSearchParams()
    applyStoreFilters(sp, filters)
    if (!auth.isToday) sp.set(AS_OF_PARAM, auth.asOf) // the PDF prints the same authorized-as-of figures
    const qs = sp.toString()
    return `${BASE}/store-shifts/pdf${qs ? `?${qs}` : ''}`
  }, [filters, auth.isToday, auth.asOf])

  const mhd = useMemo(() => manhourDeviationLinker('mcdonalds', trend.range), [trend.range])
  // Distinct individual SA names across the list (saRefs is per-person — a
  // store can carry more than one, e.g. day + night SA).
  const saOptions = useMemo(() => {
    const names = new Set<string>()
    let hasUnassigned = false
    for (const s of stores) {
      if (s.saRefs.length === 0) { hasUnassigned = true; continue }
      for (const ref of s.saRefs) names.add(ref.name)
    }
    return { names: Array.from(names).sort((a, b) => a.localeCompare(b)), hasUnassigned }
  }, [stores])

  // Which stores lack a usable duty window — feeds the `nowindow=1` filter (and the coverage note).
  const coverage = useMemo(() => windowCoverage(stores, dq, MCDO_CONFIG), [stores, dq])

  const filtered = useMemo(
    () => sortStores(filterStores(stores, dq, filters, coverage.problem), sortKey, sortDir),
    [stores, dq, filters, coverage, sortKey, sortDir],
  )

  const { slice: pageRows, safePage, pageCount, start } = paginate(filtered, page, pageSize)

  const saWorkload = useMemo(() => buildSaWorkload(stores, dq, shiftCounts), [stores, dq, shiftCounts])

  // Drawer contents — derived fresh from the same `stores`/`dq` the list and
  // workload table already render off, so it can never disagree with them. `null`
  // while the drawer is closed (drillSa === undefined).
  const drillDown = useMemo(
    () => (drillSa === undefined ? null : buildSaDrillDown(drillSa, stores, dq)),
    [drillSa, stores, dq],
  )

  // Scroll-then-filter, matching filterFromMatrix's pattern: instant (not
  // smooth) jump, deferred a frame so the filtered list has committed first.
  // Wired to the SA workload table's row click (and its click-again-to-clear).
  function filterFromWorkload(value: string) {
    updateFilters({ sa: value })
    requestAnimationFrame(() => {
      storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
    })
  }

  // Same pattern, triggered from the drill drawer's "Filter the store list to
  // this SA" action — additionally closes the drawer first.
  function filterFromDrill(value: string) {
    updateFilters({ sa: value })
    setDrillSa(undefined)
    requestAnimationFrame(() => {
      storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' })
    })
  }

  function toggleSort(k: SortKey) {
    if (sortKey === k) setSortDir((d) => (d === 1 ? -1 : 1))
    else { setSortKey(k); setSortDir(1) }
    if (page !== 1) updatePage(1)
  }
  function toggleExpand(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  // Each SA renders comma-separated — saRefs is per-person ("Last, First M."
  // — contains commas), never .split(',') back apart. Used in the table
  // cell, the expanded-row detail, and the DQ list. `e.stopPropagation()`
  // matters wherever a click on an ancestor row also has its own onClick
  // (the store row expands on click).
  //
  // When we can resolve BOTH the employee profile page (canViewEmployees)
  // AND an employee_id for this ref, the name itself becomes a link to that
  // profile (opens in a new tab so the filtered view here isn't lost) and a
  // separate small funnel button carries the filter-to-SA affordance that
  // the name button used to provide. Otherwise (no id — e.g. resolved only
  // via the sa_name_raw fallback — or the viewer can't see employee
  // profiles) the name stays a plain filter button, unchanged from before.
  function renderSaNames(refs: SaRef[], stopPropagation = false) {
    return refs.map((ref, i) => {
      const stop = (e: ReactMouseEvent) => { if (stopPropagation) e.stopPropagation() }
      const canLink = canViewEmployees && ref.employeeId != null
      return (
        <span key={ref.name}>
          {i > 0 && ', '}
          {canLink ? (
            <span className="inline-flex items-center gap-1">
              <Link
                href={`/dashboard/admin/human-resources/employees/${ref.employeeId}`}
                target="_blank"
                rel="noopener"
                onClick={stop}
                title={`Open ${ref.name}'s profile (new tab)`}
                className={`inline-flex items-center text-gray-600 hover:text-blue-700 hover:underline ${TAP_MD}`}
              >
                {ref.name}
              </Link>
              <button
                type="button"
                onClick={(e) => { stop(e); updateFilters({ sa: ref.name }) }}
                title={`Filter to ${ref.name}`}
                aria-label={`Filter to ${ref.name}`}
                // Reached by a thumb wherever this renders outside the
                // desktop-only table — the DQ list and the expanded card
                // detail are both on-screen in the phone layout.
                className={`inline-flex items-center justify-center text-gray-400 hover:text-blue-700 ${TAP_ICON_MD}`}
              >
                <Filter className="size-3" />
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={(e) => { stop(e); updateFilters({ sa: ref.name }) }}
              title={`Filter to ${ref.name}`}
              aria-label={`Filter to ${ref.name}`}
              className={`inline-flex items-center text-gray-600 hover:text-blue-700 hover:underline ${TAP_MD}`}
            >
              {ref.name}
            </button>
          )}
        </span>
      )
    })
  }

  // Shared coverage tone logic — desktop 'coverage' cell, the mobile card's
  // secondary slot, and the drill drawer's store list all render the SAME
  // markup so red-when-short/—-when-no-slots can never drift between them.
  function renderCoverage(s: StoreRollup) {
    if (s.slotsTotal === 0 && s.slotsFilled === 0) return <span className="text-gray-300">—</span>
    const vac = s.slotsFilled < s.slotsTotal
    return <span className={vac ? 'font-medium text-red-600' : 'text-green-700'}>{s.slotsFilled}/{s.slotsTotal}</span>
  }

  // Shared flag badges — desktop 'flags' cell, the mobile card's footer, and
  // the drill drawer's per-store list.
  // (Which flags a store carries is mcdoStoreFlags — the printed list reads it too.)
  function renderFlags(s: StoreRollup) {
    return (
      <div className="flex flex-wrap gap-1">
        {mcdoStoreFlags(s).map((f) =>
          f === 'drift' ? <Badge key={f} variant="outline" className="border-orange-200 bg-orange-50 font-normal text-orange-700">drift</Badge>
          : f === 'vacancy' ? <Badge key={f} variant="outline" className="border-red-200 bg-red-50 font-normal text-red-700">vacancy</Badge>
          : <Badge key={f} variant="secondary" className="font-normal">{f}</Badge>,
        )}
      </div>
    )
  }

  function renderStoreCell(colId: StoreColId, s: StoreRollup, isOpen: boolean) {
    switch (colId) {
      case 'store': return (
        <td key={colId} className={`px-3 ${cellPadY} font-medium text-gray-900`}>
          <span className="inline-flex items-center gap-1">
            {isOpen ? <ChevronDown className="size-4 text-gray-400" /> : <ChevronRight className="size-4 text-gray-400" />}
            {s.name}
          </span>
          <span className="block pl-5 text-xs font-normal text-gray-400">{s.city ?? '—'}</span>
        </td>
      )
      case 'region': return <td key={colId} className={`px-3 ${cellPadY} text-gray-600`}>{s.region}</td>
      case 'sa': return (
        <td key={colId} className={`px-3 ${cellPadY} text-gray-600`}>
          {s.saRefs.length > 0 ? renderSaNames(s.saRefs, true) : <span className="text-gray-300">—</span>}
        </td>
      )
      case 'day': return (
        <td key={colId} className={`px-3 ${cellPadY} text-gray-700`}>
          {s.dayHours != null ? <span className="tabular-nums">{s.dayHours}h <span className="text-xs text-gray-400">{s.dayWindow}</span></span> : <span className="text-gray-300">—</span>}
        </td>
      )
      case 'night': return (
        <td key={colId} className={`px-3 ${cellPadY} text-gray-700`}>
          {s.nightHours != null ? <span className="tabular-nums">{s.nightHours}h <span className="text-xs text-gray-400">{s.nightWindow}</span></span> : <span className="text-gray-300">—</span>}
        </td>
      )
      case 'relievers': return <td key={colId} className={`px-3 ${cellPadY} text-right tabular-nums text-gray-700`}>{fmt1(s.netRelieverTotal)}</td>
      case 'coverage': return <td key={colId} className={`px-3 ${cellPadY} text-center tabular-nums`}>{renderCoverage(s)}</td>
      case 'flags': return <td key={colId} className={`px-3 ${cellPadY}`}>{renderFlags(s)}</td>
    }
  }

  // The expanded-detail panel — ONE implementation shared by the desktop
  // table's expanded row and the mobile card's expandedContent slot, so the
  // two views can never drift into two copies of the same detail.
  function renderExpandedDetail(s: StoreRollup) {
    return (
      <div className="grid gap-4 text-sm md:grid-cols-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">Assigned guards ({s.guards.length}) · {s.slotsTotal} required</p>
          {s.guards.length === 0 ? <p className="text-gray-400">No guards assigned</p> : (
            <ul className="space-y-0.5">
              {s.guards.map((g, i) => (
                <li key={i} className="text-gray-700">
                  {g.name}{g.phone && <a href={`tel:${g.phone}`} className="ml-2 text-blue-600 hover:underline">{g.phone}</a>}
                </li>
              ))}
            </ul>
          )}
          {phonesUnavailable && <p className="mt-1 text-xs text-amber-700">{PHONES_UNAVAILABLE_TEXT}</p>}
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">{AUTH_LABELS.authorizedToday}</p>
          <p className="text-gray-700">Day {s.authDayToday} · Night {s.authNightToday}</p>
          <p className="mt-1 text-xs text-gray-500">SA: {s.saRefs.length > 0 ? renderSaNames(s.saRefs) : '—'}</p>
          <p className="mt-1 text-xs text-gray-500">Franchise: {s.franchiseOwner ?? '—'}</p>
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">Links</p>
          <div className="flex flex-col gap-0.5">
            <Link href={`${BASE}/manpower`} className="inline-flex items-center gap-1 text-blue-600 hover:underline">Manpower <ArrowUpRight className="size-3" /></Link>
            <Link href={`${BASE}/stores`} className="inline-flex items-center gap-1 text-blue-600 hover:underline">ROG Chart <ArrowUpRight className="size-3" /></Link>
            <Link href={mhd({ det: s.id })} className="inline-flex items-center gap-1 text-blue-600 hover:underline">Manhour Deviation <ArrowUpRight className="size-3" /></Link>
            {(s.hasDayPostIdof || s.dayHours != null) && (s.hasNightPostIdof || s.nightHours != null) && (
              <span className="flex gap-2 text-xs">
                <Link href={mhd({ det: s.id, shift: 'day' })} className="text-blue-600 hover:underline">DS</Link>
                <Link href={mhd({ det: s.id, shift: 'night' })} className="text-blue-600 hover:underline">NS</Link>
              </span>
            )}
          </div>
        </div>
      </div>
    )
  }

  function exportCsv() {
    // Route every cell through the canonical escaper (lib/csv.ts) so
    // spreadsheet formula injection is neutralized — never hand-roll CSV.
    const csv = toCsv<StoreRollup>(
      [
        { header: 'Store', accessor: (s) => s.name },
        { header: 'City', accessor: (s) => s.city ?? '' },
        { header: 'Region', accessor: (s) => s.region },
        { header: 'SA', accessor: (s) => s.saRefs.map((r) => r.name).join(', ') },
        { header: 'Franchise', accessor: (s) => s.franchiseOwner ?? '' },
        { header: 'Day hrs', accessor: (s) => (s.dayHours != null ? s.dayHours : '') },
        { header: 'Day window', accessor: (s) => s.dayWindow ?? '' },
        { header: 'Night hrs', accessor: (s) => (s.nightHours != null ? s.nightHours : '') },
        { header: 'Night window', accessor: (s) => s.nightWindow ?? '' },
        { header: AUTH_LABELS.authorizedTodayCsv, accessor: (s) => s.authDayToday + s.authNightToday },
        { header: 'Reliever ratio', accessor: (s) => s.relieverRatio ?? '' },
        { header: 'Net relievers', accessor: (s) => fmt1(s.netRelieverTotal) },
        { header: 'Guards filled', accessor: (s) => s.slotsFilled },
        { header: 'Guards required', accessor: (s) => s.slotsTotal },
      ],
      filtered,
    )
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url; a.download = 'mcdonalds-store-shifts.csv'; a.click()
    URL.revokeObjectURL(url)
  }

  const dqByKind = useMemo(() => {
    const m = new Map<DqKind, DqItem[]>()
    for (const d of dq) { if (!m.has(d.kind)) m.set(d.kind, []); m.get(d.kind)!.push(d) }
    return m
  }, [dq])

  // Missing-window backfill targets — 'idof_no_window' items, deduped by
  // detId (a store with both a day AND night idof_no_window item must appear
  // once in the dialog's site list).
  const missingWindowSites = useMemo(() => {
    const seen = new Set<string>()
    const out: { detId: string; store: string; region: string; suggestion?: BackfillSuggestion }[] = []
    for (const d of dq) {
      if (d.kind !== 'idof_no_window' || seen.has(d.detId)) continue
      seen.add(d.detId)
      out.push({ detId: d.detId, store: d.store, region: d.region, suggestion: fixContext?.backfill[d.detId] })
    }
    return out
  }, [dq, fixContext])
  // "Ask SAs" targets for the idof_no_window group header: from the SAME enriched sites (and fillable filter) the
  // Fill dialog builds, so the header and the dialog always offer the same stores.
  const { targets: askTargets, alreadyAsked: askedPairs } = useMemo(
    () => partitionAskSaTargets(fillableSites(missingWindowSites, MCDO_CONFIG.dayOnly), MCDO_CONFIG.dayOnly),
    [missingWindowSites],
  )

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
  const region3SubRows = useMemo(() => buildRegionSubRows(stores, 'Region 3'), [stores])
  // Scheduled hours are today's windows (today's stores); the Authorized side of each Region 3 area row is the as-of cohort's ledger.
  const region3ManHourSubRows = useMemo(() => buildRegionManHourSubRows(stores, auth.stores, 'Region 3'), [stores, auth.stores])
  const idofMatrixRows = useMemo(
    () => buildIdofMatrixRows(auth.idofPosts, MCDO_CONFIG.regions),
    [auth.idofPosts],
  )
  // "as of Sep 1, 2026" / "as of today (Oct 6, 2026)" — every IDOF table states its date; Scheduled columns say "(today)"
  // whenever the two dates differ.
  const asOfText = describeAuthAsOf(auth)
  const sched = (label: string) => (auth.isToday ? label : `${label} (today)`)
  const tempNote = temporaryNote(auth.temporary)
  const regionCompareRows = useMemo(
    () => buildRegionCompareRows(summary, MCDO_CONFIG.regions)
      .map((r) => ({ label: r.label, ncr: r.values['NCR'] ?? 0, region3: r.values['Region 3'] ?? 0 })),
    [summary],
  )
  const combinedDays = useMemo(() => buildTrendDays(trend.points, trend.live, trend.range, 'Combined'), [trend])
  const tile = (metric: TrendMetric) => tileTrend(combinedDays, metric, trend.range, trend.today)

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
          // The Dashboard prints as one document (trend, tiles, tables) and the store list prints EVERY
          // filtered row (StorePrintTable), so this line says how many of the stores are on paper.
          `${filtered.length} of ${stores.length} stores match`,
          describeStoreFilters(filters).length > 0 ? `Filters: ${describeStoreFilters(filters).join(', ')} (summary tables cover all stores)` : 'No filters',
        ]}
      />
      {/* sibling quick-nav */}
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <span className="text-xs text-gray-400">Jump to:</span>
        {SIBLINGS.map((s) => (
          <Link
            key={s.href}
            href={s.href}
            className="inline-flex items-center gap-1 rounded-full border border-gray-200 px-3 py-1 text-xs text-gray-600 transition-colors hover:border-gray-300 hover:bg-gray-50"
          >
            {s.label} <ArrowUpRight className="size-3" />
          </Link>
        ))}
        <Button variant="outline" size="sm" className="ml-auto" onClick={() => window.print()}>
          <Printer /> Print
        </Button>
        <Button variant="outline" size="sm" asChild>
          <a
            href={pdfHref}
            target="_blank"
            rel="noopener"
            title={hasActiveFilters ? 'Export the filtered store list to PDF (summary tables cover all stores)' : 'Export the full store list to PDF'}
          >
            <FileDown /> {hasActiveFilters ? 'Export PDF (filtered)' : 'Export PDF'}
          </a>
        </Button>
      </div>

      <DateRangeBar from={trend.range.from} to={trend.range.to} today={trend.today} earliest={trend.earliest} adjusted={trend.adjusted} clampedToEarliest={trend.clampedToEarliest} />
      <ShiftTrendCard trend={trend} views={MCDO_TREND_VIEWS} regionOrder={MCDO_CONFIG.regions} regionLabel={MCDO_CONFIG.regionLabel} />
      <h2 className="pt-2 text-sm font-semibold text-gray-900">Live roster — today ({formatShortDatePHT(trend.today)})</h2>

      {/* KPIs */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <StatTile icon={Building2} label="Total posts" value={summary.totalPosts} sub="day + night" {...tile('totalPosts')} />
        <StatTile icon={Store} label="Distinct stores" value={summary.distinctStores} sub={`with a post · of ${stores.length}`} {...tile('distinctStores')} />
        <StatTile icon={Sun} label="Day posts" value={summary.dayPosts} tone="amber" {...tile('dayPosts')} />
        <StatTile icon={Moon} label="Night posts" value={summary.nightPosts} tone="blue" {...tile('nightPosts')} />
        <StatTile icon={Clock} label="Man-hours / day" value={manCombined.total.toLocaleString('en-PH')} sub="scheduled" tone="blue" {...tile('manHours')} />
        <StatTile icon={Users} label="Net relievers" value={fmt1(agg.relieverTotal)} sub="required" tone="amber" {...tile('netRelievers')} />
        <StatTile icon={AlertTriangle} label="Vacancies" value={agg.vacancies} sub={`${agg.slotsTotal - agg.vacancies}/${agg.slotsTotal} posts filled`} tone={agg.vacancies > 0 ? 'red' : 'green'} {...tile('vacancies')} />
      </div>

      {/* Shift-count matrix */}
      <SectionCard
        icon={Layers}
        title="Shift count"
        hint="Counted from each store's scheduled duty window. Guards = Posts (single posts). Click a row to filter the store list below."
        action={
          <div className="inline-flex overflow-hidden rounded-md border text-xs" role="group" aria-label="Matrix basis">
            {(['windows', 'idof'] as const).map((b) => (
              <button
                key={b}
                type="button"
                onClick={() => setMatrixBasis(b)}
                aria-pressed={matrixBasis === b}
                className={matrixBasis === b ? 'bg-gray-900 px-2.5 py-1 text-white' : 'bg-white px-2.5 py-1 text-gray-600 hover:bg-gray-50'}
              >
                {b === 'windows' ? 'Windows' : 'IDOF'}
              </button>
            ))}
          </div>
        }
      >
        {matrixBasis === 'windows' ? (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="bg-red-700 text-white">
                  <th className="px-3 py-2 text-left font-semibold">Region</th>
                  <th className="px-3 py-2 text-left font-semibold">Shift Length</th>
                  <th className="px-3 py-2 text-left font-semibold">Shift</th>
                  <th className="px-3 py-2 text-center font-semibold">Posts</th>
                  <th className="px-3 py-2 text-center font-semibold">Guards</th>
                  <th className="px-3 py-2 text-center font-semibold">Region Posts</th>
                </tr>
              </thead>
              <tbody>
                {summary.regions.map((reg) => {
                  const rr: { hours: number; shift: 'Dayshift' | 'Nightshift'; count: number }[] = []
                  for (const c of reg.cells) {
                    rr.push({ hours: c.hours, shift: 'Dayshift', count: c.day })
                    rr.push({ hours: c.hours, shift: 'Nightshift', count: c.night })
                  }
                  const isRegion3 = reg.region === 'Region 3'
                  const canExpandRegion3 = isRegion3 && region3SubRows.length > 0
                  const normalRows = rr.map((r, i) => (
                    <tr
                      key={`${reg.region}-${r.hours}-${r.shift}`}
                      tabIndex={0}
                      role="button"
                      aria-label={`Filter store list to ${reg.region === 'Combined' ? 'all regions' : reg.region}, ${r.shift}, ${r.hours}-hour shift`}
                      title="Show these stores in the list below"
                      onClick={() => filterFromMatrix(reg.region, r.hours, r.shift)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          filterFromMatrix(reg.region, r.hours, r.shift)
                        }
                      }}
                      className={`cursor-pointer border-t border-gray-100 transition-colors hover:bg-blue-50/60 focus-visible:bg-blue-50/60 focus-visible:outline-none ${REGION_STYLES[reg.region] ?? 'bg-white'}`}
                    >
                      {i === 0 && (
                        <td rowSpan={rr.length} className="border-r border-gray-200 px-3 py-2 align-middle font-bold whitespace-nowrap text-gray-900">
                          {canExpandRegion3 ? (
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setRegion3Expanded((v) => !v) }}
                              className="inline-flex items-center gap-1 text-left hover:underline"
                              aria-expanded={region3Expanded}
                              aria-label={region3Expanded ? 'Collapse Region 3 areas' : 'Expand Region 3 into areas'}
                            >
                              {region3Expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                              Region 3 (Central Luzon)
                            </button>
                          ) : (
                            isRegion3 ? 'Region 3 (Central Luzon)' : reg.region
                          )}
                        </td>
                      )}
                      <td className="px-3 py-2 text-gray-700">{r.hours} Hrs</td>
                      <td className="px-3 py-2 text-gray-700">
                        <span className="inline-flex items-center gap-1.5">
                          {r.shift === 'Dayshift' ? <Sun className="size-3.5 text-amber-500" /> : <Moon className="size-3.5 text-indigo-400" />}
                          {r.shift}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-center font-medium tabular-nums text-gray-900">{r.count}</td>
                      <td className="px-3 py-2 text-center tabular-nums text-gray-700">{r.count}</td>
                      {i === 0 && (
                        <td rowSpan={rr.length} className="border-l border-gray-200 px-3 py-2 text-center align-middle font-bold tabular-nums text-gray-900">
                          {reg.totalPosts}
                        </td>
                      )}
                    </tr>
                  ))
                  const subRows = isRegion3 && region3Expanded
                    ? region3SubRows.map((sr) => (
                        <tr key={`r3-sub-${sr.area}`} className="border-t border-gray-100 bg-rose-50/20 text-xs text-gray-600">
                          <td className="px-3 py-1.5 pl-8 whitespace-nowrap" colSpan={3}>↳ {sr.area}</td>
                          <td className="px-3 py-1.5 text-center tabular-nums" title="Day posts">{sr.dayPosts}</td>
                          <td className="px-3 py-1.5 text-center tabular-nums" title="Night posts">{sr.nightPosts}</td>
                          <td className="px-3 py-1.5 text-center font-medium tabular-nums" title="Area total posts">{sr.totalPosts}</td>
                        </tr>
                      ))
                    : []
                  return [...normalRows, ...subRows]
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase text-gray-500">
                    <th className="px-3 py-2">Region</th>
                    <th className="px-3 py-2 text-right">Day posts</th>
                    <th className="px-3 py-2 text-right">Night posts</th>
                    <th className="px-3 py-2 text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {idofMatrixRows.map((r) => (
                    <tr key={`idof-${r.region}`} className={`border-t border-gray-100 ${REGION_STYLES[r.region] ?? 'bg-white'}`}>
                      <td className="px-3 py-2 text-gray-800">{r.region === 'Region 3' ? 'Region 3 (Central Luzon)' : r.region}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.day}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.night}</td>
                      <td className="px-3 py-2 text-right font-medium tabular-nums">{r.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="border-t border-gray-100 px-4 py-2.5 text-xs text-gray-400">
              {`${idofPostsOnLabel(auth.asOf)} — permanent IDOF headcount on that day (no shift-length dimension). Click-to-filter is available on the Windows view.`}
            </p>
          </>
        )}
        {matrixBasis === 'windows' && (
          <>
            <div className="border-t border-gray-100 px-4 pt-3 pb-1">
              <p className="mb-1 text-xs font-medium text-gray-500">Region comparison — posts per shift</p>
              <HealthBarChart rows={regionCompareRows} xKey="label" series={REGION_BAR_SERIES} height={150} />
            </div>
            {region3Expanded && region3SubRows.length > 0 && (
              <div className="border-t border-gray-100 px-4 pt-3 pb-1">
                <p className="mb-1 text-xs font-medium text-gray-500">Region 3 areas — posts per shift</p>
                <HealthBarChart
                  rows={region3SubRows.map((sr) => ({ label: sr.area, day: sr.dayPosts, night: sr.nightPosts }))}
                  xKey="label"
                  series={REGION3_AREA_BAR_SERIES}
                  height={150}
                />
              </div>
            )}
            <p className="border-t border-gray-100 px-4 py-2.5 text-xs text-gray-400">
              Distinct stores ({summary.distinctStores}) differ from total posts ({summary.totalPosts}): a store with both a
              day &amp; night post is counted in two rows.
            </p>
          </>
        )}
      </SectionCard>

      <AuthAsOfBar asOf={auth.asOf} isToday={auth.isToday} today={trend.today} rangeTo={trend.range.to} adjusted={authAdjusted}
        closedSince={auth.closedSince} undatedClosed={auth.undatedClosed} closedPeriod={auth.closedPeriod}
        dataCompletenessHref={canViewDetachments ? DATA_COMPLETENESS_HREF : null}
      />

      {/* Man-hours + Relievers side by side */}
      <div className="grid gap-6 lg:grid-cols-2">
        <SectionCard icon={Clock} title="Contracted man-hours / day" hint={manHoursHint(auth.asOf)}>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead><tr className="bg-gray-50 text-gray-600">
                <th className="px-3 py-2 text-left font-semibold">Region</th>
                <th className="px-3 py-2 text-right font-semibold">{sched(AUTH_LABELS.scheduledManHours)}</th>
                <th className="px-3 py-2 text-right font-semibold">{AUTH_LABELS.authorizedManHours}</th>
                <th className="px-3 py-2 text-right font-semibold">Δ</th>
                <th className="px-3 py-2 text-right font-semibold">{sched('Sched. / week')}</th>
              </tr></thead>
              <tbody>
                {/* rows = today's regions ∪ the as-of cohort's (a closed-since store can sit in a region no current store does) */}
                {mergeManHourRows(MCDO_CONFIG.regions, agg.manHours, auth.authManHours).map((r) => {
                  const m = { region: r.region, cell: r.scheduled }
                  const authTotal = r.authorized.total
                  const delta = m.cell.total - authTotal
                  const isRegion3 = m.region === 'Region 3'
                  const canExpandRegion3 = isRegion3 && region3ManHourSubRows.length > 0
                  const mainRow = (
                    <tr key={m.region} className={`border-t border-gray-100 ${m.region === 'Combined' ? 'bg-amber-50/60 font-semibold' : ''}`}>
                      <td className="px-3 py-2 text-gray-800">
                        {canExpandRegion3 ? (
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); setRegion3Expanded((v) => !v) }}
                            className="inline-flex items-center gap-1 text-left hover:underline"
                            aria-expanded={region3Expanded}
                            aria-label={region3Expanded ? 'Collapse Region 3 areas' : 'Expand Region 3 into areas'}
                          >
                            {region3Expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                            Region 3
                          </button>
                        ) : (
                          isRegion3 ? 'Region 3' : m.region
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{m.cell.total.toLocaleString('en-PH')}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-600">{Math.round(authTotal).toLocaleString('en-PH')}</td>
                      <td className={`px-3 py-2 text-right tabular-nums ${deltaTone(delta, auth.isToday)}`}>{deltaText(delta)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-500">{(m.cell.total * 7).toLocaleString('en-PH')}</td>
                    </tr>
                  )
                  const subRows = isRegion3 && region3Expanded
                    ? region3ManHourSubRows.map((sr) => {
                        const srDelta = sr.scheduled - sr.authorized
                        return (
                          <tr key={`r3-mh-sub-${sr.area}`} className="border-t border-gray-100 bg-rose-50/20 text-xs text-gray-600">
                            <td className="px-3 py-1.5 pl-8 whitespace-nowrap">↳ {sr.area}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums">{sr.scheduled.toLocaleString('en-PH')}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums">{Math.round(sr.authorized).toLocaleString('en-PH')}</td>
                            <td className={`px-3 py-1.5 text-right tabular-nums ${deltaTone(srDelta, auth.isToday)}`}>{deltaText(srDelta)}</td>
                            <td className="px-3 py-1.5 text-right tabular-nums">{(sr.scheduled * 7).toLocaleString('en-PH')}</td>
                          </tr>
                        )
                      })
                    : []
                  return [mainRow, ...subRows]
                })}
              </tbody>
            </table>
          </div>
          {tempNote && <p className="border-t border-gray-100 px-4 py-2 text-xs text-gray-500">{tempNote}</p>}
          <p className="border-t border-gray-100 px-4 py-2.5 text-xs text-gray-400">
            For billed-vs-worked hours per period, see the{' '}
            <Link href={mhd()} className="text-blue-600 underline">Manhour Deviation</Link> tab.
          </p>
          <WindowCoverageNote
            coverage={coverage} isToday={auth.isToday} canEdit={canEditMasterLists} canFill={canEditMasterLists && !!fixContext}
            sites={missingWindowSites} dayOnly={MCDO_CONFIG.dayOnly} onShowStores={showMissingWindowStores}
            clientKey="mcdo"
            className="px-4 pb-3"
          />
        </SectionCard>

        <SectionCard icon={Users} title="Required relievers" hint={relieversHint(asOfText)}>
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead><tr className="bg-gray-50 text-gray-600">
                <th className="px-3 py-2 text-left font-semibold">Region</th>
                <th className="px-3 py-2 text-right font-semibold">Day</th>
                <th className="px-3 py-2 text-right font-semibold">Night</th>
                <th className="px-3 py-2 text-right font-semibold">Total</th>
              </tr></thead>
              <tbody>
                {auth.relievers.map((r) => (
                  <tr key={r.region} className={`border-t border-gray-100 ${r.region === 'Combined' ? 'bg-amber-50/60 font-semibold' : ''}`}>
                    <td className="px-3 py-2 text-gray-800">{r.region === 'Region 3' ? 'Region 3' : r.region}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt1(r.cell.ds)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt1(r.cell.ns)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmt1(r.cell.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap gap-2 p-4">
            {auth.relieverByRatio.map((r) => (
              <Badge key={r.ratio} variant="secondary" className="font-normal">
                {r.ratio} · {r.stores} store{r.stores === 1 ? '' : 's'} · {fmt1(r.reliever)} relievers
              </Badge>
            ))}
          </div>
        </SectionCard>
      </div>

      {/* Scheduled vs IDOF reconciliation */}
      <SectionCard icon={GitCompareArrows} title="Scheduled vs IDOF-authorized" hint={auth.isToday
        ? `Scheduled = duty window on file (today). ${idofPostsWeekLabel(auth.asOf)} = a net-positive IDOF post on any day that week (the contractual source). A gap is a schedule↔contract drift to reconcile.`
        : `Scheduled = duty window on file (today). ${idofPostsWeekLabel(auth.asOf)}. A difference here compares two dates and is not a drift to fix.`}>
        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead><tr className="bg-gray-50 text-gray-600">
              <th className="px-3 py-2 text-left font-semibold">Region</th>
              <th className="px-3 py-2 text-center font-semibold">{sched('Sched. day')}</th>
              <th className="px-3 py-2 text-center font-semibold">IDOF day</th>
              <th className="px-3 py-2 text-center font-semibold">{sched('Sched. night')}</th>
              <th className="px-3 py-2 text-center font-semibold">IDOF night</th>
            </tr></thead>
            <tbody>
              {auth.idofPostsWeek.map((ip) => {
                const schedRegion = summary.regions.find((r) => r.region === ip.region)
                const schedDay = schedRegion ? schedRegion.cells.reduce((a, c) => a + c.day, 0) : 0
                const schedNight = schedRegion ? schedRegion.cells.reduce((a, c) => a + c.night, 0) : 0
                const cell = (s: number, idof: number) => (
                  <>
                    {s}
                    {s !== idof && <span className={`ml-1 text-xs ${auth.isToday ? 'text-red-600' : 'text-gray-500'}`}>({idof} IDOF)</span>}
                  </>
                )
                return (
                  <tr key={ip.region} className={`border-t border-gray-100 ${ip.region === 'Combined' ? 'bg-amber-50/60 font-semibold' : ''}`}>
                    <td className="px-3 py-2 text-gray-800">{ip.region === 'Region 3' ? 'Region 3' : ip.region}</td>
                    <td className="px-3 py-2 text-center tabular-nums">{cell(schedDay, ip.day)}</td>
                    <td className="px-3 py-2 text-center tabular-nums text-gray-600">{ip.day}</td>
                    <td className="px-3 py-2 text-center tabular-nums">{cell(schedNight, ip.night)}</td>
                    <td className="px-3 py-2 text-center tabular-nums text-gray-600">{ip.night}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </SectionCard>

      {/* Data-quality panel */}
      {dq.length > 0 && (
        <Card className="gap-0 overflow-hidden border-amber-200 bg-amber-50/30 py-0">
          <button onClick={() => setDqOpen((v) => !v)} className="flex w-full items-center gap-2 px-4 py-3 text-left">
            <span className="shrink-0 rounded-lg bg-amber-100 p-1.5 text-amber-700" aria-hidden="true">
              <TriangleAlert className="size-4" />
            </span>
            <span className="font-semibold text-amber-900">Data quality — {dq.length} item{dq.length === 1 ? '' : 's'} to reconcile</span>
            <span className="ml-auto inline-flex items-center gap-1 text-sm text-amber-700">
              {dqOpen ? 'Hide' : 'Show'} {dqOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
            </span>
          </button>
          {dqOpen && (
            <div className="space-y-4 px-4 pb-4">
              {([...dqByKind.keys()]).map((kind) => (
                <div key={kind}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className={`font-medium ${DQ_META[kind].color}`}>
                      {DQ_META[kind].label} · {dqByKind.get(kind)!.length}
                    </Badge>
                    {kind === 'idof_no_window' && canEditMasterLists && missingWindowSites.length > 0 ? (
                      <BackfillWindowsDialog
                        sites={missingWindowSites}
                        dayOnly={MCDO_CONFIG.dayOnly}
                        clientKey="mcdo"
                      />
                    ) : null}
                    {kind === 'idof_no_window' && canEditMasterLists ? <AskSasButton client="mcdo" targets={askTargets} alreadyAsked={distinctStores(askedPairs)} /> : null}
                  </div>
                  <ul className="mt-1.5 space-y-1">
                    {dqByKind.get(kind)!.map((d, i) => (
                      <DqIssueRow
                        key={`${d.detId}-${d.shift}-${i}`}
                        store={d.store}
                        storeHref={canViewDetachments ? `/dashboard/admin/clients/detachments/${d.detId}` : `${BASE}/manpower`}
                        region={d.region}
                        detail={d.detail}
                        manhourHref={d.kind === 'hours_drift' ? mhd({ det: d.detId, shift: d.shift }) : null}
                        sa={d.saRefs.length > 0 ? renderSaNames(d.saRefs) : <span className="text-gray-400">no SA</span>}
                        fix={
                          <DqFixButton
                            fix={fixContext?.fixes[dqFixKey(d)]}
                            drift={fixContext?.driftingStores[`${d.detId}:${d.shift === 'day' ? 'ds' : 'ns'}`]}
                            dayOnly={MCDO_CONFIG.dayOnly}
                            today={fixContext?.today}
                            alreadyAsked={fixContext?.backfill[d.detId]?.asked?.[d.shift]}
                            canEditMasterLists={canEditMasterLists}
                            canEditClients={canEditClients}
                            canViewDetachments={canViewDetachments}
                          />
                        }
                      />
                    ))}
                  </ul>
                </div>
              ))}
              <p className="text-xs text-amber-700/80">
                {fixContext ? 'Use Fix on a row, or fix' : 'Fix'} windows / IDOF on the <Link href={`${BASE}/manpower`} className="underline">Manpower</Link> tab; counts here update on reload.
              </p>
            </div>
          )}
        </Card>
      )}

      {/* Store list */}
      <div ref={storeListRef} className="scroll-mt-4 space-y-6">
        <SaWorkloadTable rows={saWorkload} activeSa={filters.sa} onFilter={filterFromWorkload} onView={setDrillSa} manHours="sched" showNight />
        <SectionCard
          icon={Store}
          title="Store list"
          className="print:hidden"
          action={
            <>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-gray-400" />
                <Input value={qInput} onChange={(e) => handleQChange(e.target.value)} placeholder="Search store, city, SA…" className={`w-44 pl-8 ${TAP_SELECT_MD}`} />
              </div>
              <select value={filters.region} onChange={(e) => updateFilters({ region: e.target.value as StoreListFilters['region'] })} className={selectClass}>
                <option value="all">All regions</option><option value="NCR">NCR</option><option value="Region 3">Region 3</option>
              </select>
              <select value={filters.sa} onChange={(e) => updateFilters({ sa: e.target.value })} className={selectClass} aria-label="Filter by SA">
                <option value="all">All SAs</option>
                {saOptions.hasUnassigned && <option value="none">No SA assigned</option>}
                {saOptions.names.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
              <select value={filters.shift} onChange={(e) => updateFilters({ shift: e.target.value as StoreListFilters['shift'] })} className={selectClass}>
                <option value="all">Any shift</option><option value="day">Has day</option><option value="night">Has night</option>
              </select>
              <select value={filters.hours} onChange={(e) => updateFilters({ hours: e.target.value === 'all' ? 'all' : Number(e.target.value) })} className={selectClass}>
                <option value="all">Any length</option>
                {summary.hoursPresent.map((h) => <option key={h} value={h}>{h} Hrs</option>)}
              </select>
              {/* The 16px box stays 16px — the LABEL is the real tap target,
                  so that is what gets sized. */}
              <label className={`flex items-center gap-1.5 text-sm text-gray-600 ${TAP_MD}`}>
                <input type="checkbox" checked={filters.issuesOnly} onChange={(e) => updateFilters({ issuesOnly: e.target.checked })} className="size-4 rounded border-gray-300 accent-blue-600" /> Issues only
              </label>
              <label className={`flex items-center gap-1.5 text-sm text-gray-600 ${TAP_MD}`}>
                <input type="checkbox" checked={filters.noWindowOnly} onChange={(e) => updateFilters({ noWindowOnly: e.target.checked })} className="size-4 rounded border-gray-300 accent-blue-600" /> No duty window
              </label>
              <ColumnControls
                columns={orderedForControls}
                value={colPrefs}
                onChange={updateColPrefs}
                dense={dense}
                onDenseChange={setDensityPref}
              />
              <Button variant="outline" size="sm" className={TAP_MD} onClick={exportCsv}><Download /> Export CSV</Button>
            </>
          }
        >
          <div className="flex items-center justify-between px-4 py-2 text-xs text-gray-500">
            <span>{filtered.length} store{filtered.length === 1 ? '' : 's'}</span>
            {hasActiveFilters && (
              <button
                onClick={clearFilters}
                className="text-blue-600 hover:underline print:hidden"
              >
                Clear filters
              </button>
            )}
          </div>
          {/* Desktop table — hidden below md; BOTH layouts stay mounted (one
              is display:none) so the browser-smoke helpers can pick the live
              one via offsetParent !== null, matching the house pattern. */}
          <div className="hidden md:block overflow-x-auto border-t border-gray-100">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="bg-gray-50 text-gray-600 shadow-[inset_0_-1px_0_#e5e7eb]">
                  {orderedColumns.map((c) => {
                    const alignClass = c.align === 'right' ? 'text-right' : c.align === 'center' ? 'text-center' : 'text-left'
                    return c.sortKey ? (
                      <th key={c.id} className={`cursor-pointer px-3 ${headPadY} ${alignClass} font-semibold select-none`} onClick={() => toggleSort(c.sortKey!)}>
                        {c.label} <SortIcon active={sortKey === c.sortKey} dir={sortDir} />
                      </th>
                    ) : (
                      <th key={c.id} className={`px-3 ${headPadY} ${alignClass} font-semibold`}>{c.label}</th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={orderedColumns.length} className="px-3 py-8 text-center">
                      <p className="text-sm text-gray-400">No stores match the filters.</p>
                      {hasActiveFilters && (
                        <Button variant="outline" size="sm" className="mt-2" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      )}
                    </td>
                  </tr>
                ) : (
                  pageRows.map((s) => {
                    const isOpen = expanded.has(s.id)
                    return (
                      <Fragment key={s.id}>
                        <tr
                          className="cursor-pointer border-t border-gray-100 transition-colors hover:bg-blue-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
                          tabIndex={0}
                          onClick={() => toggleExpand(s.id)}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter' && e.key !== ' ') return
                            if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                            e.preventDefault()
                            toggleExpand(s.id)
                          }}
                          aria-expanded={isOpen}
                        >
                          {orderedColumns.map((c) => renderStoreCell(c.id, s, isOpen))}
                        </tr>
                        {isOpen && (
                          <tr className="bg-gray-50/60">
                            <td colSpan={orderedColumns.length} className="px-6 py-3">
                              {renderExpandedDetail(s)}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Mobile card list — md:hidden, same `filtered` (paged)/`expanded` state as
              the table above so sorting/filtering/expansion stay in lockstep
              across breakpoints. */}
          <div className="md:hidden border-t border-gray-100">
            <div className="flex items-center gap-2 px-4 py-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-gray-600">
                <span className="text-gray-500">Sort</span>
                <select
                  value={sortKey}
                  onChange={(e) => { setSortKey(e.target.value as SortKey); if (page !== 1) updatePage(1) }}
                  aria-label="Sort stores by"
                  className={`text-base px-2 rounded border border-gray-300 bg-white text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_SELECT_MD}`}
                >
                  {STORE_COLUMNS.filter((c) => c.sortKey).map((c) => (
                    <option key={c.sortKey} value={c.sortKey}>{c.label}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => { setSortDir((d) => (d === 1 ? -1 : 1)); if (page !== 1) updatePage(1) }}
                aria-label={sortDir === 1 ? 'Sort ascending — tap for descending' : 'Sort descending — tap for ascending'}
                title={sortDir === 1 ? 'Ascending' : 'Descending'}
                className={`inline-flex items-center justify-center rounded border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 ${TAP_ICON_MD}`}
              >
                {sortDir === 1 ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
              </button>
            </div>
            {filtered.length === 0 ? (
              <div className="px-3 py-8 text-center">
                <p className="text-sm text-gray-400">No stores match the filters.</p>
                {hasActiveFilters && (
                  <Button variant="outline" size="sm" className="mt-2" onClick={clearFilters}>
                    Clear filters
                  </Button>
                )}
              </div>
            ) : (
              <div className="space-y-2 p-3">
                {pageRows.map((s) => {
                  const isOpen = expanded.has(s.id)
                  return (
                    <MobileCard
                      key={s.id}
                      rowId={s.id}
                      primary={s.name}
                      secondary={renderCoverage(s)}
                      body={
                        <div className="mt-1 space-y-0.5">
                          <p className="text-gray-500">{s.region}{s.city ? ` · ${s.city}` : ''}</p>
                          <p className="text-gray-700">
                            Day: {s.dayHours != null ? <span className="tabular-nums">{s.dayHours}h {s.dayWindow}</span> : '—'}
                            {' · '}
                            Night: {s.nightHours != null ? <span className="tabular-nums">{s.nightHours}h {s.nightWindow}</span> : '—'}
                          </p>
                          <p className="text-gray-500">Relievers: <span className="tabular-nums">{fmt1(s.netRelieverTotal)}</span></p>
                          <p className="text-gray-500">SA: {s.saRefs.length > 0 ? renderSaNames(s.saRefs, true) : '—'}</p>
                        </div>
                      }
                      footer={renderFlags(s)}
                      isExpanded={isOpen}
                      onToggleExpand={() => toggleExpand(s.id)}
                      expandedContent={renderExpandedDetail(s)}
                    />
                  )
                })}
              </div>
            )}
          </div>
          <div className="border-t border-gray-100 px-4 pb-3 print:hidden">
            <TablePagination page={safePage} setPage={updatePage} pageSize={pageSize} setPageSize={setPageSize} totalPages={pageCount} totalRows={filtered.length} start={start} />
          </div>
        </SectionCard>
        {/* On paper the list above is hidden and this prints instead: every
            filtered row as a plain table (the on-screen list is paginated and
            wider than A4). */}
        <StorePrintTable phonesUnavailable={phonesUnavailable} rows={filtered} columns={orderedColumns} options={{ fmtNum: fmt1, flags: mcdoStoreFlags }} />
      </div>

      {/* Per-SA drill drawer — opened from the SA workload table's "View"
          action. `drillDown` is null while closed. */}
      <Sheet open={drillSa !== undefined} onOpenChange={(open) => { if (!open) setDrillSa(undefined) }}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          {drillDown && (
            <>
              <SheetHeader>
                <SheetTitle className="flex flex-wrap items-center gap-2">
                  {drillDown.sa ?? 'No SA assigned'}
                  {canViewEmployees && drillDown.employeeId && (
                    <Link
                      href={`/dashboard/admin/human-resources/employees/${drillDown.employeeId}`}
                      target="_blank"
                      rel="noopener"
                      className="inline-flex items-center gap-0.5 text-xs font-normal text-blue-600 hover:underline"
                    >
                      Profile <ArrowUpRight className="size-3" />
                    </Link>
                  )}
                </SheetTitle>
              </SheetHeader>
              <div className="space-y-4 px-4 pb-6">
                <div className="flex flex-wrap gap-2 text-xs">
                  <Badge variant="secondary" className="font-normal">
                    {drillDown.stores.length} store{drillDown.stores.length === 1 ? '' : 's'}
                  </Badge>
                  <Badge
                    variant="outline"
                    className={`font-normal ${drillDown.vacancies > 0 ? 'border-red-200 bg-red-50 text-red-700' : 'border-green-200 bg-green-50 text-green-700'}`}
                  >
                    {drillDown.vacancies} vacanc{drillDown.vacancies === 1 ? 'y' : 'ies'}
                  </Badge>
                  <Badge
                    variant="outline"
                    className={`font-normal ${drillDown.dq.length > 0 ? 'border-amber-200 bg-amber-50 text-amber-700' : 'border-gray-200 bg-gray-50 text-gray-500'}`}
                  >
                    {drillDown.dq.length} data-quality item{drillDown.dq.length === 1 ? '' : 's'}
                  </Badge>
                </div>

                <Button
                  variant="outline"
                  size="sm"
                  // The drawer opens at every breakpoint, so this is a thumb
                  // target on a phone — size="sm" alone is 32px.
                  className={TAP_MD}
                  onClick={() => filterFromDrill(drillDown.sa ?? 'none')}
                >
                  <Filter className="size-3.5" /> Filter the store list to this SA
                </Button>

                <div>
                  <p className="mb-1.5 text-xs font-semibold text-gray-500">Stores</p>
                  {drillDown.stores.length === 0 ? (
                    <p className="text-sm text-gray-400">None</p>
                  ) : (
                    <ul className="space-y-2">
                      {drillDown.stores.map((s) => {
                        const vac = s.slotsTotal > 0 && s.slotsFilled < s.slotsTotal
                        return (
                          <li key={s.id} className={`rounded-md border p-2 text-sm ${vac ? 'border-red-200 bg-red-50/40' : 'border-gray-200'}`}>
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-gray-900">{s.name}</span>
                              {renderCoverage(s)}
                            </div>
                            <p className="text-xs text-gray-500">{s.region}{s.city ? ` · ${s.city}` : ''}</p>
                            <p className="text-xs text-gray-600">
                              Day: {s.dayHours != null ? `${s.dayHours}h ${s.dayWindow}` : '—'} · Night: {s.nightHours != null ? `${s.nightHours}h ${s.nightWindow}` : '—'}
                            </p>
                            <div className="mt-1">{renderFlags(s)}</div>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>

                <div>
                  <p className="mb-1.5 text-xs font-semibold text-gray-500">Data-quality items</p>
                  {drillDown.dq.length === 0 ? (
                    <p className="text-sm text-gray-400">None</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {drillDown.dq.map((d, i) => (
                        <li key={`${d.detId}-${d.shift}-${i}`} className="text-sm text-gray-700">
                          <Badge variant="outline" className={`mr-1 font-medium ${DQ_META[d.kind].color}`}>{DQ_META[d.kind].label}</Badge>
                          {d.detail} <span className="text-gray-400">· {d.store}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
