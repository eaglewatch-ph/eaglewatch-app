'use client'

import { useState, useMemo, useRef, useEffect, useCallback, Fragment, Suspense, type ReactNode, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Building2, Store, Clock, Users, AlertTriangle, Grid3x3, Filter,
  ChevronRight, ChevronDown, ChevronUp, ArrowUpDown, ArrowUp, ArrowDown,
  GitCompareArrows, TriangleAlert, FileDown, Printer,
  ArrowUpRight,
} from 'lucide-react'
import Link from 'next/link'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'
import { Card } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatTile } from '@/components/reports/StatTile'
import { HealthBarChart, type BarSeries } from '@/components/dashboard/charts/HealthBarChart'
import ColumnControls, { type ColumnPrefs } from '@/components/admin/queue-page/ColumnControls'
import { applyColumnOrder } from '@/components/admin/queue-page/column-reorder'
import { densityPadY } from '@/lib/ui/density'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { toCsv } from '@/lib/csv'
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { windowCoverage } from '@/lib/store-shifts/window-coverage'
import { mergeManHourRows } from '@/lib/store-shifts/man-hour-rows'
import { groupDqForClient } from '@/lib/store-shifts/dq-group'
import type { StoreRollup, DqItem, DqKind, ManpowerAgg } from '@/lib/store-shifts/manpower-rollup'
import type { BrandMatrix } from '@/lib/store-shifts/brand-matrix'
import { describeAuthAsOf, authDateLabel, type AuthAsOfView } from '@/lib/store-shifts/auth-view'
import { AUTH_LABELS, closedStoresNote, manHoursHint, relieversHint, temporaryNote } from '@/lib/store-shifts/auth-labels'
import {
  DEFAULT_PS_FILTERS,
  applyPsStoreFilters,
  parsePsStoreFilters,
  filterPsStores,
  psHasActiveFilters,
  PS_STORE_FILTER_KEYS,
  describePsStoreFilters,
  type PsStoreListFilters,
} from '@/lib/store-shifts/ps-store-filters'
import { buildSaWorkload, buildSaDrillDown, type StoreShiftCounts } from '@/lib/store-shifts/sa-workload'
import BackfillWindowsDialog, { fillableSites } from '@/components/reports/BackfillWindowsDialog'
import AskSasButton from '@/components/store-shifts/AskSasButton'
import { distinctStores, partitionAskSaTargets } from '@/lib/store-shifts/backfill-dialog-model'
import WindowCoverageNote from './WindowCoverageNote'
import MobileCard from '@/components/cards/MobileCard'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { TAP_SELECT_MD, TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { readStorage } from '@/lib/safe-storage'

import PrintOnlyHeader from '@/components/print/PrintOnlyHeader'
import StorePrintTable from '@/components/reports/StorePrintTable'
import { psStoreFlags, PHONES_UNAVAILABLE_TEXT } from '@/lib/store-shifts/store-print-text'
import TablePagination from '@/components/tables/TablePagination'
import { paginate } from '@/lib/store-shifts/list-url-state'
import { buildTrendDays, tileTrend, type TrendMetric } from '@/lib/store-shifts/trend-series'
import { deltaText, deltaTone } from '@/lib/store-shifts/delta-cell'
import { AS_OF_PARAM, formatRangeLabel, formatShortDatePHT } from '@/lib/store-shifts/date-range'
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

const BASE = '/dashboard/reports/securityassistant/planet-sports'

// PS is day-only; brand/area matrix uses chart tones (spec §4.2). Full hsl() strings —
// a bare var(--chart-N) renders black in Recharts. The bar series is derived from
// matrix.areas at render time so it always covers every column the table shows
// (incl. an out-of-config 'Other' region); this palette cycles if a client ever
// has more areas than tones.
const AREA_COLORS = [
  'hsl(var(--chart-1))', 'hsl(var(--chart-2))', 'hsl(var(--chart-3))',
  'hsl(var(--chart-4))', 'hsl(var(--chart-5))',
]

const COLS_STORAGE_KEY = 'queue-cols:ps-store-list'
const DENSITY_KEY = 'queue-density' // GLOBAL — shared with the queue shell; do NOT namespace

const PS_LIST_URL = { parse: parsePsStoreFilters, apply: applyPsStoreFilters, defaults: DEFAULT_PS_FILTERS, filterKeys: PS_STORE_FILTER_KEYS }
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

const BASIS_META: Record<StoreRollup['basis'], { label: string; tone: string }> = {
  window: { label: 'Window', tone: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  idof: { label: 'IDOF', tone: 'bg-sky-50 text-sky-700 border-sky-200' },
  none: { label: 'No data', tone: 'bg-red-50 text-red-700 border-red-200' },
}

// Severity colors mirror McDo's DQ_META (StoreShiftsClient.tsx): red = "not
// authorized" / anomaly kinds, orange/amber = hours-drift warnings. night_idof_dayonly and
// nonstandard_hours never fire for McDo; no_idof fires there for a saved-count store (#2385). Colored to match the same
// scheme (no_idof / night_idof_dayonly = red anomalies; nonstandard_hours = orange drift).
const DQ_KIND_META: Record<DqKind, { label: string; color: string }> = {
  window_no_idof: { label: 'Window but no IDOF post', color: 'border-amber-200 bg-amber-50 text-amber-700' },
  idof_no_window: { label: 'Missing duty window', color: 'border-red-200 bg-red-50 text-red-700' },
  hours_drift: { label: 'Window hours ≠ IDOF hours', color: 'border-orange-200 bg-orange-50 text-orange-700' },
  no_idof: { label: 'No IDOF entries', color: 'border-red-200 bg-red-50 text-red-700' },
  night_idof_dayonly: { label: 'Night post on a day-only client', color: 'border-red-200 bg-red-50 text-red-700' },
  nonstandard_hours: { label: 'Non-standard hours', color: 'border-orange-200 bg-orange-50 text-orange-700' },
}

type SortKey = 'name' | 'brand' | 'area' | 'sa' | 'city' | 'authorized' | 'relievers' | 'coverage'

// Store-list column registry. `store` is pinned first (non-hideable, carries the chevron).
const STORE_COLUMNS: { id: string; label: string; sortKey?: SortKey; align?: 'right'; nonHideable?: boolean }[] = [
  { id: 'store', label: 'Store', sortKey: 'name', nonHideable: true },
  { id: 'brand', label: 'Brand', sortKey: 'brand' },
  { id: 'area', label: 'Area', sortKey: 'area' },
  { id: 'sa', label: 'SA', sortKey: 'sa' },
  { id: 'city', label: 'City', sortKey: 'city' },
  { id: 'guard', label: 'Guard' },
  { id: 'authorized', label: AUTH_LABELS.authorizedHeadcount, sortKey: 'authorized', align: 'right' },
  { id: 'basis', label: 'Basis' },
  { id: 'relievers', label: 'Relievers', sortKey: 'relievers', align: 'right' },
  { id: 'coverage', label: 'Coverage', sortKey: 'coverage', align: 'right' },
  { id: 'flags', label: 'Flags' },
]

function SortIcon({ active, dir }: { active: boolean; dir: 1 | -1 }) {
  if (!active) return <ArrowUpDown className="ml-1 inline h-3 w-3 text-gray-300" />
  return dir === 1
    ? <ArrowUp className="ml-1 inline h-3 w-3 text-gray-600" />
    : <ArrowDown className="ml-1 inline h-3 w-3 text-gray-600" />
}

/** integer, else up to 2dp */
function fmt1(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '')
}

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
  // Authorized man-hours (IDOF headcount today × hours) is the meaningful figure for a
  // fallback-basis client — scheduled/window man-hours only reflects the ~6 windowed sites.
  const authManCombined = agg.authManHours.find((m) => m.region === 'Combined')?.cell.total ?? 0
  // "as of Sep 1, 2026" / "as of today (Oct 6, 2026)" — every IDOF table states its date; Scheduled columns say "(today)"
  // whenever the two dates differ.
  const asOfText = describeAuthAsOf(auth)
  const sched = (label: string) => (auth.isToday ? label : `${label} (today)`)
  const authStoreLabel = sched(AUTH_LABELS.authorizedHeadcount)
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

  const { tableDensity } = useDisplayPrefs()

  // Store-list filters + pagination live in the URL (deep-linkable: ?area=,
  // ?brand=, ?sa=, ?issues=1, ?q=, ?page=) but render off LOCAL state — see
  // useStoreListUrlState. `?from/?to` / `?asof` are server-read and owned by DateRangeBar / AuthAsOfBar.
  const {
    filters, qInput, setQInput, handleQChange, updateFilters, clearFilters, cancelPendingSearch,
    page, updatePage, pageSize, setPageSize,
  } = useStoreListUrlState(PS_LIST_URL)

  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<1 | -1>(1)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  // Per-SA drill drawer. `undefined` = closed; a value (including `null` for
  // the unassigned bucket) = open on that SA. Kept separate from `undefined`
  // so "closed" and "open on the unassigned bucket" are distinguishable —
  // mirrors the McDo sibling (StoreShiftsClient.tsx).
  const [drillSa, setDrillSa] = useState<string | null | undefined>(undefined)
  const storeListRef = useRef<HTMLDivElement>(null)

  // data-quality panel state
  const [dqOpen, setDqOpen] = useState(true)
  const [groupOpen, setGroupOpen] = useState(false)
  const grouped = useMemo(() => groupDqForClient(dq, PS_CONFIG), [dq])
  const flatByKind = useMemo(() => {
    const m = new Map<DqKind, DqItem[]>()
    for (const it of grouped.flat) {
      if (!m.has(it.kind)) m.set(it.kind, [])
      m.get(it.kind)!.push(it)
    }
    return m
  }, [grouped])
  // Bulk-backfill sites per group, prefilled from the server's sound-off evidence.
  // Memoized: BackfillWindowsDialog resets its edits whenever `sites` changes while
  // open, so a parent re-render must not hand it a fresh array.
  const backfillSitesByGroup = useMemo(() => {
    const m = new Map<DqKind, { detId: string; store: string; region: string; suggestion?: BackfillSuggestion }[]>()
    for (const g of grouped.groups) {
      m.set(g.kind, g.items.map((it) => ({
        detId: it.detId, store: it.store, region: it.region, suggestion: fixContext?.backfill[it.detId],
      })))
    }
    return m
  }, [grouped, fixContext])
  // "Ask SAs" targets for the idof_no_window group: from the SAME enriched sites (and fillable filter) the Fill
  // dialog builds, so the header and the dialog always offer the same stores.
  const { targets: askTargets, alreadyAsked: askedPairs } = useMemo(
    () => partitionAskSaTargets(fillableSites(backfillSitesByGroup.get('idof_no_window') ?? [], PS_CONFIG.dayOnly), PS_CONFIG.dayOnly),
    [backfillSitesByGroup],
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

  // column prefs + density (hydration-safe: defaults first render, localStorage after mount)
  const [colPrefs, setColPrefs] = useState<ColumnPrefs>({ hidden: [], order: [] })
  const [dense, setDense] = useState(false)
  useEffect(() => {
    try {
      const saved = localStorage.getItem(COLS_STORAGE_KEY)
      if (saved) setColPrefs(JSON.parse(saved))
    } catch { /* ignore */ }
    const d = readStorage(DENSITY_KEY)
    setDense(d ? d === 'compact' : tableDensity === 'compact')
  }, [tableDensity])
  function updateColPrefs(next: ColumnPrefs) {
    setColPrefs(next)
    try { localStorage.setItem(COLS_STORAGE_KEY, JSON.stringify(next)) } catch { /* ignore */ }
  }
  function setDensePref(next: boolean) {
    setDense(next)
    try { localStorage.setItem(DENSITY_KEY, next ? 'compact' : 'comfortable') } catch { /* ignore */ }
  }

  const headPadY = densityPadY(dense, 'py-2.5')
  const cellPadY = densityPadY(dense, 'py-2')

  // The store list's Authorized figure is TODAY's IDOF headcount (the as-of ledger feeds the tables above, not this list),
  // so the header says "(today)" whenever the as-of date is in the past. Column controls keep the plain registry label.
  const storeColumns = useMemo(
    () => STORE_COLUMNS.map((c) => (c.id === 'authorized' && !auth.isToday ? { ...c, label: authStoreLabel } : c)),
    [auth.isToday, authStoreLabel],
  )
  const orderedColumns = useMemo(
    () => applyColumnOrder(storeColumns.slice(1), colPrefs.order).filter((c) => !colPrefs.hidden.includes(c.id)),
    [storeColumns, colPrefs],
  )
  // The printed list names the store in its own first column, like the screen.
  const printColumns = useMemo(() => [storeColumns[0], ...orderedColumns], [storeColumns, orderedColumns])
  const orderedForControls = useMemo(() => applyColumnOrder(STORE_COLUMNS, colPrefs.order), [colPrefs])

  const brandOptions = useMemo(() => matrix.rows.map((r) => r.brand), [matrix])
  const mhd = useMemo(() => manhourDeviationLinker('planet-sports', trend.range), [trend.range])
  // Distinct individual SA names across the list (saRefs is per-person — a
  // store can carry more than one).
  const saOptions = useMemo(() => {
    const names = new Set<string>()
    let hasUnassigned = false
    for (const s of stores) {
      if (s.saRefs.length === 0) { hasUnassigned = true; continue }
      for (const ref of s.saRefs) names.add(ref.name)
    }
    return { names: Array.from(names).sort((a, b) => a.localeCompare(b)), hasUnassigned }
  }, [stores])
  const hasActiveFilters = psHasActiveFilters(filters)
  const windowedStores = useMemo(() => stores.filter((s) => s.basis === 'window'), [stores])
  const authDayById = useMemo(() => new Map(auth.stores.map((s) => [s.id, s.authDayToday])), [auth.stores])

  // `area`/`brand` are free-form (client-data-driven, not a fixed enum), so
  // `parsePsStoreFilters` accepts any string — an unknown value just matches
  // zero stores, which is fine at the FILTER layer (ps-store-filters.ts). But
  // a <select> whose `value` isn't among its `<option>`s renders blank, so
  // these two selects fall back to 'all' for DISPLAY only when the parsed
  // value isn't currently a valid option (e.g. a deep link to an area/brand
  // that's since been renamed/removed) — the real `filters.area`/`filters.brand`
  // (and therefore the actual filtering) is untouched.
  const areaSelectValue = filters.area === 'all' || matrix.areas.includes(filters.area) ? filters.area : 'all'
  const brandSelectValue = filters.brand === 'all' || brandOptions.includes(filters.brand) ? filters.brand : 'all'

  // Which stores lack a usable duty window — feeds the `nowindow=1` filter (and the coverage note).
  const coverage = useMemo(() => windowCoverage(stores, dq, PS_CONFIG), [stores, dq])

  const filtered = useMemo(() => {
    const rows = filterPsStores(stores, filters, coverage.problem)
    const val = (s: StoreRollup): string | number => {
      switch (sortKey) {
        case 'brand': return s.brand ?? 'Other'
        case 'area': return s.region
        // Unassigned sorts LAST in ascending order (same sentinel trick as
        // McDo's sortVal in lib/store-shifts/store-filters.ts) — but PS's own
        // comparator below compares raw (non-lowercased) strings via
        // localeCompare, so the sentinel is applied at that same casing.
        case 'sa': return s.saRefs.length > 0 ? s.saRefs.map((r) => r.name).join(', ') : '￿'
        case 'city': return s.city ?? ''
        case 'authorized': return s.authDayToday + s.authNightToday
        case 'relievers': return s.netRelieverTotal
        case 'coverage': return s.slotsTotal > 0 ? s.slotsFilled / s.slotsTotal : 2
        default: return s.name
      }
    }
    return [...rows].sort((a, b) => {
      const av = val(a), bv = val(b)
      const c = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv))
      return c * sortDir
    })
  }, [stores, filters, coverage.problem, sortKey, sortDir])

  const { slice: pageRows, safePage, pageCount, start } = paginate(filtered, page, pageSize)

  // SA workload table — built from the UNFILTERED `stores` prop
  // (not `filtered`/`pageRows`), so it always reflects global workload
  // regardless of the current filter/page. Generic helper shared with the
  // McDo sibling (lib/store-shifts/sa-workload.ts) — no PS-specific copy.
  const saWorkload = useMemo(() => buildSaWorkload(stores, dq, shiftCounts), [stores, dq, shiftCounts])

  // Drawer contents — derived fresh from the same `stores`/`dq` the list and
  // workload table already render off, so it can never disagree with them. `null`
  // while the drawer is closed (drillSa === undefined).
  const drillDown = useMemo(
    () => (drillSa === undefined ? null : buildSaDrillDown(drillSa, stores, dq)),
    [drillSa, stores, dq],
  )

  // Re-sorting resets pagination to page 1 (pre-existing behaviour), done
  // HERE in the same user action rather than in an effect keyed on
  // sortKey/sortDir. An effect would have to list `updatePage` as a
  // dependency, and `updatePage` closes over `writeParams`, whose identity
  // changes on every navigation — so the effect would re-fire after ANY page
  // change and snap the user straight back to page 1. Measured: Prev/Next
  // showed page 2 for ~600ms before reverting.
  function toggleSort(k?: SortKey) {
    if (!k) return
    if (k === sortKey) setSortDir((d) => (d === 1 ? -1 : 1))
    else { setSortKey(k); setSortDir(1) }
    if (page !== 1) updatePage(1)
  }
  function toggleExpand(id: string) {
    setExpanded((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }

  // coverage note "Show stores": the no-window problem set, nothing else. Cancels a pending search debounce first — it
  // would otherwise re-apply `q` after this reset.
  function showMissingWindowStores() {
    cancelPendingSearch(); setQInput('')
    updateFilters({ ...DEFAULT_PS_FILTERS, noWindowOnly: true })
    requestAnimationFrame(() => storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
  }

  // matrix cell click -> filter the list + jump to it (behavior:'auto' — smooth scroll is broken app-wide)
  function filterFromMatrix(cellArea: string, cellBrand: string) {
    cancelPendingSearch(); setQInput('')
    updateFilters({
      area: matrix.areas.includes(cellArea) ? cellArea : 'all',
      brand: brandOptions.includes(cellBrand) ? cellBrand : 'all',
      sa: 'all',
      issuesOnly: false,
      noWindowOnly: false,
      q: '',
    })
    requestAnimationFrame(() => storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
  }

  // Scroll-then-filter (SA workload table row click), matching filterFromMatrix's pattern: instant (not
  // smooth) jump, deferred a frame so the filtered list has committed first.
  // `updateFilters` already resets the page to 1 in the same write — don't
  // bypass it with a raw setFilters/setPage.
  function filterFromWorkload(value: string) {
    updateFilters({ sa: value })
    requestAnimationFrame(() => storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
  }

  // Same pattern, triggered from the drill drawer's "Filter the store list to
  // this SA" action — additionally closes the drawer first.
  function filterFromDrill(value: string) {
    updateFilters({ sa: value })
    setDrillSa(undefined)
    requestAnimationFrame(() => storeListRef.current?.scrollIntoView({ behavior: 'auto', block: 'start' }))
  }

  // Each SA renders individually — saRefs is per-person ("Last, First M." —
  // contains commas), never split a joined string back apart. Used in the
  // table cell, the expanded-row detail, and the DQ list — same treatment as
  // the McDo sibling (StoreShiftsClient.tsx). `e.stopPropagation()` matters
  // wherever a click on an ancestor row also has its own onClick (the store
  // row expands on click). When we can resolve BOTH the employee-profile page
  // (canViewEmployees) AND an employee_id for this ref, the name links to
  // that profile (new tab, so the filtered view here isn't lost) and a
  // separate small Filter-icon button carries the filter-to-SA action.
  // Otherwise the name itself is the filter button.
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

  // Shared coverage cell — desktop 'coverage' cell, the mobile card's
  // secondary slot, and the drill drawer's per-SA store list all render the
  // SAME markup so red-when-short/—-when-no-slots can never drift between
  // them. Mirrors the McDo sibling's renderCoverage.
  function renderCoverage(s: StoreRollup): ReactNode {
    return s.slotsTotal === 0 && s.slotsFilled === 0
      ? <span className="text-gray-300">—</span>
      : <span className={`tabular-nums ${s.slotsFilled < s.slotsTotal ? 'text-red-600 font-medium' : 'text-green-700'}`}>{s.slotsFilled}/{s.slotsTotal}</span>
  }

  // Shared basis badge — PS's fallback-basis concept (window / idof / none)
  // that McDo doesn't have. "No data" is a real, visible PS state, not an
  // edge case to hide.
  function renderBasis(s: StoreRollup): ReactNode {
    const m = BASIS_META[s.basis]
    return <span className={`inline-block rounded border px-1.5 py-0.5 text-xs ${m.tone}`}>{m.label}</span>
  }

  // Shared flags cell — desktop 'flags' cell, the mobile card's footer, and
  // the drill drawer's per-store list. PS's flags are a string-list shape
  // (not McDo's drift/vacancy/reliever-ratio badges).
  // (Which flags a store carries is psStoreFlags — the printed list reads it too.)
  function renderFlagsCell(s: StoreRollup): ReactNode {
    const flags = psStoreFlags(s)
    return flags.length
      ? <span className="flex flex-wrap gap-1">{flags.map((f) => <Badge key={f} variant="outline" className="text-xs">{f}</Badge>)}</span>
      : <span className="text-gray-300">—</span>
  }

  // The expanded-detail panel — ONE implementation shared by the desktop
  // table's expanded row and the mobile card's expandedContent slot, so the
  // two views can never drift into two copies of the same detail.
  function renderExpandedDetail(s: StoreRollup): ReactNode {
    return (
      <div className="grid gap-4 md:grid-cols-3">
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">Assigned guards</p>
          {s.guards.length === 0 ? <p className="text-sm text-gray-400">None assigned</p> : (
            <ul className="space-y-0.5 text-sm">
              {s.guards.map((g, i) => (
                <li key={i}>{g.name}{g.phone ? <a href={`tel:${g.phone}`} className="ml-1 text-blue-600 hover:underline">{g.phone}</a> : null}</li>
              ))}
            </ul>
          )}
          {phonesUnavailable && <p className="mt-1 text-xs text-amber-700">{PHONES_UNAVAILABLE_TEXT}</p>}
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">{AUTH_LABELS.authorizedToday}</p>
          <p className="text-sm">{s.authDayToday} day{s.authNightToday ? ` · ${s.authNightToday} night` : ''}</p>
          <p className="text-xs text-gray-500">Basis: {BASIS_META[s.basis].label}{s.relieverRatio ? ` · reliever ${s.relieverRatio}` : ''}</p>
          <p className="mt-1 text-xs text-gray-500">SA: {s.saRefs.length > 0 ? renderSaNames(s.saRefs) : '—'}</p>
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">Links</p>
          <Link href={`${BASE}/manpower`} className="block text-sm text-blue-600 hover:underline">Manpower →</Link>
          <Link href={mhd({ det: s.id })} className="block text-sm text-blue-600 hover:underline">Manhour Deviation →</Link>
        </div>
      </div>
    )
  }

  function renderCell(s: StoreRollup, colId: string): ReactNode {
    switch (colId) {
      case 'brand': return s.brand ?? 'Other'
      case 'area': return s.region
      case 'sa': return s.saRefs.length > 0 ? renderSaNames(s.saRefs, true) : <span className="text-gray-300">—</span>
      case 'city': return s.city ?? '—'
      case 'guard': {
        const g = s.guards[0]
        if (!g) return <span className="text-gray-300">—</span>
        return (
          <span>
            {g.name}
            {g.phone ? <a href={`tel:${g.phone}`} className="ml-1 text-blue-600 hover:underline">{g.phone}</a> : null}
            {s.guards.length > 1 ? <span className="ml-1 text-gray-400">+{s.guards.length - 1}</span> : null}
          </span>
        )
      }
      case 'authorized': return <span className="tabular-nums">{s.authDayToday + s.authNightToday}</span>
      case 'basis': return renderBasis(s)
      case 'relievers': return <span className="tabular-nums">{fmt1(s.netRelieverTotal)}</span>
      case 'coverage': return renderCoverage(s)
      case 'flags': return renderFlagsCell(s)
      default: return null
    }
  }

  // PDF export carries the CURRENT filters as a query string — the route
  // parses the same params via parsePsStoreFilters and filters the store
  // list/dq it renders to match. A fresh URLSearchParams (not the live URL)
  // so this never picks up unrelated params. Deliberately excludes `page` —
  // the PDF is the WHOLE filtered store list, not one page of it.
  const pdfHref = useMemo(() => {
    const sp = new URLSearchParams()
    applyPsStoreFilters(sp, filters)
    if (!auth.isToday) sp.set(AS_OF_PARAM, auth.asOf) // the PDF prints the same authorized-as-of figures
    const qs = sp.toString()
    return `${BASE}/store-shifts/pdf${qs ? `?${qs}` : ''}`
  }, [filters, auth.isToday, auth.asOf])

  function exportCsv() {
    const csv = toCsv<StoreRollup>([
      { header: 'Store', accessor: (s) => s.name },
      { header: 'Brand', accessor: (s) => s.brand ?? 'Other' },
      { header: 'Area', accessor: (s) => s.region },
      { header: 'SA', accessor: (s) => s.saRefs.map((r) => r.name).join(', ') },
      { header: 'City', accessor: (s) => s.city ?? '' },
      { header: 'Guard', accessor: (s) => s.guards[0]?.name ?? '' },
      // A failed phone read must not export as a blank "no phone on file" column.
      { header: 'Guard phone', accessor: (s) => s.guards[0]?.phone ?? (phonesUnavailable && s.slotsTotal > 0 ? PHONES_UNAVAILABLE_TEXT : '') },
      { header: AUTH_LABELS.authorizedTodayCsv, accessor: (s) => s.authDayToday + s.authNightToday },
      { header: 'Basis', accessor: (s) => BASIS_META[s.basis].label },
      { header: 'Reliever ratio', accessor: (s) => s.relieverRatio ?? '' },
      { header: 'Net relievers', accessor: (s) => fmt1(s.netRelieverTotal) },
      { header: 'Guards filled', accessor: (s) => s.slotsFilled },
      { header: 'Guards required', accessor: (s) => s.slotsTotal },
    ], filtered)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'planet-sports-store-shifts.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  const combinedDays = useMemo(() => buildTrendDays(trend.points, trend.live, trend.range, 'Combined'), [trend])
  const tile = (metric: TrendMetric) => tileTrend(combinedDays, metric, trend.range, trend.today)

  return (
    <div className="print-root space-y-4 p-4 md:p-6 print:p-0">
      <Suspense fallback={null}>
        <DqIdofSavedToast storeNames={storeNames} />
      </Suspense>
      <PrintOnlyHeader
        title="Planet Sports Stores — Shift Count"
        meta={[
          `Trend range: ${formatRangeLabel(trend.range.from, trend.range.to)} · Roster as of ${formatRangeLabel(trend.today, trend.today)}`,
          `IDOF authorization ${asOfText}`,
          // The Dashboard prints as one document (trend, tiles, tables) and the store list prints EVERY
          // filtered row (StorePrintTable), so this line says how many of the stores are on paper.
          `${filtered.length} of ${stores.length} stores match`,
          describePsStoreFilters(filters).length > 0 ? `Filters: ${describePsStoreFilters(filters).join(', ')} (summary tables cover all stores)` : 'No filters',
        ]}
      />
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <Button variant="outline" size="sm" className="ml-auto" onClick={() => window.print()}>
          <Printer className="size-4" /> Print
        </Button>
        <Button variant="outline" size="sm" asChild>
          <a
            href={pdfHref}
            target="_blank"
            rel="noopener"
            title={hasActiveFilters ? 'Export the filtered store list to PDF (summary tables cover all stores)' : 'Export the full store list to PDF'}
          >
            <FileDown className="size-4" /> {hasActiveFilters ? 'Export PDF (filtered)' : 'Export PDF'}
          </a>
        </Button>
      </div>

      <DateRangeBar from={trend.range.from} to={trend.range.to} today={trend.today} earliest={trend.earliest} adjusted={trend.adjusted} clampedToEarliest={trend.clampedToEarliest} />
      <ShiftTrendCard trend={trend} views={PS_TREND_VIEWS} regionOrder={PS_CONFIG.regions} combinedLabel="All areas" />
      <h2 className="pt-2 text-sm font-semibold text-gray-900">Live roster — today ({formatShortDatePHT(trend.today)})</h2>

      {/* KPI strip — day-only, no Night tile (spec §5). "Authorized posts" is authorized
          GUARDS (authPosts; history from the day the nightly job began stamping it);
          "Manned posts" is not snapshotted, so it carries no spark/note. */}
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
          icon={AlertTriangle} label="Vacancies" value={agg.vacancies}
          sub={`${agg.slotsTotal - agg.vacancies}/${agg.slotsTotal} posts filled`}
          tone={agg.vacancies > 0 ? 'red' : 'green'}
          {...tile('vacancies')}
        />
      </div>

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

      {/* Brand × Area matrix (spec §3/§5). Cells = authorized posts as of the chosen date. Click a cell to filter the
          (live, today's) store list. */}
      <SectionCard
        icon={Grid3x3}
        title="Brand × Area"
        hint={`Authorized posts ${asOfText} per brand and area. Click a cell to filter the store list below.`}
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
                      <td
                        key={a}
                        role="button"
                        tabIndex={0}
                        aria-label={`Filter store list to ${r.brand} in ${a}`}
                        title="Show these stores in the list below"
                        onClick={() => filterFromMatrix(a, r.brand)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); filterFromMatrix(a, r.brand) }
                        }}
                        className={`cursor-pointer px-3 py-1.5 text-right tabular-nums hover:bg-blue-50 focus-visible:bg-blue-50 focus-visible:outline-none ${n === 0 ? 'text-gray-300' : 'text-gray-800'}`}
                      >
                        {n === 0 ? '—' : n}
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

      <div ref={storeListRef} className="scroll-mt-4 space-y-6">
        <SaWorkloadTable rows={saWorkload} activeSa={filters.sa} onFilter={filterFromWorkload} onView={setDrillSa} manHours="auth" showNight={false} />
        <SectionCard
          icon={Store}
          title="Store list"
          className="print:hidden"
          action={
            <div className="flex flex-wrap items-center gap-2">
              {/* This toolbar is on-screen in the page's phone layout, so every
                  control here is a thumb target below md. Selects use the
                  TAP_SELECT_* family — WebKit ignores min-height on a native
                  <select>, so a min-h-[44px] would ship a 23px control to every
                  iPhone. The checkbox stays 16px; its LABEL is the real target. */}
              <Input value={qInput} onChange={(e) => handleQChange(e.target.value)} placeholder="Search store / city / SA…" className={`w-44 ${TAP_SELECT_MD}`} />
              <select value={areaSelectValue} onChange={(e) => updateFilters({ area: e.target.value })} className={`rounded border px-2 text-sm ${TAP_SELECT_MD}`}>
                <option value="all">All areas</option>
                {matrix.areas.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
              <select value={brandSelectValue} onChange={(e) => updateFilters({ brand: e.target.value })} className={`rounded border px-2 text-sm ${TAP_SELECT_MD}`}>
                <option value="all">All brands</option>
                {brandOptions.map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
              <select value={filters.sa} onChange={(e) => updateFilters({ sa: e.target.value })} className={`rounded border px-2 text-sm ${TAP_SELECT_MD}`} aria-label="Filter by SA">
                <option value="all">All SAs</option>
                {saOptions.hasUnassigned && <option value="none">No SA assigned</option>}
                {saOptions.names.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
              <label className={`flex items-center gap-1 text-sm text-gray-600 ${TAP_MD}`}>
                <input type="checkbox" checked={filters.issuesOnly} onChange={(e) => updateFilters({ issuesOnly: e.target.checked })} />
                Issues only
              </label>
              <label className={`flex items-center gap-1 text-sm text-gray-600 ${TAP_MD}`}>
                <input type="checkbox" checked={filters.noWindowOnly} onChange={(e) => updateFilters({ noWindowOnly: e.target.checked })} />
                No duty window
              </label>
              <ColumnControls columns={orderedForControls} value={colPrefs} onChange={updateColPrefs} dense={dense} onDenseChange={setDensePref} />
              <Button variant="outline" size="sm" className={TAP_MD} onClick={exportCsv}>Export CSV</Button>
            </div>
          }
        >
          <div className="mb-2 flex items-center justify-between text-sm text-gray-500">
            <span>{filtered.length} stores</span>
            {hasActiveFilters ? <Button variant="ghost" size="sm" onClick={clearFilters}>Clear filters</Button> : null}
          </div>
          {phonesUnavailable && orderedColumns.some((c) => c.id === 'guard') && (
            <p className="mb-2 text-xs text-amber-700">{PHONES_UNAVAILABLE_TEXT}</p>
          )}

          {/* Desktop table — hidden below md; BOTH layouts stay mounted (one
              is display:none) so the browser-smoke helpers can pick the live
              one via offsetParent !== null, matching the house pattern
              (StoreShiftsClient.tsx). */}
          <div className="hidden md:block overflow-x-auto border-t border-gray-100">
            <table className="w-full border-collapse text-sm">
              <thead className="bg-gray-50 shadow-[inset_0_-1px_0_#e5e7eb]">
                <tr>
                  <th className={`px-3 text-left font-medium text-gray-500 ${headPadY}`} />
                  <th
                    className={`cursor-pointer px-3 text-left font-medium text-gray-500 ${headPadY}`}
                    onClick={() => toggleSort('name')}
                  >
                    Store <SortIcon active={sortKey === 'name'} dir={sortDir} />
                  </th>
                  {orderedColumns.map((c) => (
                    <th
                      key={c.id}
                      className={`px-3 font-medium text-gray-500 ${headPadY} ${c.align === 'right' ? 'text-right' : 'text-left'} ${c.sortKey ? 'cursor-pointer' : ''}`}
                      title={c.id === 'authorized' ? AUTH_LABELS.headcountTip : undefined}
                      onClick={() => toggleSort(c.sortKey)}
                    >
                      {c.label}{c.sortKey ? <SortIcon active={sortKey === c.sortKey} dir={sortDir} /> : null}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.length === 0 ? (
                  <tr>
                    <td colSpan={orderedColumns.length + 2} className="px-3 py-8 text-center text-gray-500">
                      No stores match the filters.
                      {hasActiveFilters ? <Button variant="ghost" size="sm" className="ml-2" onClick={clearFilters}>Clear filters</Button> : null}
                    </td>
                  </tr>
                ) : pageRows.map((s) => (
                  <Fragment key={s.id}>
                    <tr
                      className="cursor-pointer border-b hover:bg-gray-50/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
                      tabIndex={0}
                      onClick={() => toggleExpand(s.id)}
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter' && e.key !== ' ') return
                        // The guard's tel: link inside this row doesn't stop
                        // propagation on click today (matches its existing
                        // behavior) — guard keydown anyway so Enter/Space on
                        // any future interactive child stays safe.
                        if ((e.target as HTMLElement).closest('button,a,input,textarea,[role="button"]')) return
                        e.preventDefault()
                        toggleExpand(s.id)
                      }}
                      aria-expanded={expanded.has(s.id)}
                    >
                      <td className={`px-3 ${cellPadY} text-gray-400`}>
                        {expanded.has(s.id) ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                      </td>
                      <td className={`px-3 ${cellPadY} font-medium text-gray-900`}>{s.name}</td>
                      {orderedColumns.map((c) => (
                        <td key={c.id} className={`px-3 ${cellPadY} ${c.align === 'right' ? 'text-right' : ''}`}>
                          {renderCell(s, c.id)}
                        </td>
                      ))}
                    </tr>
                    {expanded.has(s.id) ? (
                      <tr className="border-b bg-gray-50/40">
                        <td colSpan={orderedColumns.length + 2} className="px-6 py-3">
                          {renderExpandedDetail(s)}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile card list — md:hidden, same `pageRows`/`expanded` state
              as the table above so filtering, sorting, pagination and
              expansion stay in lockstep across breakpoints. */}
          <div className="md:hidden border-t border-gray-100">
            <div className="flex items-center gap-2 px-4 py-2">
              <label className="inline-flex items-center gap-1.5 text-xs text-gray-600">
                <span className="text-gray-500">Sort</span>
                <select
                  value={sortKey}
                  onChange={(e) => toggleSort(e.target.value as SortKey)}
                  aria-label="Sort stores by"
                  className={`text-base px-2 rounded border border-gray-300 bg-white text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_SELECT_MD}`}
                >
                  {storeColumns.filter((c) => c.sortKey).map((c) => (
                    <option key={c.sortKey} value={c.sortKey}>{c.label}</option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() => toggleSort(sortKey)}
                aria-label={sortDir === 1 ? 'Sort ascending — tap for descending' : 'Sort descending — tap for ascending'}
                title={sortDir === 1 ? 'Ascending' : 'Descending'}
                className={`inline-flex items-center justify-center rounded border border-gray-300 bg-white text-gray-600 hover:bg-gray-50 ${TAP_ICON_MD}`}
              >
                {sortDir === 1 ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
              </button>
            </div>
            {pageRows.length === 0 ? (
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
                          <p className="text-gray-500">{s.brand ?? 'Other'} · {s.region}{s.city ? ` · ${s.city}` : ''}</p>
                          <p className="text-gray-700">
                            {authStoreLabel}: <span className="tabular-nums">{s.authDayToday + s.authNightToday}</span>
                            {' · '}
                            {renderBasis(s)}
                          </p>
                          <p className="text-gray-500">Relievers: <span className="tabular-nums">{fmt1(s.netRelieverTotal)}</span></p>
                          <p className="text-gray-500">SA: {s.saRefs.length > 0 ? renderSaNames(s.saRefs, true) : '—'}</p>
                        </div>
                      }
                      footer={renderFlagsCell(s)}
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
            filtered row (the on-screen list is paginated and wider than A4). */}
        <StorePrintTable phonesUnavailable={phonesUnavailable} rows={filtered} columns={printColumns} options={{ fmtNum: fmt1, flags: psStoreFlags, basisLabel: (b) => BASIS_META[b].label }} />
      </div>

      {/* Per-SA drill drawer — opened from an SA workload row's view
          icon. `drillDown` is null while closed. */}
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
                            <p className="text-xs text-gray-500">{s.brand ?? 'Other'} · {s.region}{s.city ? ` · ${s.city}` : ''}</p>
                            <p className="text-xs text-gray-600">
                              {authStoreLabel}: <span className="tabular-nums">{s.authDayToday + s.authNightToday}</span> · {renderBasis(s)}
                            </p>
                            <div className="mt-1">{renderFlagsCell(s)}</div>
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
                          <Badge variant="outline" className={`mr-1 font-medium ${DQ_KIND_META[d.kind].color}`}>{DQ_KIND_META[d.kind].label}</Badge>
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

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Contracted man-hours / day (day-only) */}
        <SectionCard icon={Clock} title="Contracted man-hours / day" hint={`Scheduled vs IDOF-authorized ${asOfText}`}>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="py-1.5">Area</th>
                <th className="py-1.5 text-right">{sched(AUTH_LABELS.scheduledManHours)}</th>
                <th className="py-1.5 text-right">{AUTH_LABELS.authorizedManHours}</th>
                <th className="py-1.5 text-right">Δ</th>
              </tr>
            </thead>
            <tbody>
              {/* rows = today's regions ∪ the as-of cohort's (a closed-since store can sit in a region no current store does) */}
              {mergeManHourRows(PS_CONFIG.regions, agg.manHours, auth.authManHours).map((r) => {
                const m = { region: r.region, cell: r.scheduled }
                const authTotal = r.authorized.total
                const delta = Math.round(m.cell.total) - Math.round(authTotal)
                const combined = m.region === 'Combined'
                return (
                  <tr key={m.region} className={`border-b last:border-0 ${combined ? 'bg-amber-50/60 font-semibold' : ''}`}>
                    <td className="py-1.5">{m.region}</td>
                    <td className="py-1.5 text-right tabular-nums">{m.cell.total.toLocaleString('en-PH')}</td>
                    <td className="py-1.5 text-right tabular-nums">{Math.round(authTotal).toLocaleString('en-PH')}</td>
                    <td className={`py-1.5 text-right tabular-nums ${deltaTone(delta, auth.isToday)}`}>{deltaText(delta)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <WindowCoverageNote
            coverage={coverage} isToday={auth.isToday} canEdit={canEditMasterLists} canFill={canEditMasterLists && !!fixContext}
            sites={backfillSitesByGroup.get('idof_no_window') ?? []} dayOnly={PS_CONFIG.dayOnly} onShowStores={showMissingWindowStores}
            clientKey="ps"
          />
          {tempNote && <p className="mt-2 text-xs text-gray-500">{tempNote}</p>}
          <p className="mt-2 text-xs text-gray-400">{manHoursHint(auth.asOf)}</p>
        </SectionCard>

        {/* Required relievers (day-only: Total, no NS split) */}
        <SectionCard icon={Users} title="Required relievers" hint={relieversHint(asOfText)}>
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="py-1.5">Area</th>
                <th className="py-1.5 text-right">Relievers</th>
              </tr>
            </thead>
            <tbody>
              {auth.relievers.map((r) => (
                <tr key={r.region} className={`border-b last:border-0 ${r.region === 'Combined' ? 'bg-amber-50/60 font-semibold' : ''}`}>
                  <td className="py-1.5">{r.region}</td>
                  <td className="py-1.5 text-right tabular-nums">{fmt1(r.cell.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {auth.relieverByRatio.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {auth.relieverByRatio.map((rb) => (
                <Badge key={rb.ratio} variant="outline" className="text-xs">
                  {rb.ratio}: {rb.stores} sites → {fmt1(rb.reliever)} relievers
                </Badge>
              ))}
            </div>
          ) : null}
        </SectionCard>
      </div>

      {windowedStores.length > 0 ? (
        <SectionCard
          icon={GitCompareArrows}
          title="Scheduled vs IDOF-authorized"
          hint={`${windowedStores.length} site(s) with an explicit duty window · authorized ${asOfText}`}
        >
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b text-left text-gray-500">
                  <th className="py-1.5">Store</th>
                  <th className="py-1.5">Area</th>
                  <th className="py-1.5">Window</th>
                  <th className="py-1.5 text-right">{sched('Window hrs')}</th>
                  <th className="py-1.5 text-right" title={AUTH_LABELS.headcountTip}>{AUTH_LABELS.authorizedHeadcount}</th>
                </tr>
              </thead>
              <tbody>
                {windowedStores.map((s) => (
                  <tr key={s.id} className="border-b last:border-0">
                    <td className="py-1.5 font-medium text-gray-900">{s.name}</td>
                    <td className="py-1.5">{s.region}</td>
                    <td className="py-1.5 tabular-nums">{s.dayWindow ?? '—'}</td>
                    <td className="py-1.5 text-right tabular-nums">{s.dayHours ?? '—'}</td>
                    {/* dayDrift compares TODAY's window with TODAY's ledger — it says nothing about a past date, so it only colours when the view is today. */}
                    <td className={`py-1.5 text-right tabular-nums ${auth.isToday && s.dayDrift ? 'text-red-600' : ''}`}>{authDayById.get(s.id) ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-gray-400">
            IDOF-basis stores have no explicit schedule to reconcile and are omitted here.
          </p>
        </SectionCard>
      ) : null}

      {dq.length > 0 ? (
        <Card className="overflow-hidden border-amber-200">
          <button
            onClick={() => setDqOpen((o) => !o)}
            className="flex w-full items-center justify-between gap-2 bg-amber-50/70 px-4 py-3 text-left"
          >
            <span className="flex items-center gap-2 text-sm font-semibold text-amber-900">
              <TriangleAlert className="h-4 w-4" />
              Data quality — {dq.length} item{dq.length === 1 ? '' : 's'} to reconcile
            </span>
            {dqOpen ? <ChevronDown className="h-4 w-4 text-amber-700" /> : <ChevronRight className="h-4 w-4 text-amber-700" />}
          </button>
          {dqOpen ? (
            <div className="space-y-3 p-4">
              {/* grouped missing-windows callout (fallback-basis); admin-only bulk backfill dialog */}
              {grouped.groups.map((g) => (
                <div key={g.kind} className="rounded border border-amber-200 bg-amber-50/40 p-3">
                  <div className="flex w-full items-center justify-between gap-2">
                    <button
                      onClick={() => setGroupOpen((o) => !o)}
                      className="flex flex-1 items-center justify-between text-left text-sm font-medium text-amber-900"
                    >
                      <span>{g.label}</span>
                      {groupOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                    </button>
                    {canEditMasterLists && g.items.length > 0 ? (
                      <BackfillWindowsDialog
                        sites={backfillSitesByGroup.get(g.kind) ?? []}
                        dayOnly={PS_CONFIG.dayOnly}
                        clientKey="ps"
                      />
                    ) : null}
                  </div>
                  {g.kind === 'idof_no_window' && canEditMasterLists && g.items.length > 0 ? (
                    <div className="mt-2"><AskSasButton client="ps" targets={askTargets} alreadyAsked={distinctStores(askedPairs)} /></div>
                  ) : null}
                  {groupOpen ? (
                    <ul className="mt-1.5 space-y-1">
                      {g.items.map((it, i) => (
                        <DqIssueRow
                          key={`${it.detId}-${it.shift}-${i}`}
                          store={it.store}
                          storeHref={canViewDetachments ? `/dashboard/admin/clients/detachments/${it.detId}` : `${BASE}/manpower`}
                          region={it.region}
                          detail={it.detail}
                          manhourHref={null}
                          sa={it.saRefs.length > 0 ? renderSaNames(it.saRefs) : <span className="text-gray-400">no SA</span>}
                          fix={
                            <DqFixButton
                              fix={fixContext?.fixes[dqFixKey(it)]}
                              drift={fixContext?.driftingStores[`${it.detId}:${it.shift === 'day' ? 'ds' : 'ns'}`]}
                              dayOnly={PS_CONFIG.dayOnly}
                              today={fixContext?.today}
                              alreadyAsked={fixContext?.backfill[it.detId]?.asked?.[it.shift]}
                              canEditMasterLists={canEditMasterLists}
                              canEditClients={canEditClients}
                              canViewDetachments={canViewDetachments}
                            />
                          }
                        />
                      ))}
                    </ul>
                  ) : null}
                </div>
              ))}

              {/* per-site anomalies (flat) */}
              {[...flatByKind.entries()].map(([kind, items]) => (
                <div key={kind}>
                  <div className="mb-1 flex items-center gap-2">
                    <Badge variant="outline" className={`text-xs font-medium ${DQ_KIND_META[kind].color}`}>{DQ_KIND_META[kind].label}</Badge>
                    <span className="text-xs text-gray-400">{items.length}</span>
                  </div>
                  <ul className="mt-1.5 space-y-1">
                    {items.map((it, i) => (
                      <DqIssueRow
                        key={`${it.detId}-${it.shift}-${i}`}
                        store={it.store}
                        storeHref={canViewDetachments ? `/dashboard/admin/clients/detachments/${it.detId}` : `${BASE}/manpower`}
                        region={it.region}
                        detail={it.detail}
                        manhourHref={it.kind === 'hours_drift' ? mhd({ det: it.detId, shift: it.shift }) : null}
                        sa={it.saRefs.length > 0 ? renderSaNames(it.saRefs) : <span className="text-gray-400">no SA</span>}
                        fix={
                          <DqFixButton
                            fix={fixContext?.fixes[dqFixKey(it)]}
                            drift={fixContext?.driftingStores[`${it.detId}:${it.shift === 'day' ? 'ds' : 'ns'}`]}
                            dayOnly={PS_CONFIG.dayOnly}
                            today={fixContext?.today}
                            alreadyAsked={fixContext?.backfill[it.detId]?.asked?.[it.shift]}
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
                {fixContext ? 'Use Fix on a row, or fix' : 'Fix'} windows / IDOF on the <Link href={`${BASE}/manpower`} className="underline">Manpower</Link> tab, or use
                {' '}<strong>Backfill windows</strong> above for a quick bulk fill; counts here update on reload.
              </p>
            </div>
          ) : null}
        </Card>
      ) : null}
    </div>
  )
}
