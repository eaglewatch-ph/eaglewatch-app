// app/dashboard/reports/securityassistant/critical-incident/stats/CiStatsDashboard.tsx
'use client'
import { use, useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { parseCiStatsParams, serializeCiStatsParams, allowedStages, type CiStatsParams } from '@/lib/ci-stats/params'
import { buildSummary, summaryToMarkdown } from '@/lib/ci-stats/summary'
import { notableChanges } from '@/lib/ci-stats/insights'
import { compareHasNoPriorData, searchForAction } from '@/lib/stats/all-range'
import { kpiDeltas } from '@/lib/ci-stats/deltas'
import { fmtInt, fmtPct, fmtDays, NBSP, STAGE_BG } from '@/lib/ci-stats/format'
import { SECTION_IDS, SECTION_LABEL, SECTION_HINT, INTERNAL_SECTIONS, readOpenSections, writeOpenSections, defaultOpenSections, type SectionId } from '@/lib/ci-stats/sections'
import { parseCiView, serializeCiView, type CiView, type CiDrill } from '@/lib/ci-stats/view'
import { viewerFlags, type CiViewer } from '@/lib/ci-stats/scope'
import { STAGES, type Targets, type CiStatsNow } from '@/lib/ci-stats/types'
import { STAGE_LABEL } from '@/lib/ci-stats/format'
import type { CiStatsOptions } from '@/lib/ci-stats/options'
import type { AssignableUser } from '../assign-actions'
import { assignIncident } from '../assign-actions'
import { getCiStatsAction, getCiStatsNowAction } from './actions'
import { useTieredStats } from '@/lib/stats/tiered-store'
import { CardBoundary } from '@/components/stats/CardBoundary'
import { BAR_TRACK } from '@/components/stats/bar-track'
import { StatsBasisProvider } from '@/components/stats/BasisProvider'
import { ciCardBasis, ciPageBasis } from '@/lib/ci-stats/basis'
import { TieredSection } from '@/components/stats/TieredSection'
import {
  CI_KEYS_BY_SECTION, CI_SHELL_KEYS, CI_CORE_KEYS, CI_ABOVE_FOLD_KEYS, CI_COMPARE_KEYS,
  CI_INSIGHT_KEYS, CI_SUMMARY_KEYS,
} from '@/lib/ci-stats/keys'
import type { CiStatsForViewer, CiStatsForViewerShape, CiStatsNowForViewer } from '@/lib/ci-stats/viewer-projection'
import { KpiTile } from '@/components/uir-stats/KpiTile'
import { SummaryCard } from '@/components/uir-stats/SummaryCard'
import { ChartCard } from '@/components/stats/ChartCard'
import { StatusStack } from '@/components/uir-stats/StatusStack'
import { TypeMatrix } from '@/components/uir-stats/TypeMatrix'
import { RiskByPeriod } from '@/components/uir-stats/RiskByPeriod'
import { CiStatsFilterBar } from '@/components/ci-stats/CiStatsFilterBar'
import type { CiChipKey } from '@/components/ci-stats/CiFilterChips'
import { CaseBoard } from '@/components/ci-stats/CaseBoard'
import { OwnerWorkload } from '@/components/ci-stats/OwnerWorkload'
import { AgeBuckets } from '@/components/ci-stats/AgeBuckets'
import { DigestCard } from '@/components/ci-stats/DigestCard'
import { CiPeriodChart } from '@/components/ci-stats/CiPeriodChart'
import { DEFAULT_PERIOD_MODE, parsePeriodMode, type PeriodMode } from '@/lib/ci-stats/period-bars'
import { RatingHistogram } from '@/components/ci-stats/RatingHistogram'
import { Quadrant } from '@/components/ci-stats/Quadrant'
import { GuardCtrlByType } from '@/components/ci-stats/GuardCtrlByType'
import { CctvFunnel } from '@/components/ci-stats/CctvFunnel'
import { CctvOutstanding } from '@/components/ci-stats/CctvOutstanding'
import { CctvByType } from '@/components/ci-stats/CctvByType'
import { CctvByPeriod } from '@/components/ci-stats/CctvByPeriod'
import { TtrHistogram } from '@/components/ci-stats/TtrHistogram'
import { FlowChart } from '@/components/ci-stats/FlowChart'
import { ResolutionByBand } from '@/components/ci-stats/ResolutionByBand'
import { DeliveryStatus } from '@/components/ci-stats/DeliveryStatus'
import { LagCard } from '@/components/ci-stats/LagCard'
import { TargetsCard } from '@/components/ci-stats/TargetsCard'
import { SitesCard } from '@/components/ci-stats/SitesCard'
import { FilingLagHistogram } from '@/components/ci-stats/FilingLagHistogram'
import { EvidenceBySite } from '@/components/ci-stats/EvidenceBySite'
import { BySaSection } from '@/components/ci-stats/BySaSection'
import { useCiSaRates } from '@/components/uir-stats/useCiSaRates'
import { CalibrationCard } from '@/components/ci-stats/CalibrationCard'
import { ByResolverTable } from '@/components/ci-stats/ByResolverTable'
import { EffortCard } from '@/components/ci-stats/EffortCard'
import { ReportContents, PAGES } from '@/components/ci-stats/ReportContents'
import { DataQualityList, dataQualityRows } from '@/components/ci-stats/DataQualityList'
import { ExportsCard } from '@/components/ci-stats/ExportsCard'
import { CiDetailPanel } from '@/components/ci-stats/CiDetailPanel'
import { TypesPareto } from '@/components/ci-stats/TypesPareto'
import { AreaCityBars } from '@/components/stats/AreaCityBars'
import { RegionPcBars } from '@/components/stats/RegionPcBars'
import { RepeatSitesTable } from '@/components/stats/RepeatSitesTable'
import { CalendarHeatmap } from '@/components/stats/CalendarHeatmap'
import { HeatmapGrid } from '@/components/stats/HeatmapGrid'
import { DowBars } from '@/components/stats/DowBars'
import { QualityGauges } from '@/components/stats/QualityGauges'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'

/** Tier 2, handed over as an un-awaited promise by the server component.
 *  `CiStatsForViewer` rather than `Partial<CiStatsResult>`: this is a
 *  server->client boundary, and only lib/ci-stats/viewer-projection.ts can
 *  produce that type, so page.tsx cannot hand over an unredacted tier. */
export type CiDeferredTier =
  | { current: CiStatsForViewer; previous: CiStatsForViewer | null }
  | { error: string }

export type CiDashboardProps = {
  /** Tier 0, the live board. `CiStatsNowForViewer` for the same reason `shell`
   *  is `CiStatsForViewer`: this is a server->client boundary, and only
   *  lib/ci-stats/viewer-projection.ts can mint that type. The projection it
   *  comes through is an identity today — the brand is the mechanism. */
  initialNow: CiStatsNowForViewer
  /** Tier 1: the keys every render needs, already awaited on the server — and
   *  projected for the viewer, same as `deferred`. */
  shell: CiStatsForViewer
  deferred: Promise<CiDeferredTier>
  initialSearch: string
  options: CiStatsOptions
  targets: Targets
  assignableUsers: AssignableUser[]
  viewer: CiViewer
  // Server-computed (todayPHT()) — never derive it from the device clock here,
  // or the server HTML and a skewed phone clock can disagree and fail
  // hydration.
  today: string
  /** Server-computed: PHT date of the earliest incident the viewer can see (the All chip's start), or null when unknown. */
  allStart?: string | null
  /** Server-computed (ciRatesAudience): false when the CI review switch or the viewer's scope rules out per-SA AI rates. A network hint, never the gate. */
  aiRatesHint: boolean
}

/** The shell + tier 2 together: what a filter change re-fetches in one call. */
const FIRST_PAINT_KEYS = [...CI_SHELL_KEYS, ...CI_ABOVE_FOLD_KEYS]

function TextSkeleton({ lines: n }: { lines: number }) {
  return (
    <div aria-busy="true" aria-live="polite" className="grid grid-cols-1 gap-2 rounded-xl border bg-white p-4">
      <span className="sr-only">Loading…</span>
      {Array.from({ length: n }, (_, i) => (
        <div key={i} className="h-3 animate-pulse rounded bg-gray-100" style={{ width: `${92 - i * 9}%` }} />
      ))}
    </div>
  )
}
const STATS = '/dashboard/reports/securityassistant/critical-incident/stats'
const CHIP_TO_PATCH: Record<CiChipKey, (p: CiStatsParams) => Partial<CiStatsParams>> = {
  range: () => ({}), basis: (p) => ({ basis: 'incident', stage: allowedStages('incident').filter((s) => p.stage.includes(s)) }), stage: (p) => ({ stage: allowedStages(p.basis) }), risk: () => ({ risk: null }), crit: () => ({ crit: [1, 10] }),
  client: () => ({ client: null, region: null, pc: null }), area: () => ({ area: null }), city: () => ({ city: null }), region: () => ({ region: null }), pc: () => ({ pc: null }), det: () => ({ det: null }),
  sa: () => ({ sa: null }), owner: () => ({ owner: null }), resolver: () => ({ resolver: null }), type: () => ({ type: null }), cctv: () => ({ cctv: null }), photos: () => ({ photos: null }), video: () => ({ video: null }),
}

/**
 * The six quality gauges, and what each one narrows the page to. `false` is the GAP in
 * every case — the reports missing that evidence — which is both the actionable set and
 * the polarity `photos` and `video` already carried here. The CCTV gauge is the one
 * measured against its own denominator (forms are owed only where footage was
 * requested), so its gap is a `cctv` value rather than a flag.
 *
 * Kept as one table because three readers have to agree about it: which gauges are
 * drawn, which are lit, and what a pick does. They were three separate ternaries.
 */
const GAUGE_KEYS = ['filed24', 'photos', 'video', 'gps', 'time', 'cctvform'] as const
type GaugeKey = (typeof GAUGE_KEYS)[number]

function gaugeActive(key: GaugeKey, p: CiStatsParams): boolean {
  switch (key) {
    case 'filed24': return p.filed24 === false
    case 'photos': return p.photos === false
    case 'video': return p.video === false
    case 'gps': return p.gps === false
    case 'time': return p.timeSpent === false
    case 'cctvform': return p.cctv === 'no_form'
  }
}

/** The patch that turns a gauge on, or — if it is already on — off. */
function gaugeToggle(key: string, p: CiStatsParams): Partial<CiStatsParams> {
  const on = gaugeActive(key as GaugeKey, p)
  switch (key as GaugeKey) {
    case 'filed24': return { filed24: on ? null : false }
    case 'photos': return { photos: on ? null : false }
    case 'video': return { video: on ? null : false }
    case 'gps': return { gps: on ? null : false }
    case 'time': return { timeSpent: on ? null : false }
    case 'cctvform': return { cctv: on ? null : 'no_form' }
  }
}

export default function CiStatsDashboard({ initialNow, shell, deferred, initialSearch, options, targets, assignableUsers, viewer, today, allStart = null, aiRatesHint }: CiDashboardProps) {
  const { writeParams } = useUrlParams()
  const flags = viewerFlags(viewer)
  const ownFiled = useMemo(() => new Set(viewer.ownFiledIds), [viewer.ownFiledIds])
  const [params, setParams] = useState<CiStatsParams>(() => parseCiStatsParams(new URLSearchParams(initialSearch), today))
  const [now, setNow] = useState<CiStatsNow>(initialNow)
  // Compare is off while the window before this one ends before the earliest record (an All range always does): every
  // figure would read as a change from zero. The toggle keeps its state and the filter bar says why nothing compares.
  const cmp = params.cmp && !compareHasNoPriorData(params.from, allStart)
  // Per-SA AI rates for the page's range, requested ONCE here (not inside the lazy people section, which can
  // mount and unmount). Off when the server hint is false: no request at all.
  const saRates = useCiSaRates(params.from, params.to, aiRatesHint)
  // A failed board refresh must SAY so: the numbers on screen are the previous filters'.
  const [boardError, setBoardError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // The page hands over its FULL query (view/split included); load() records the filters-only serialization. Both sides of
  // every comparison use the filters-only form, or ?view=/?split= in the URL makes them differ for good and the deferred
  // tier-2 payload of every later render is dropped.
  const initialKey = useMemo(() => serializeCiStatsParams(parseCiStatsParams(new URLSearchParams(initialSearch), today), today).toString(), [initialSearch, today])
  const lastSearch = useRef(initialKey)
  // What the actions receive for lastSearch: without cmp while there is nothing to compare against (the toggle and the URL keep it).
  // Derived on EVERY render from the current allStart, not stored when a load ran: the dashboard is not keyed on the client,
  // so a client switch hands it a new allStart while the last load's string was cut with the old client's.
  const actionSearch = useRef(initialKey)
  actionSearch.current = searchForAction(lastSearch.current, params.from, allStart)

  // The tiered store. Every tier call goes through the same server action, which
  // re-resolves the viewer's role and scope -- `keys` is the only thing that varies.
  const fetchKeys = useCallback(async (keys: string[]) => {
    const res = await getCiStatsAction(actionSearch.current, keys)
    if ('error' in res) throw new Error(res.error)
    return res.data
  }, [])
  // The store's result type is the PROJECTED shape: identical to CiStatsResult
  // except that the admin-only delivery fields read as possibly-undefined, so a
  // card that reads one without gating is a type error rather than a leak.
  const store = useTieredStats<CiStatsForViewerShape, SectionId>({
    initial: { current: shell, previous: null },
    keysBySection: CI_KEYS_BY_SECTION,
    compareKeys: CI_COMPARE_KEYS,
    comparing: cmp,
    fetchKeys,
  })
  const { merge, requestKeys } = store

  // A client switch can make compare eligible (an earlier first incident) with nothing in hand for the window before:
  // sections only ask when they scroll into view, so
  // ask for the compare keys here, with cmp (see actionSearch). Not on mount, and not for a toggle (load() re-asks).
  const seenAllStart = useRef(allStart)
  useEffect(() => {
    if (seenAllStart.current === allStart) return
    seenAllStart.current = allStart
    if (cmp) requestKeys(CI_COMPARE_KEYS)
  }, [allStart, cmp, requestKeys])

  // Tier 2 lands here, and only for the search it was issued under: a viewer who changes
  // a filter within the first second would otherwise have the old window's summary merged
  // in underneath the new one.
  useEffect(() => {
    let alive = true
    void deferred.then((res) => {
      if (!alive || lastSearch.current !== initialKey) return
      if ('error' in res) setError(res.error)
      else merge(res)
    })
    return () => { alive = false }
  }, [deferred, initialKey, merge])

  const [openSections, setOpenSections] = useState<Set<SectionId>>(() => defaultOpenSections(viewer.isAdmin))
  useEffect(() => { setOpenSections(readOpenSections(viewer.isAdmin)) }, [viewer.isAdmin])
  const setOpen = (n: Set<SectionId>) => { setOpenSections(n); writeOpenSections(n) }
  const toggleSection = (id: SectionId) => { const n = new Set(openSections); n.has(id) ? n.delete(id) : n.add(id); setOpen(n) }
  const expandAll = () => setOpen(new Set(SECTION_IDS)); const collapseAll = () => setOpen(new Set())
  const jumpTo = (id: SectionId) => { if (!openSections.has(id)) setOpen(new Set(openSections).add(id)); requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' })) }

  // SHALLOW, for the same reason as UirStatsDashboard's setView: `page.tsx` never reads
  // `view` (it only echoes the query back as `initialSearch`, which restores the panel on
  // a reload) and CiDetailPanel fetches its own rows through a server action, so a full
  // navigation buys nothing — and on a force-dynamic page it holds the address bar back
  // until the flight payload lands, drifting the URL away from the panel that is already
  // on screen. Not caught here by a test the way UIR was; found by reading the sibling.
  // `load()` below keeps navigating: its params DO change what the server returns.
  const [view, setViewState] = useState<CiView | null>(() => parseCiView(new URLSearchParams(initialSearch).get('view')))
  const setView = (v: CiView | null) => { setViewState(v); writeParams((q) => { const enc = serializeCiView(v); if (enc) q.set('view', enc); else q.delete('view') }, { push: true, shallow: true }) }
  // The period card's split. SHALLOW and REPLACE for the same reason `view` is shallow —
  // no server component reads it — but without the history entry: a display toggle is not
  // a place to come Back to, whereas opening the drawer is.
  //
  // It is URL state rather than local state inside CiPeriodChart because CiDetailPanel
  // needs it. The drawer's rows are the chart's slices, and the keys it must fetch depend
  // on the split; while the split was local the panel could only list bare periods, so a
  // segment drilled one step deeper than the row beside it.
  const [periodMode, setPeriodModeState] = useState<PeriodMode>(() => parsePeriodMode(new URLSearchParams(initialSearch).get('split')))
  // The key is spelled OUT here, not read off a constant: `lint:shallow-params` judges a
  // write by the key it can see, and a computed one comes back `dynamic-key` — unjudged,
  // which is exactly the blindness that lets a server-read param get written shallow.
  // lib/ci-stats/period-bars.ts documents the param; its test pins the spelling.
  const setPeriodMode = (m: PeriodMode) => {
    setPeriodModeState(m)
    writeParams((q) => { if (m === DEFAULT_PERIOD_MODE) q.delete('split'); else q.set('split', m) }, { shallow: true })
  }
  const openView = (card: string) => setView({ card, drill: [] })
  const openDrill = (card: string, key: CiView['drill'][number]['key'], value: string) => setView({ card, drill: [{ key, value }] })
  // The multi-step form. A flow-card bar is TWO steps — the `bar` marker naming which
  // series was clicked, then the period — and the marker has to come first, because
  // `seriesDrillHit` resolves the first match in TRAIL order. Same signature the UIR
  // dashboard's `openDrill` has, which is why the waterfall could take it directly.
  // Stable identity for the memoised charts. setView closes over this render's writeParams, so read it
  // through a ref refreshed every render rather than freezing the mount-time one.
  const setViewRef = useRef(setView)
  setViewRef.current = setView
  const openDrillPath = useCallback((card: string, drill: CiDrill[]) => setViewRef.current({ card, drill }), [])

  // A refetch keeps the previous numbers visible at reduced opacity (no skeleton flash, spec §7). The board and the period sections refetch together.
  // A change of the DATE RANGE (chip, start/end box, the range chip's x, Reset, "Filter page to this") is a place
  // to come Back to, so it PUSHES a history entry: Back steps through the ranges picked, Forward steps on again.
  // Every other filter keeps REPLACE (a toggle is not a destination). It still NAVIGATES, never shallow: page.tsx
  // reads from/to/by server-side. The popstate handler passes { push: false } -- restoring an entry must not add one.
  // Read the range being left off a ref: `load` is memoised and must not close over a stale `params`.
  const paramsRef = useRef(params)
  paramsRef.current = params
  const load = useCallback((next: CiStatsParams, opts?: { clearView?: boolean; push?: boolean }) => {
    const cur = paramsRef.current
    const push = opts?.push ?? (next.from !== cur.from || next.to !== cur.to)
    const search = serializeCiStatsParams(next, today).toString()
    // `view` and the period split are CLIENT state that this rewrite must not sweep away:
    // `search` is the serialized filter params and carries neither, so anything not
    // spared here is dropped on the next filter change. The split going missing was
    // invisible on the chart (component state survives the navigation) and visible only
    // in the URL and on a reload — the shape a shareable link gets wrong.
    const keep = new Set(['view', 'split'])
    writeParams((q) => { Array.from(q.keys()).forEach((k) => { if (!keep.has(k)) q.delete(k) }); new URLSearchParams(search).forEach((v, k) => q.set(k, v)); if (opts?.clearView) q.delete('view') }, { push })
    // The drawer is controlled by `view` STATE; the URL is only its mirror. Deleting the
    // param without clearing the state left the panel open on top of the page it had just
    // narrowed, still re-applying its own trail — so "Filter page to this" could be
    // pressed twice and narrow twice — while the URL claimed no drawer was open, and a
    // reload then closed it. One assignment, next to the delete it belongs with.
    if (opts?.clearView) setViewState(null)
    const forAction = searchForAction(search, next.from, allStart)
    lastSearch.current = search; setParams(next); setError(null); setBoardError(null)
    startTransition(async () => {
      try {
        // One call re-fetches the shell AND tier 2; store.reset then re-runs every section
        // the viewer had already scrolled to, so a filter change does not blank the page
        // below the fold and make them scroll it back into view.
        const [a, b] = await Promise.all([getCiStatsAction(forAction, FIRST_PAINT_KEYS), getCiStatsNowAction(search)])
        if (lastSearch.current !== search) return
        if ('error' in a) setError(a.error); else store.reset(a.data)
        // The board's failure needs its own arm. `b` RESOLVES with `{ error }` rather than
        // rejecting, so the outer catch never sees it, and `if ('ok' in b)` alone just
        // skipped setNow -- leaving the PREVIOUS filters' board rendered at full opacity
        // next to freshly-filtered period cards, indistinguishable from a success.
        if ('ok' in b) setNow(b.data)
        else setBoardError(b.error)
      } catch (e) { setError(actionFailureText(e, 'Could not load statistics. Check your connection and retry.')) }
    })
  }, [today, allStart, writeParams, store])
  // Two bugs found live, both fixed here:
  // 1. Read window.location directly, NOT readParams(): readParams() resolves through
  //    useUrlParams' optimistic "what the URL is BECOMING" tracker, built for our own
  //    forward writes racing an in-flight RSC navigation. On a real Back/Forward the
  //    browser has already changed location.search by the time popstate fires, but the
  //    tracker doesn't know that and hands back the pre-back query.
  // 2. The listener itself must be a STABLE function for the component's lifetime, via
  //    a ref, not re-subscribed on every `load` identity change (`load` is new whenever
  //    `writeParams` is, i.e. on every URL change — which includes the very navigation
  //    Back/Forward causes). A listener attached in a `useEffect([load, today])` gets torn
  //    down and rebuilt as a SIDE EFFECT of the popstate-triggered re-render itself; per the
  //    DOM spec a listener removed from the target before the browser's dispatch loop
  //    reaches it is silently skipped for that dispatch — so the very popstate that should
  //    have run it is the one event it never sees. Found live: URL correctly walked back
  //    to the parent view, but the breadcrumb and panel silently kept showing the drilled
  //    child until dismissed and reopened.
  const onPopRef = useRef<() => void>(() => {})
  onPopRef.current = () => { const q = new URLSearchParams(window.location.search); setViewState(parseCiView(q.get('view'))); setPeriodModeState(parsePeriodMode(q.get('split'))); load(parseCiStatsParams(q, today), { push: false }) }
  useEffect(() => { const onPop = () => onPopRef.current(); window.addEventListener('popstate', onPop); return () => window.removeEventListener('popstate', onPop) }, [])

  const onChange = (patch: Partial<CiStatsParams>) => load({ ...params, ...patch })
  const onRemove = (k: CiChipKey) => { if (k === 'range') { const d = parseCiStatsParams(new URLSearchParams(''), today); return load({ ...params, from: d.from, to: d.to, by: d.by }) } load({ ...params, ...CHIP_TO_PATCH[k](params) }) }
  const onReset = () => load(parseCiStatsParams(new URLSearchParams(''), today))
  const toggleTable = (id: string) => onChange({ tbl: params.tbl.includes(id) ? params.tbl.filter((x) => x !== id) : [...params.tbl, id] })
  const showTable = (id: string) => params.tbl.includes(id)
  const onAssign = async (ids: string[], uid: string | null) => { const r = await assignIncident(ids[0], uid); if ('ok' in r) { toast.success(uid ? 'Owner updated' : 'Owner cleared'); const b = await getCiStatsNowAction(lastSearch.current); if ('ok' in b) { setNow(b.data); setBoardError(null) } else setBoardError(b.error) } return r }

  // ---- What the always-mounted parts of the page read. All tier 1 except the guard-day
  // figures, which are the reason the summary card has a skeleton at all (design D9).
  const shellResult = store.viewOf(CI_CORE_KEYS)
  const k = shellResult?.kpis ?? null
  // Read off the single-row headline scalars, NOT the grouped keys: <Section> renders its
  // headline while collapsed, so anything read there is read on every request and pins its
  // key above the fold. headlines.type_count IS type_totals.length, headlines.red_n IS the
  // red sum over series_risk, and so on -- proved in SQL by 20260909120000's own block.
  // Optional on purpose: see CI_CORE_KEYS.
  const hl = store.current.headlines ?? null
  // The compare window is fetched as one set, so `previous` is either all three keys or
  // nothing; there is no half-comparison to guard against downstream.
  const previous = cmp ? store.previousOf(CI_COMPARE_KEYS) : null

  const summaryResult = store.viewOf(CI_SUMMARY_KEYS)
  const summaryReady = summaryResult !== null && (!cmp || previous !== null)
  const deltas = useMemo(() => (summaryReady && summaryResult ? kpiDeltas(summaryResult, previous) : null), [summaryReady, summaryResult, previous])
  const lines = useMemo(() => (summaryReady && summaryResult ? buildSummary(summaryResult, previous) : null), [summaryReady, summaryResult, previous])
  const markdown = useMemo(() => (summaryReady && summaryResult ? summaryToMarkdown(summaryResult, previous) : ''), [summaryReady, summaryResult, previous])

  const insightResult = store.viewOf(CI_INSIGHT_KEYS)
  const insightsPending = insightResult === null || (cmp && previous === null)
  const insights = useMemo(
    () => (insightResult && !insightsPending ? notableChanges(insightResult, previous, now, { isAdmin: viewer.isAdmin }) : []),
    [insightResult, insightsPending, previous, now, viewer.isAdmin],
  )
  // `cmp` must be threaded (Codex review 2026-09-11, finding 12): ExportsCard's
  // "Export both periods" link passes { cmp: true } and this signature silently
  // dropped it, so that link exported `previous: null` whenever the dashboard's
  // own comparison toggle happened to be off — i.e. exactly when someone would
  // click it.
  const exportHref = (f: 'json' | 'csv' | 'md', opts?: { cmp?: boolean }) => {
    const qs = serializeCiStatsParams(opts?.cmp ? { ...params, cmp: true } : params, today)
    return `/api/export/ci-stats?${qs.toString()}&format=${f}`
  }
  const statsHref = `${STATS}?${serializeCiStatsParams(params, today).toString()}`
  // No dedicated /map route — DetachmentMapView reads its deep-link params
  // client-side off /clients/detachments itself (D17e in the AMENDMENTS file).
  const mapHref = `/dashboard/admin/clients/detachments?display=heat&metric=critical_incidents&from=${params.from}&to=${params.to}`
  // Same gap-counting rule DataQualityList uses (D3: no_delivery_record is admin-only) — a naive
  // Object.values(...) count here would leak that delivery figure into the section headline for an SA.
  // The one headline that cannot be reduced to a single-row scalar (design D8): the gap
  // count is produced by the same dataQualityRows() the card uses, admin-only row
  // included, so it arrives with its section rather than disagreeing with the card under
  // it. `meta` is tier 1, so only data_quality is waited on.
  const dqData = store.current.data_quality
  const dqGaps = useMemo(
    () => (dqData && shellResult ? dataQualityRows(dqData, shellResult.meta.no_site_excluded, viewer.isAdmin, (v) => v).filter((r) => !r.zero).length : null),
    [dqData, shellResult, viewer.isAdmin],
  )
  // The guard-day figure is deferred (D9), so the volume headline carries it only once it
  // has landed -- the rest of the headline is tier 1 and is there from first paint.
  const gd = store.current.guard_days
  const per100 = k && gd?.days ? (k.total / gd.days) * 100 : null
  if (!shellResult || !k) return <TextSkeleton lines={4} />
  const headline: Record<SectionId, string | undefined> = {
    now: `${fmtInt(now.tiles.open)} open · ${fmtInt(now.tiles.past_30d)} past 30${NBSP}d`,
    volume: `${fmtInt(k.total)} CIs${per100 != null && flags.showGuardDays ? ` · ${per100.toFixed(1)} per 100 guard-days` : ''}`,
    types: hl ? `${fmtInt(hl.type_count)} types · ${fmtPct(hl.red_n, k.total)} Red` : undefined,
    ratings: `agency median ${k.median_agency ?? '—'} · guard median ${k.median_guard ?? '—'}`,
    cctv: `${fmtInt(k.cctv_requested)} requested · ${fmtInt(k.cctv_given)} given`,
    resolution: `${fmtInt(k.resolved_any)} resolved · median ${fmtDays(k.ttr_p50_d)} · ${fmtPct(k.within_target, k.resolved_n)} within target`,
    where: hl ? `${fmtInt(k.sites)} sites · ${fmtInt(hl.repeat_site_count)} repeat sites` : `${fmtInt(k.sites)} sites`,
    when: hl ? `peak ${['12–4 am', '4–8 am', '8 am–12', '12–4 pm', '4–8 pm', '8 pm–12'][hl.hour_bands.indexOf(Math.max(...hl.hour_bands))] ?? '—'}` : undefined,
    quality: `${fmtPct(k.filed_within_24h, k.total)} filed within 24 h · ${fmtPct(k.with_photo, k.total)} with photos`,
    people: hl ? `${fmtInt(k.sas)} SAs · ${fmtInt(hl.resolver_count)} resolvers · ${fmtInt(Math.round(k.hours_claimed))} h claimed` : `${fmtInt(k.sas)} SAs · ${fmtInt(Math.round(k.hours_claimed))} h claimed`,
    // PAGES.length, not a hardcoded "11 + register": the register is item 3 of PAGES,
    // so a separate literal double-counted it (ReportContents.tsx).
    report: `${PAGES.length} pages`,
    dq: dqGaps === null ? undefined : `${dqGaps} gaps`,
  }
  // Shared by every <TieredSection> below. Written out at each call site rather than
  // wrapped in a helper so npm run lint:stats-keys can see which cards are inside which
  // section -- a helper would hide the whole page from it.
  const sectionProps = (id: SectionId) => ({
    title: SECTION_LABEL[id],
    headline: headline[id],
    hint: SECTION_HINT[id],
    tag: (id === 'now' ? 'live' : INTERNAL_SECTIONS.includes(id) ? 'internal' : undefined) as 'internal' | 'live' | undefined,
    open: openSections.has(id),
    onToggle: toggleSection,
    result: store.view(id),
    status: store.status(id),
    onApproach: () => store.request(id),
    onRetry: () => store.retry(id),
  })
  const card = (id: string) => ({ showTable: showTable(id), onToggleTable: toggleTable, onViewAll: openView })

  return (
    // Every card on this page declares which date defines its cohort. The provider is the
    // ONE place the registry and the page basis meet; ChartCard resolves the declaration
    // from its own `id`, so a card cannot be added without one (lib/stats/basis.ts).
    <StatsBasisProvider lookup={ciCardBasis} pageBasis={ciPageBasis(params.basis)}>
    <div className="mx-auto grid max-w-[1320px] gap-5 p-4 md:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-xl font-bold [text-wrap:balance]">Critical Incident Statistics</h1><p className="text-sm text-gray-500">{flags.headerScope} · as of <PhtDateTime value={new Date(now.generated_at)} preset="medium" /></p></div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => load(params)} className={cn(TAP_MD, 'rounded-md border px-3 text-sm')}>Refresh</button>
          <a href={exportHref('json')} className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm')}>Export data</a>
        </div>
      </div>
      <nav aria-label="Sections" className="sticky top-0 z-20 -mx-4 flex items-center gap-1 overflow-x-auto border-b bg-white/95 px-4 py-1.5 backdrop-blur md:-mx-6 md:px-6">
        {SECTION_IDS.map((id) => <button key={id} type="button" onClick={() => jumpTo(id)} className={cn(TAP_MD, 'whitespace-nowrap rounded px-2 text-xs font-medium text-gray-700 hover:bg-gray-100')}>{SECTION_LABEL[id]}</button>)}
        <span className="ml-auto flex gap-1"><button type="button" onClick={expandAll} className={cn(TAP_MD, 'px-2 text-xs text-blue-700')}>Expand all</button><button type="button" onClick={collapseAll} className={cn(TAP_MD, 'px-2 text-xs text-blue-700')}>Collapse all</button></span>
      </nav>
      <CiStatsFilterBar params={params} options={options} isAdmin={flags.showPeopleFilters} today={today} allStart={allStart} counts={shellResult.stage_split} isPending={isPending} onChange={onChange} onRemove={onRemove} onReset={onReset} />
      {/* The board's own banner below has had a Retry since it shipped; this one, which
          fires when the WHOLE page fails to load, offered no way back except a browser
          reload. Same control, same action. */}
      {error && (
        <p role="alert" className="rounded-md bg-rose-50 p-3 text-sm text-rose-800">
          {error}{' '}
          <button type="button" onClick={() => load(params)} className={cn(TAP_MD, 'rounded px-1 font-medium underline')}>Retry</button>
        </p>
      )}

      <div className={cn('grid gap-5 transition-opacity', isPending && 'opacity-60')} aria-busy={isPending}>
        <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
          {lines ? <SummaryCard lines={lines} markdown={markdown} /> : <TextSkeleton lines={6} />}
          {insightsPending ? <TextSkeleton lines={3} /> : <ChartCard id="insights" title="Notable changes this period" hint={<span>rule-based · tap one to open that view</span>} state={insights.length ? 'ready' : 'empty'} emptyText="Nothing stands out in this period.">
            <ul className="grid gap-1.5">{insights.map((i) => <li key={i.rule}><button type="button" onClick={() => { const [card, drill] = i.view.split('|'); if (card === 'board') return openView('board'); if (!drill) return openView(card); const [key, value] = drill.split('='); openDrill(card, key as CiView['drill'][number]['key'], decodeURIComponent(value)) }} className={cn(TAP_MD, 'flex w-full items-start gap-2 rounded px-1 text-left text-sm hover:bg-gray-50')}><span className={cn('mt-1.5 h-2 w-2 flex-none rounded-full', i.tone === 'bad' ? 'bg-rose-600' : i.tone === 'warn' ? 'bg-amber-500' : 'bg-blue-500')} />{i.text}</button></li>)}</ul>
          </ChartCard>}
        </div>

        <TieredSection id="now" {...sectionProps('now')}>
          {() => <div className="grid gap-4">
          {/* The board is a SEPARATE call (ci_stats_now) from the period sections, and it
              resolves with an error rather than rejecting -- so without this the tiles and
              the case board below would keep rendering the PREVIOUS filters' numbers at
              full opacity, indistinguishable from a successful refresh. */}
          {boardError && (
            <p role="alert" className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">
              The live board didn&apos;t refresh, so the figures below are from your previous filters. {boardError}{' '}
              <button type="button" onClick={() => load(params)} className={cn(TAP_MD, 'rounded px-1 font-medium underline')}>Retry</button>
            </p>
          )}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
            <KpiTile label="Open" value={fmtInt(now.tiles.open)} tone={now.tiles.open ? 'warn' : 'ok'} />
            <KpiTile label="Past target" value={fmtInt(now.tiles.past_target)} sub={`> ${targets.resolve_days} d`} tone={now.tiles.past_target ? 'bad' : 'ok'} />
            <KpiTile label="Past 30 days" value={fmtInt(now.tiles.past_30d)} sub={now.tiles.oldest_ref ? `oldest ${now.tiles.oldest_days} d · ${now.tiles.oldest_ref}` : undefined} tone={now.tiles.past_30d ? 'bad' : 'ok'} />
            <KpiTile label="Median age" value={String(now.tiles.median_age_days)} unit="d" />
            <KpiTile label="Awaiting email" value={fmtInt(now.tiles.awaiting_email)} sub={now.tiles.awaiting_past_target ? `${now.tiles.awaiting_past_target} past ${targets.email_days} d` : undefined} tone={now.tiles.awaiting_past_target ? 'warn' : 'default'} />
            <KpiTile label="CCTV outstanding" value={fmtInt(now.tiles.cctv_outstanding)} sub={`${now.tiles.cctv_no_form} with no form`} tone={now.tiles.cctv_outstanding ? 'warn' : 'default'} />
          </div>
          <CaseBoard cases={now.cases} resolveDays={targets.resolve_days} viewerId={viewer.userId} isAdmin={viewer.isAdmin} isSa={viewer.isSa} ownFiledIds={ownFiled} users={assignableUsers} onAssign={onAssign} {...card('board')} />
          <div className="grid gap-4 md:grid-cols-3">
            <OwnerWorkload owners={now.owners} onPick={(uid) => onChange({ owner: uid })} {...card('owners')} />
            <AgeBuckets buckets={now.age_buckets} {...card('ages')} />
            <DigestCard isAdmin={viewer.isAdmin} />
          </div>
        </div>}
        </TieredSection>

        <TieredSection id="volume" {...sectionProps('volume')}>
          {(r) => <div className="grid gap-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <KpiTile label="Critical incidents" value={fmtInt(k.total)} delta={deltas?.total ?? null} sub={`${fmtInt(k.sites)} sites · ${fmtInt(k.sas)} SAs`} />
            {flags.showGuardDays && <KpiTile label="Per 100 guard-days" value={per100 == null ? '—' : per100.toFixed(1)} delta={deltas?.per_100_guard_days ?? null} sub={`${fmtInt(r.guard_days.days)} guard-days in scope`} />}
            {/* headlines.repeat_site_count IS repeat_sites.length, so this tile does not
                drag the repeat-sites grouping (and its per-(site, type) window function)
                into the volume tier for one number in a subtitle. */}
            <KpiTile label="Sites with an incident" value={fmtInt(k.sites)} delta={deltas?.sites ?? null} sub={hl ? `${fmtInt(hl.repeat_site_count)} had two or more` : undefined} />
            <KpiTile label="Red + Blue share" value={fmtPct(k.red_blue, k.total)} delta={deltas?.red_blue_share ?? null} sub={`median criticality ${k.median_crit ?? '—'}`} />
          </div>
          <CiPeriodChart data={r} by={params.by} basis={params.basis} mode={periodMode} onModeChange={setPeriodMode} onDrill={openDrillPath} {...card('period')} />
        </div>}
        </TieredSection>

        <TieredSection id="types" {...sectionProps('types')}>
          {(r) => <div className="grid gap-4">
          <TypeMatrix result={{ series_type: r.series_type_all }} by={params.by} title={`Incident types by ${params.by}`} hint={<span>all types · darker = more</span>} emptyText="No critical incidents match these filters." showTable={showTable('types')} onToggleTable={toggleTable} onViewAll={openView} />
          <div className="grid gap-4 md:grid-cols-2">
            <RatingHistogram id="crit" title="Criticality, 1 to 10" scale="criticality" hist={r.crit_hist} bands onPickBand={(b) => openDrill('crit', 'band', b)} {...card('crit')} />
            <RiskByPeriod result={{ series_risk: r.series_risk }} by={params.by} emptyText="No critical incidents match these filters." showTable={showTable('risk')} onToggleTable={toggleTable} onViewAll={openView} />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <TypesPareto types={r.type_totals} {...card('pareto')} />
            <ChartCard id="crit_period" title={`Median criticality per ${params.by}`} tag="client" table={{ columns: ['Period', 'Median', 'n'], rows: r.crit_by_period.map((r) => [r.bucket, r.median, r.n]) }} showTable={showTable('crit_period')} onToggleTable={toggleTable} state={r.crit_by_period.length ? 'ready' : 'empty'} emptyText="No ratings in this view." summary={`Median criticality per ${params.by}.`}>
              <div className="flex h-28 items-end gap-1" role="img" aria-label={r.crit_by_period.map((r) => `${r.bucket}: ${r.median ?? 'no median'}`).join(', ')}>{r.crit_by_period.map((r) => <div key={r.bucket} className="flex h-full flex-1 flex-col items-center gap-1" title={`${r.bucket}: median ${r.median ?? '—'} (n ${r.n})`}><span className="text-[11px] tabular-nums">{r.median ?? ''}</span><span className={BAR_TRACK}><span className="w-full rounded-t bg-blue-600" style={{ height: `${((r.median ?? 0) / 10) * 100}%` }} /></span></div>)}</div>
            </ChartCard>
          </div>
        </div>}
        </TieredSection>

        <TieredSection id="ratings" {...sectionProps('ratings')}>
          {(r) => <div className="grid gap-4 md:grid-cols-2">
          <RatingHistogram id="agency" title="Agency response" scale="agency" hist={r.agency_hist} lowLabel="1 = no response" highLabel="10 = fully engaged" {...card('agency')} />
          <RatingHistogram id="guard" title="Guard controllability" scale="guard" hist={r.guard_hist} lowLabel="1 = nothing the guard could do" highLabel="10 = entirely in the guard's control" {...card('guard')} />
          <Quadrant points={r.quadrant} {...card('quadrant')} />
          <GuardCtrlByType rows={r.guard_ctrl_by_type} {...card('ctrl_type')} />
        </div>}
        </TieredSection>

        <TieredSection id="cctv" {...sectionProps('cctv')}>
          {(r) => <div className="grid gap-4">
          <div className="grid gap-4 md:grid-cols-2"><CctvFunnel cctv={r.cctv} {...card('cctv')} /><CctvOutstanding rows={r.cctv.outstanding} {...card('cctv_out')} /></div>
          <div className="grid gap-4 md:grid-cols-2"><CctvByType rows={r.cctv.by_type} {...card('cctv_type')} /><CctvByPeriod rows={r.cctv.by_period} byType={r.cctv.by_type} by={params.by} onDrill={openDrillPath} {...card('cctv_period')} /></div>
        </div>}
        </TieredSection>

        <TieredSection id="resolution" {...sectionProps('resolution')}>
          {(r) => <div className="grid gap-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <KpiTile label="Resolved" value={fmtInt(k.resolved_any)} delta={deltas?.resolved_any ?? null} sub={fmtPct(k.resolved_any, k.total)} />
            <KpiTile label="Median days" value={fmtDays(k.ttr_p50_d)} delta={deltas?.ttr_p50_d ?? null} sub={`p90 ${fmtDays(k.ttr_p90_d, 0)}`} />
            <KpiTile label="Within target" value={fmtPct(k.within_target, k.resolved_n)} delta={deltas?.within_target_share ?? null} sub={`target ${Math.round(targets.resolved_within_share * 100)} %`} tone={k.resolved_n && k.within_target / k.resolved_n < targets.resolved_within_share ? 'warn' : 'default'} />
            <KpiTile label="Emailed" value={fmtInt(k.emailed)} delta={deltas?.emailed ?? null} />
            <KpiTile label="Resolved → emailed" value={fmtDays(k.lag_p50_d)} delta={deltas?.lag_p50_d ?? null} sub={`since ${targets.delivery_lag_from}`} />
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <TtrHistogram res={r.resolution} kpis={k} target={targets.resolve_days} {...card('ttr')} />
            <FlowChart flow={r.resolution.flow} by={params.by} onDrill={openDrillPath} {...card('flow')} />
            <ResolutionByBand rows={r.resolution.by_band} target={targets.resolve_days} {...card('bands')} />
            <DeliveryStatus delivery={r.delivery} emailed={k.emailed} isAdmin={viewer.isAdmin} {...card('delivery')} />
            <LagCard kpis={k} lagFrom={targets.delivery_lag_from} target={targets.email_days} awaiting={r.delivery.awaiting} onPickAwaiting={() => openDrill('lag', 'bar', 'awaiting')} {...card('lag')} />
            <TargetsCard kpis={k} quality={r.quality} targets={targets} isAdmin={viewer.isAdmin} pageBasis={params.basis} {...card('targets')} />
          </div>
          <StatusStack<'open' | 'resolved' | 'emailed'> split={r.stage_split} keys={STAGES} labels={STAGE_LABEL} colors={STAGE_BG} onPick={(s) => onChange({ stage: [s] })} />
        </div>}
        </TieredSection>

        <TieredSection id="where" {...sectionProps('where')}>
          {(r) => <div className="grid gap-4">
          <div className="grid gap-4 md:grid-cols-2">
            <AreaCityBars id="area" rows={r.by_area_city} unit="CIs" mapHref={viewer.isAdmin ? mapHref : undefined} onPickCity={(c) => openDrill('area', 'city', c)} {...card('area')} />
            {(params.client === null || params.client === options.mcdoClientId) && <RegionPcBars id="region" rows={r.by_region_pc} unit="CIs" unlinkedSites={r.data_quality.unlinked_mcdo_sites.sites} onPickPc={(pc) => openDrill('region', 'pc', pc)} {...card('region')} />}
          </div>
          <SitesCard sites={r.sites} onPickSite={(id) => openDrill('sites', 'det', id)} {...card('sites')} />
          <RepeatSitesTable id="repeat" rows={r.repeat_sites} unit="CIs" onPickSite={(id) => openDrill('repeat', 'det', id)} {...card('repeat')} />
        </div>}
        </TieredSection>

        <TieredSection id="when" {...sectionProps('when')}>
          {(r) => <div className="grid gap-4">
          <CalendarHeatmap id="calendar" from={params.from} to={params.to} days={r.calendar} unit="CIs" onPickDay={(d) => openDrill('calendar', 'day', d)} {...card('calendar')} />
          <div className="grid gap-4 md:grid-cols-2">
            <HeatmapGrid id="hours" bands={r.hour_bands} hourDow={r.hour_dow} unit="CIs"
              onPickCell={(dow, hour) => setView({ card: 'hours', drill: [{ key: 'dow', value: String(dow) }, { key: 'hour', value: String(hour) }] })} {...card('hours')} />
            <DowBars id="dow" dow={r.dow} unit="CIs"
              onPickDow={(dow) => openDrill('dow', 'dow', String(dow))} {...card('dow')} />
          </div>
        </div>}
        </TieredSection>

        <TieredSection id="quality" {...sectionProps('quality')}>
          {(r) => <div className="grid gap-4">
          <QualityGauges id="gauges" gauges={[
            { key: 'filed24', label: 'Filed within 24 h', num: r.quality.filed_within_24h, den: r.quality.total, target: targets.filed_within_24h },
            { key: 'photos', label: 'Photos', num: r.quality.photos, den: r.quality.total, target: targets.photo_rate },
            { key: 'video', label: 'Video', num: r.quality.video, den: r.quality.total, target: 0.5 },
            { key: 'gps', label: 'GPS', num: r.quality.gps, den: r.quality.total, target: 0.9 },
            { key: 'time', label: 'Time spent filled', num: r.quality.time_spent, den: r.quality.total, target: targets.time_spent },
            { key: 'cctvform', label: 'CCTV form when requested', num: r.quality.cctv_form_num, den: r.quality.cctv_form_den, target: targets.cctv_form },
          ]}
            // All six narrow the page now (migration 20260915150000). Each picks the
            // GAP — the reports MISSING that evidence — because that is the set worth
            // acting on and the set `photos`/`video` already meant here. A second pick
            // clears, which is what `activeKeys` announces through aria-pressed; before
            // this they set the same value every time and there was no way, by eye or by
            // screen reader, to tell a filter was on.
            hint={<span>each gauge filters the page to the reports missing it</span>}
            activeKeys={GAUGE_KEYS.filter((k) => gaugeActive(k, params))}
            onPick={(key) => onChange(gaugeToggle(key, params))} {...card('gauges')} />
          <div className="grid gap-4 md:grid-cols-2"><FilingLagHistogram hist={r.filing_lag_hist} p50h={k.filing_lag_p50_h} {...card('filing')} /><EvidenceBySite rows={r.evidence_by_site} target={targets.photo_rate} onPickSite={(id) => openDrill('evidence', 'det', id)} {...card('evidence')} /></div>
        </div>}
        </TieredSection>

        <TieredSection id="people" {...sectionProps('people')}>
          {(r) => <div className="grid gap-4">
          <BySaSection rows={r.by_sa} rates={saRates} onPickSa={(id) => openDrill('by_sa', 'sa', id)} {...card('by_sa')} />
          <div className="grid gap-4 md:grid-cols-2"><CalibrationCard rows={r.calibration} {...card('calibration')} /><ByResolverTable rows={r.by_resolver} onPickResolver={(id) => openDrill('by_resolver', 'resolver', id)} {...card('by_resolver')} /></div>
          <EffortCard effort={r.effort} by={params.by} onDrill={openDrillPath} {...card('effort')} />
        </div>}
        </TieredSection>

        <TieredSection id="report" {...sectionProps('report')}>
          {() => <ReportContents exportHref={exportHref} isAdmin={viewer.isAdmin} showTable={showTable('report')} onToggleTable={toggleTable} />}
        </TieredSection>

        <TieredSection id="dq" {...sectionProps('dq')}>
          {(r) => <div className="grid gap-4 md:grid-cols-[1fr_360px]">
          <DataQualityList dq={r.data_quality} noSiteExcluded={r.meta.no_site_excluded} isAdmin={viewer.isAdmin} statsHref={statsHref} onOpenView={openView} showTable={showTable('dq')} onToggleTable={toggleTable} />
          <ExportsCard exportHref={exportHref} rowCount={k.total} {...card('exports')} />
        </div>}
        </TieredSection>
      </div>

      <CardBoundary label="detail-panel" variant="section">
        <CiDetailPanel view={view} params={params} periodMode={periodMode} options={options} viewerId={viewer.userId} isAdmin={viewer.isAdmin} isSa={viewer.isSa} ownFiledIds={ownFiled} users={assignableUsers} today={today}
          onNavigate={setView} onClose={() => setView(null)} onFilterPage={(p) => load(p, { clearView: true })} />
      </CardBoundary>
    </div>
    </StatsBasisProvider>
  )
}
