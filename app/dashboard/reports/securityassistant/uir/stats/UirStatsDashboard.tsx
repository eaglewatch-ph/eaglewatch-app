'use client'
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import { parseUirStatsParams, serializeUirStatsParams, type UirStatsParams } from '@/lib/uir-stats/params'
import { buildSummary, summaryToMarkdown } from '@/lib/uir-stats/summary'
import { fmtInt, fmtPct, fmtHours, fmtDelta } from '@/lib/uir-stats/format'
import { pivotSeries } from '@/lib/uir-stats/series'
import { UIR_STATUSES, type UirStatus } from '@/lib/uir-stats/types'
import type { UirStatsOptions } from '@/lib/uir-stats/options'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { StatsFilterBar } from '@/components/uir-stats/StatsFilterBar'
import { compareHasNoPriorData, searchForAction } from '@/lib/stats/all-range'
import type { ChipKey } from '@/components/uir-stats/FilterChips'
import { KpiTile } from '@/components/uir-stats/KpiTile'
import { StatusStack } from '@/components/uir-stats/StatusStack'
import { PeriodChart } from '@/components/uir-stats/PeriodChart'
import { DEFAULT_PERIOD_MODE, PERIOD_MODE_PARAM, parsePeriodMode, type PeriodMode } from '@/lib/uir-stats/period-bars'
import { RiskByPeriod } from '@/components/uir-stats/RiskByPeriod'
import { TypeMatrix } from '@/components/uir-stats/TypeMatrix'
import { SummaryCard } from '@/components/uir-stats/SummaryCard'
import { ChartCard } from '@/components/stats/ChartCard'
import { SECTION_LABEL, readOpenSections, writeOpenSections, defaultOpenSections, type SectionId } from '@/lib/uir-stats/sections'
import { DetailPanel } from '@/components/uir-stats/DetailPanel'
import { DailyTrendCard } from '@/components/uir-stats/DailyTrendCard'
import { ParetoCard } from '@/components/uir-stats/ParetoCard'
import { RiskDonutCard } from '@/components/uir-stats/RiskDonutCard'
import { ControllableCard } from '@/components/uir-stats/ControllableCard'
import { AreaCityCard } from '@/components/uir-stats/AreaCityCard'
import { RegionPcCard } from '@/components/uir-stats/RegionPcCard'
import { SiteTable } from '@/components/uir-stats/SiteTable'
import { QuadrantCard } from '@/components/uir-stats/QuadrantCard'
import { RepeatIssuesTable } from '@/components/uir-stats/RepeatIssuesTable'
import { CompareTable } from '@/components/uir-stats/CompareTable'
import { CalendarHeatmap } from '@/components/uir-stats/CalendarHeatmap'
import { HeatmapGrid } from '@/components/uir-stats/HeatmapGrid'
import { DowCard } from '@/components/uir-stats/DowCard'
import { QualityGauges } from '@/components/uir-stats/QualityGauges'
import { EvidenceBySite } from '@/components/uir-stats/EvidenceBySite'
import { peakWindowFromHourTotals, hourWindow } from '@/lib/uir-stats/where-when'
import { parseView, serializeView, type View, type Drill } from '@/lib/uir-stats/view'
import { getUirStatsAction } from './actions'
import { buildInsights } from '@/lib/uir-stats/insights'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import { uirQueueLinks } from '@/lib/uir-stats/queue-link'
import { NotableChanges } from '@/components/uir-stats/NotableChanges'
import { WaterfallCard } from '@/components/uir-stats/WaterfallCard'
import { PendingOverTimeCard } from '@/components/uir-stats/PendingOverTimeCard'
import { BacklogAgeCard } from '@/components/uir-stats/BacklogAgeCard'
import { TurnaroundHistogram } from '@/components/uir-stats/TurnaroundHistogram'
import { RejectionReasonsCard } from '@/components/uir-stats/RejectionReasonsCard'
import { TargetsCard } from '@/components/uir-stats/TargetsCard'
import { SaTable } from '@/components/uir-stats/SaTable'
import { GuardTable } from '@/components/uir-stats/GuardTable'
import { DataQualityList, countDataQualityGaps } from '@/components/uir-stats/DataQualityList'
import { useTieredStats } from '@/lib/stats/tiered-store'
import { CardBoundary } from '@/components/stats/CardBoundary'
import { StatsBasisProvider } from '@/components/stats/BasisProvider'
import { uirCardBasis, uirPageBasis } from '@/lib/uir-stats/basis'
import { TieredSection } from '@/components/stats/TieredSection'
import {
  UIR_KEYS_BY_SECTION, UIR_SHELL_KEYS, UIR_ABOVE_FOLD_KEYS, UIR_COMPARE_KEYS,
  UIR_INSIGHT_KEYS, UIR_SUMMARY_KEYS,
} from '@/lib/uir-stats/keys'
import type { UirStatsResult } from '@/lib/uir-stats/types'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'

/** Tier 2, handed over as an un-awaited promise by the server component. */
export type DeferredTier =
  | { current: Partial<UirStatsResult>; previous: Partial<UirStatsResult> | null }
  | { error: string }

type Props = {
  /** Tier 1: the keys every render needs, already awaited on the server. */
  shell: Partial<UirStatsResult>
  deferred: Promise<DeferredTier>
  initialSearch: string
  options: UirStatsOptions
  targets: UirStatsTargets
  isAdmin: boolean
  selfSaId: string | null
  // Server-computed (todayPHT()) — never derive it from the device clock here,
  // or the server HTML and a skewed phone clock can disagree and fail
  // hydration.
  today: string
  /** Server-computed: PHT date of the earliest UIR the viewer can see (the All chip's start), or null when unknown. */
  allStart?: string | null
  /** Server-computed (uirAiRatesHint): shows the AI rate columns on the Guards card. */
  aiRatesHint?: boolean
}

/**
 * The sections this PR actually renders, in page order. `SECTION_IDS` stays the
 * canonical list of all nine themes (spec §7); PR4 appends its id here as it adds
 * the matching <Section>. The sticky nav and Expand/Collapse all are
 * driven by THIS list, so a nav button never points at a section that is not on
 * the page — a control that silently does nothing is a defect on a phone.
 */
const RENDERED_SECTIONS: SectionId[] = ['volume', 'types', 'where', 'when', 'report-quality', 'pipeline', 'people', 'dq']

const CHIP_TO_PATCH: Record<ChipKey, Partial<UirStatsParams>> = {
  range: {}, basis: { basis: 'incident' }, status: { status: [...UIR_STATUSES] }, risk: { risk: null }, client: { client: null, region: null, pc: null },
  area: { area: null }, city: { city: null }, region: { region: null }, pc: { pc: null }, det: { det: null }, store: { store: null },
  sa: { sa: null }, guard: { guard: null }, reviewer: { reviewer: null }, type: { type: null }, agency: { agency: null }, ctrl: { ctrl: null }, photos: { photos: null },
  gps: { gps: null }, hour: { hour: null }, dow: { dow: null },
}

/** The shell + tier 2 together: what a filter change re-fetches in one call. */
const FIRST_PAINT_KEYS = [...UIR_SHELL_KEYS, ...UIR_ABOVE_FOLD_KEYS]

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

export default function UirStatsDashboard({ shell, deferred, initialSearch, options, targets, isAdmin, selfSaId, today, allStart = null, aiRatesHint = false }: Props) {
  const { writeParams } = useUrlParams()
  const [params, setParams] = useState<UirStatsParams>(() => parseUirStatsParams(new URLSearchParams(initialSearch), today))
  // Compare is off while the window before this one ends before the earliest record (an All range always does): every
  // figure would read as a change from zero. The toggle keeps its state and the filter bar says why nothing compares.
  const cmp = params.cmp && !compareHasNoPriorData(params.from, allStart)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const lastSearch = useRef(initialSearch)
  // What the actions receive for lastSearch: without cmp while there is nothing to compare against (the toggle and the URL keep it).
  const actionSearch = useRef(searchForAction(initialSearch, params.from, allStart))

  // The tiered store. Every tier call goes through the same server action, which
  // re-resolves the caller's scope and role — `keys` is the only thing that varies.
  const fetchKeys = useCallback(async (keys: string[]) => {
    const res = await getUirStatsAction(actionSearch.current, keys)
    if ('error' in res) throw new Error(res.error)
    return res.data
  }, [])
  const store = useTieredStats<UirStatsResult, SectionId>({
    initial: { current: shell, previous: null },
    keysBySection: UIR_KEYS_BY_SECTION,
    compareKeys: UIR_COMPARE_KEYS,
    comparing: cmp,
    fetchKeys,
  })
  const { merge } = store

  // Tier 2 lands here. It is only ever valid for the search it was issued under: a
  // viewer who changes a filter within the first second would otherwise have the old
  // window's summary merged in underneath the new one.
  useEffect(() => {
    let alive = true
    void deferred.then((res) => {
      if (!alive || lastSearch.current !== initialSearch) return
      if ('error' in res) setError(res.error)
      else merge(res)
    })
    return () => { alive = false }
  }, [deferred, initialSearch, merge])

  // Collapsible sections: defaults by role on the server pass, the remembered set after mount.
  // The read MUST happen in an effect — reading localStorage during render would make the
  // server and client markup disagree.
  const [openSections, setOpenSections] = useState<Set<SectionId>>(() => defaultOpenSections(isAdmin))
  useEffect(() => { setOpenSections(readOpenSections(isAdmin)) }, [isAdmin])
  const setOpen = (next: Set<SectionId>) => { setOpenSections(next); writeOpenSections(next) }
  const toggleSection = (id: SectionId) => { const n = new Set(openSections); n.has(id) ? n.delete(id) : n.add(id); setOpen(n) }
  // Expand/Collapse all act on the rendered set only, leaving any remembered state for
  // sections PR2–PR4 will add untouched.
  const expandAll = () => setOpen(new Set([...openSections, ...RENDERED_SECTIONS]))
  const collapseAll = () => setOpen(new Set([...openSections].filter((id) => !RENDERED_SECTIONS.includes(id))))
  const jumpTo = (id: SectionId) => { if (!openSections.has(id)) setOpen(new Set(openSections).add(id)); requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' })) }

  // "View all" detail panel (Task 10b). The open trail lives in ?view= so it can be shared.
  // Each drill PUSHES a history entry (spec §7: "Back/Forward walk the trail"); filter
  // changes below stay on writeParams' default replace.
  //
  // SHALLOW. `page.tsx` never reads `view` — it only echoes the whole query back as
  // `initialSearch`, which is what restores the panel on a reload — and DetailPanel
  // fetches its own rows through a server action from client state. So this write has
  // nothing to navigate FOR, and navigating actively broke it: `router.push` on a
  // force-dynamic page only moves the address bar once the flight payload lands, so the
  // panel (local state, instant) and the URL drifted apart until the round-trip
  // finished — under CI load, never within 20s. Same fix, same reason as the HR
  // Training Dashboard's writeShallow (TrainingDashboardClient.tsx). `load()` below
  // keeps navigating: its params DO change what the server returns.
  const [view, setViewState] = useState<View | null>(() => parseView(new URLSearchParams(initialSearch).get('view')))
  const setView = useCallback((v: View | null) => {
    setViewState(v)
    writeParams((q) => { const enc = serializeView(v); if (enc) q.set('view', enc); else q.delete('view') }, { push: true, shallow: true })
  }, [writeParams])
  const openView = (card: string) => setView({ card, drill: [] })
  // A card click that should open the panel ALREADY narrowed (a heatmap cell, a site row).
  // Same push semantics as openView — one history entry per drill so Back walks the trail.
  const openDrill = useCallback((card: string, drill: Drill[]) => setView({ card, drill }), [setView])

  // The period card's split. SHALLOW for the same reason `view` is shallow — no Server
  // Component reads it — but on writeParams' default REPLACE rather than push: a display
  // toggle is not a place to come Back to, whereas opening the drawer is.
  //
  // It is URL state rather than local state inside PeriodChart because DetailPanel needs
  // it. The drawer's rows are the chart's slices and the keys it must fetch depend on the
  // split; while the split was local the panel could only list bare periods, so a segment
  // drilled one step deeper than the row beside it.
  const [periodMode, setPeriodModeState] = useState<PeriodMode>(() => parsePeriodMode(new URLSearchParams(initialSearch).get(PERIOD_MODE_PARAM)))
  // Written through PERIOD_MODE_PARAM, not a spelled-out 'split': the module that owns
  // the param owns its name. That used to cost the guard's opinion — `lint:shallow-params`
  // judged a write by the key it could SEE, so an identifier came back `dynamic-key` and
  // the call went unjudged in both directions, which is the blindness that lets a
  // server-read param be written shallow. It now resolves a module-level string constant
  // through the import (scripts/lib/shallow-param-matchers.mjs), so this call is judged.
  const setPeriodMode = useCallback((m: PeriodMode) => {
    setPeriodModeState(m)
    writeParams((q) => { if (m === DEFAULT_PERIOD_MODE) q.delete(PERIOD_MODE_PARAM); else q.set(PERIOD_MODE_PARAM, m) }, { shallow: true })
  }, [writeParams])

  // A plain filter change keeps `view` (a drill stays open while the page behind it moves).
  // `clearView` is for DetailPanel's "Filter page to this", whose prop contract requires the
  // filters and the panel close to land in ONE writeParams call.
  //
  // One call re-fetches the shell AND tier 2; store.reset then re-runs every section the
  // viewer had already scrolled to, so a filter change does not blank the page below the
  // fold and make them scroll it back into view.
  // A change of the DATE RANGE (chip, start/end box, the range chip's x, Reset, "Filter page to this") is a place
  // to come Back to, so it PUSHES a history entry: Back steps through the ranges picked, Forward steps on again.
  // Every other filter keeps REPLACE (a toggle is not a destination). It still NAVIGATES, never shallow: page.tsx
  // reads from/to/by server-side. The popstate handler passes { push: false } -- restoring an entry must not add one.
  // Read the range being left off a ref: `load` is memoised and must not close over a stale `params`.
  const paramsRef = useRef(params)
  paramsRef.current = params
  const load = useCallback((next: UirStatsParams, opts?: { clearView?: boolean; push?: boolean }) => {
    const cur = paramsRef.current
    const push = opts?.push ?? (next.from !== cur.from || next.to !== cur.to)
    const sp = serializeUirStatsParams(next, today)
    const search = sp.toString()
    writeParams((q) => {
      // `view` and the period split are CLIENT state that this rewrite must not sweep
      // away: `sp` is the serialized filter params and carries neither, so anything not
      // spared here is dropped on the next filter change. The split going missing is
      // invisible on the chart (component state survives the navigation) and visible only
      // in the URL and on a reload — the shape a shareable link gets wrong.
      const keep = new Set<string>(['view', PERIOD_MODE_PARAM])
      Array.from(q.keys()).forEach((k) => { if (!keep.has(k)) q.delete(k) })
      sp.forEach((v, k) => q.set(k, v))
      if (opts?.clearView) q.delete('view')
    }, { push })
    lastSearch.current = search
    const forAction = searchForAction(search, next.from, allStart)
    actionSearch.current = forAction
    setParams(next)
    setError(null)
    startTransition(async () => {
      try {
        const res = await getUirStatsAction(forAction, FIRST_PAINT_KEYS)
        if (lastSearch.current !== search) return
        if ('error' in res) setError(res.error)
        else store.reset(res.data)
      } catch (e) { setError(actionFailureText(e, 'Could not load statistics. Check your connection and retry.')) }
    })
  }, [today, allStart, writeParams, store])

  // Back/forward navigation: re-read the URL when it changes underneath us.
  // Subscribe ONCE and reach the current handler through a ref. Re-subscribing per render
  // (deps [load, readParams, today], all of which change identity whenever the URL does) meant
  // the listener was removed *during* the popstate dispatch: Next's own router listener runs
  // first, synchronously re-renders, and that runs this effect's cleanup. Per the DOM spec a
  // listener removed mid-dispatch is never invoked — so `onPop` never ran, and Back cleared
  // `?view=` from the URL while leaving the detail panel open. Measured: popstate fired once,
  // onPop zero times, with one add/remove pair per navigation.
  //
  // Read window.location directly, NOT readParams(): readParams() resolves through
  // useUrlParams' optimistic "what the URL is BECOMING" tracker, which exists for our own
  // forward writes racing an in-flight navigation. On a real Back/Forward the browser has
  // already moved location.search by the time popstate fires, but the tracker does not know
  // that and hands back the pre-Back query — so Back would restore the view we just left.
  // CiStatsDashboard already reads location directly for this reason; this is the same fix.
  const onPop = () => { const q = new URLSearchParams(window.location.search); setViewState(parseView(q.get('view'))); setPeriodModeState(parsePeriodMode(q.get(PERIOD_MODE_PARAM))); load(parseUirStatsParams(q, today), { push: false }) }
  const popRef = useRef(onPop)
  popRef.current = onPop
  useEffect(() => {
    const handler = () => popRef.current()
    window.addEventListener('popstate', handler)
    return () => window.removeEventListener('popstate', handler)
  }, [])

  const onChange = (patch: Partial<UirStatsParams>) => load({ ...params, ...patch })
  const onRemove = (k: ChipKey) => {
    if (k === 'range') { const d = parseUirStatsParams(new URLSearchParams(''), today); return load({ ...params, from: d.from, to: d.to, by: d.by }) }
    load({ ...params, ...CHIP_TO_PATCH[k] })
  }
  const onReset = () => load(parseUirStatsParams(new URLSearchParams(''), today))
  const toggleTable = (id: string) => onChange({ tbl: params.tbl.includes(id) ? params.tbl.filter((x) => x !== id) : [...params.tbl, id] })
  const showTable = (id: string) => params.tbl.includes(id)

  // ---- What the always-mounted parts of the page read. All of it is tier 1 except the
  // guard-day figures, which are the reason the summary card has a skeleton at all (D9).
  const shellResult = store.viewOf(UIR_SHELL_KEYS)
  const k = shellResult?.kpis ?? null
  // The compare window is fetched as one set, so `previous` is either all five keys or
  // nothing; there is no half-comparison to guard against downstream.
  const previous = cmp ? store.previousOf(UIR_COMPARE_KEYS) : null
  // "Open in queue" per client section, carrying the filters the queue reads.
  const queueLinks = useMemo(() => uirQueueLinks(params, options), [params, options])
  const pk = previous?.kpis ?? null

  const summaryResult = store.viewOf(UIR_SUMMARY_KEYS)
  const summaryReady = summaryResult !== null && (!cmp || previous !== null)
  const lines = useMemo(() => (summaryReady && summaryResult ? buildSummary(summaryResult, previous, targets) : null), [summaryReady, summaryResult, previous, targets])
  const markdown = useMemo(() => (summaryReady && summaryResult ? summaryToMarkdown(summaryResult, previous, targets) : ''), [summaryReady, summaryResult, previous, targets])

  const insightResult = store.viewOf(UIR_INSIGHT_KEYS)
  // Without a comparison window buildInsights returns [] whatever it is given, so the
  // "turn comparison on" prompt can be shown immediately rather than after a fetch.
  const insightsPending = cmp && (insightResult === null || previous === null)
  const insights = useMemo(
    () => (cmp && insightResult && previous ? buildInsights(insightResult, previous, targets, { from: params.from, to: params.to, by: params.by }) : []),
    [cmp, params.from, params.to, params.by, insightResult, previous, targets],
  )

  // Read off the single-row headline scalars, NOT the grouped keys: <Section> renders
  // its headline while collapsed, so anything read here is read on every request and
  // pins its key above the fold. headlines.hour_counts IS heatmapGrid(hour_dow).hourTotals
  // and headlines.sa_count IS by_sa.length -- proved in SQL, see
  // scripts/test_uir_stats_headline_scalars.sql.
  const hourCounts = shellResult?.headlines.hour_counts ?? null
  const peak = useMemo(() => (hourCounts ? peakWindowFromHourTotals(hourCounts, 4) : null), [hourCounts])
  const whenHeadline = peak ? `peak ${hourWindow(peak.from, peak.to)}` : 'no UIRs'
  // The backlog cards are computed from a period-unbounded, status-neutral second
  // pass (Task 1), so they IGNORE the status chips. The card says so out loud, but
  // only when the chips are actually narrowing something.
  const statusFiltered = params.status.length !== UIR_STATUSES.length
  // Counted by the card's own exported helper, so the headline ("7 gaps", spec §7 row 9)
  // can never disagree with the number of rows the card renders under it. This is the one
  // headline that cannot be reduced to a single-row scalar (design D8): nine of
  // data_quality's eleven fields are free off `agg`, but gps_far/gps_measured need a
  // per-row distance join and unlinked_mcdo_* an anti-join. So it arrives with its
  // section, and a headline that is late beats one that disagrees with the card under it.
  const dqData = store.current.data_quality
  const dqGaps = dqData ? countDataQualityGaps(dqData) : null

  const exportHref = (format: 'json' | 'csv' | 'md') => `/api/export/uir-stats?${serializeUirStatsParams(params, today).toString()}&format=${format}`

  // The shell is awaited by the server component, so this cannot be null on a first
  // render; it can be after a failed refetch, and a page that has already painted must
  // keep its numbers rather than blanking.
  if (!shellResult || !k) return <TextSkeleton lines={4} />

  const sectionProps = (id: SectionId) => ({
    open: openSections.has(id),
    onToggle: toggleSection,
    result: store.view(id),
    status: store.status(id),
    onApproach: () => store.request(id),
    onRetry: () => store.retry(id),
  })

  /**
   * Every `grid` used as a vertical stack on this page carries an explicit `grid-cols-1`.
   * A bare `grid` has no column template, so its implicit column is sized to the MIN-CONTENT of
   * its widest item — one unshrinkable child (a joined segmented control, a chart that latched a
   * fixed pixel width) then widens the track, every sibling card and, level by level, the document
   * itself: this page scrolled to 533 px on a 390 px phone and to 1185 px at 1024. `grid-cols-1`
   * is `repeat(1, minmax(0, 1fr))`, so the track follows the container instead of the content.
   * Keep it on every stack grid PR3/PR4 add, and put content that genuinely cannot shrink inside
   * a <SegmentedScroller> or an `overflow-x-auto` box.
   */
  return (
    // Every card declares which date defines its cohort -- the twin of the Critical
    // Incident page's provider. ChartCard resolves the declaration from its own `id`
    // against lib/uir-stats/basis.ts, so a new card cannot ship without one.
    <StatsBasisProvider lookup={uirCardBasis} pageBasis={uirPageBasis(params.basis)}>
    <div className="mx-auto grid max-w-[1320px] grid-cols-1 gap-5 p-4 md:p-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">UIR Statistics</h1>
          <p className="text-sm text-gray-500">{fmtInt(k.total)} UIRs match · by {params.basis} date · grouped by {params.by}{isPending && ' · updating…'}</p>
          {/* The subtitle suffix alone left every figure below it at full opacity
              during a refetch, indistinguishable from a settled page — the reader
              had no way to know the numbers they were reading were the PREVIOUS
              filters'. The CI dashboard dims its content region and sets aria-busy
              for exactly this; the same treatment is applied below. */}
        </div>
        <div className="flex flex-wrap gap-2">
          <a className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')} href={exportHref('md')}>Copy-ready summary <span className="ml-1 text-xs text-gray-500">MD</span></a>
          <a className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')} href={exportHref('json')}>Export data <span className="ml-1 text-xs text-gray-500">JSON</span></a>
          <a className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')} href={exportHref('csv')}>Export rows <span className="ml-1 text-xs text-gray-500">CSV</span></a>
          <a className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')} href={`/dashboard/reports/securityassistant/uir?from=${params.from}&to=${params.to}`}>Open in queue →</a>
        </div>
      </div>

      <nav aria-label="Sections" className="sticky top-0 z-[5] -mx-1 flex flex-wrap items-center gap-1 border-b bg-gray-50/95 px-1 py-1.5 backdrop-blur">
        {RENDERED_SECTIONS.map((id) => (
          <button key={id} type="button" onClick={() => jumpTo(id)} className={cn(TAP_MD, 'rounded-full px-3 text-[13px] text-gray-600 hover:bg-white')}>{SECTION_LABEL[id]}</button>
        ))}
        <span className="ml-auto flex items-center gap-1 text-xs text-gray-500">
          <button type="button" onClick={expandAll} className={cn(TAP_MD, 'px-2 text-blue-700')}>Expand all</button>
          <button type="button" onClick={collapseAll} className={cn(TAP_MD, 'px-2 text-blue-700')}>Collapse all</button>
        </span>
      </nav>

      <StatsFilterBar params={params} options={options} isAdmin={isAdmin} selfSaId={selfSaId} today={today} allStart={allStart} counts={shellResult.status_split} isPending={isPending} onChange={onChange} onRemove={onRemove} onReset={onReset} />

      {error && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
          {error} <button type="button" className={cn(TAP_MD, 'ml-2 underline')} onClick={() => load(params)}>Retry</button>
        </div>
      )}

      <div className={cn('grid grid-cols-1 gap-5 transition-opacity', isPending && 'opacity-60')} aria-busy={isPending}>

      {lines ? <SummaryCard lines={lines} markdown={markdown} /> : <TextSkeleton lines={6} />}
      {insightsPending ? <TextSkeleton lines={3} />
        : <NotableChanges insights={insights} comparing={params.cmp} noPriorData={params.cmp && !cmp} onCompare={() => onChange({ cmp: true })} onDrill={openDrill} />}

      {/* 1. Volume and trend — only volume cards live here */}
      <TieredSection id="volume" title={SECTION_LABEL.volume} headline={`${fmtInt(k.total)} UIRs`} hint="How many, period by period, and how that compares with the previous period." {...sectionProps('volume')}>
        {(r) => {
          const gd = r.guard_days
          const perGuardDay = gd.days ? r.kpis.total / gd.days : null
          const prevPerGuardDay = previous && previous.guard_days.days ? previous.kpis.total / previous.guard_days.days : null
          const p = pivotSeries(r.series_status.map((x) => ({ ...x, k: x.status })), 'k', UIR_STATUSES)
          const spark = p.map((x) => UIR_STATUSES.reduce((a, s) => a + x[s], 0))
          return (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
                <KpiTile label="Total UIRs" value={fmtInt(r.kpis.total)} sub={`${fmtInt(r.kpis.guards)} guards · ${fmtInt(r.kpis.sites)} sites`} delta={pk ? fmtDelta(r.kpis.total, pk.total, { goodWhen: 'up', unit: '' }) : null} spark={spark} />
                <KpiTile label="UIRs per guard-day" value={perGuardDay === null ? '—' : perGuardDay.toFixed(2)} sub={`target ${targets.perGuardDay.toFixed(1)}`} delta={previous ? fmtDelta(perGuardDay ?? 0, prevPerGuardDay, { goodWhen: 'up', unit: '', decimals: 2, word: ['up', 'down'] }) : null} />
                <KpiTile label="Guards filing ≥ 2 a day" value={fmtPct(gd.ge2, gd.days)} tone="ok" sub={`${fmtInt(gd.days)} guard-days`} delta={previous ? fmtDelta(gd.days ? (gd.ge2 / gd.days) * 100 : 0, previous.guard_days.days ? (previous.guard_days.ge2 / previous.guard_days.days) * 100 : null, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }) : null} />
              </div>
              <PeriodChart result={r} by={params.by} basis={params.basis} mode={periodMode} onModeChange={setPeriodMode} showTable={showTable('period')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
              <DailyTrendCard result={r} previous={previous} showTable={showTable('daily')} onToggleTable={toggleTable} onViewAll={openView} />
            </>
          )
        }}
      </TieredSection>

      {/* 2. Incident types and criticality */}
      <TieredSection id="types" title={SECTION_LABEL.types} headline={`${fmtInt(shellResult.type_totals.length)} types · ${fmtPct(k.red_blue, k.total)} Red+Blue`} hint="What guards report and how serious it is." {...sectionProps('types')}>
        {(r) => (
          <>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[2fr_1fr]">
              <TypeMatrix result={r} by={params.by} showTable={showTable('types')} onToggleTable={toggleTable} onViewAll={openView} />
              <RiskByPeriod result={r} by={params.by} showTable={showTable('risk')} onToggleTable={toggleTable} onViewAll={openView} />
            </div>
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
              <ParetoCard result={r} showTable={showTable('pareto')} onToggleTable={toggleTable} onViewAll={openView} />
              <RiskDonutCard result={r} showTable={showTable('riskmix')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
              <ControllableCard result={r} showTable={showTable('controllable')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
            </div>
          </>
        )}
      </TieredSection>

      {/* 3. Where — every place-based card lives here */}
      <TieredSection id="where" title={SECTION_LABEL.where} headline={`${fmtInt(k.sites)} sites`} hint="Area → city → store for every client, plus the McDonald's-only cuts (region and PC)." {...sectionProps('where')}>
        {(r) => {
          // Inside the render prop, not at page level: this decides whether RegionPcCard
          // renders at all, and a page-level useMemo over a deferred key would throw
          // before its tier landed. Audit every derived value the same way.
          const mcdoTotal = r.by_region_pc.reduce((a, x) => a + x.n, 0)
          return (
            <>
              <div className={cn('grid grid-cols-1 gap-3', mcdoTotal ? 'lg:grid-cols-3' : 'lg:grid-cols-2')}>
                <AreaCityCard result={r} isAdmin={isAdmin} showTable={showTable('where-area')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
                {mcdoTotal > 0 && <RegionPcCard result={r} showTable={showTable('where-region')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />}
                <SiteTable result={r} showTable={showTable('sites')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
              </div>
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <QuadrantCard result={r} showTable={showTable('quadrants')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
                <RepeatIssuesTable result={r} showTable={showTable('repeat')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
              </div>
              <CompareTable result={r} params={params} options={options} today={today} showTable={showTable('compare')} onToggleTable={toggleTable} onViewAll={openView} />
            </>
          )
        }}
      </TieredSection>

      {/* 4. When */}
      <TieredSection id="when" title={SECTION_LABEL.when} headline={whenHeadline} hint="Timing patterns. Incident time is the guard's entered time in PHT." {...sectionProps('when')}>
        {(r) => (
          <>
            <CalendarHeatmap result={r} showTable={showTable('calendar')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <HeatmapGrid result={r} showTable={showTable('hour-dow')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
              <DowCard result={r} showTable={showTable('dow')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
            </div>
          </>
        )}
      </TieredSection>

      {/* 5. Report quality */}
      <TieredSection id="report-quality" title={SECTION_LABEL['report-quality']} headline={`${fmtPct(k.with_photo, k.total)} with photos`} hint="How complete the reports are: notified, photographed, located, and filed promptly. Each gauge is also a filter." {...sectionProps('report-quality')}>
        {(r) => (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <QualityGauges result={r} params={params} targets={targets} showTable={showTable('quality')} onToggleTable={toggleTable} onViewAll={openView} onChange={onChange} />
            <EvidenceBySite result={r} targets={targets} showTable={showTable('evidence')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
          </div>
        )}
      </TieredSection>

      {/* 6. Review pipeline — every pipeline card lives here and nowhere else */}
      <TieredSection id="pipeline" title={SECTION_LABEL.pipeline} headline={`${fmtInt(k.pending)} pending`} tag="internal" hint="Everything about getting a UIR from filed to decided: backlog, speed, outcomes." {...sectionProps('pipeline')}>
        {(r) => {
          const kk = r.kpis
          const p = pivotSeries(r.series_status.map((x) => ({ ...x, k: x.status })), 'k', UIR_STATUSES)
          const spark = { pending: p.map((x) => x.pending), approved: p.map((x) => x.approved), rejected: p.map((x) => x.rejected) }
          return (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
                <KpiTile label="Pending" value={fmtInt(kk.pending)} unit={fmtPct(kk.pending, kk.total)} tone="warn" sub={`${fmtInt(kk.pending_over_7d)} over 7 days · oldest ${Math.round(kk.oldest_pending_days)} d`} delta={pk ? fmtDelta(kk.pending, pk.pending, { goodWhen: 'down', unit: '' }) : null} spark={spark.pending} />
                <KpiTile label="Approved" value={fmtInt(kk.approved)} unit={`${fmtPct(kk.approved, kk.decided)} of decided`} tone="ok" delta={pk ? fmtDelta(kk.decided ? (kk.approved / kk.decided) * 100 : 0, pk.decided ? (pk.approved / pk.decided) * 100 : null, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }) : null} spark={spark.approved} />
                <KpiTile label="Rejected" value={fmtInt(kk.rejected)} unit={`${fmtPct(kk.rejected, kk.decided)} of decided`} tone="bad" delta={pk ? fmtDelta(kk.rejected, pk.rejected, { goodWhen: 'down', unit: '' }) : null} spark={spark.rejected} />
                <KpiTile label="For revision" value={fmtInt(kk.for_revision)} tone="rev" delta={pk ? fmtDelta(kk.for_revision, pk.for_revision, { goodWhen: 'down', unit: '' }) : null} />
                {/* goodWhen:'down' means a DROP in hours is the good case, and fmtDelta's `word`
                    tuple is [wordWhenGood, wordWhenBad] — so 'faster' comes first. */}
                <KpiTile label="Median turnaround" value={fmtHours(kk.turnaround_p50_h)} sub={`p90 ${fmtHours(kk.turnaround_p90_h)}`} delta={pk && kk.turnaround_p50_h !== null ? fmtDelta(kk.turnaround_p50_h, pk.turnaround_p50_h, { goodWhen: 'down', unit: 'h', decimals: 1, word: ['faster', 'slower'] }) : null} />
                <KpiTile label="Decided within 24 h" value={fmtPct(kk.within_24h, kk.decided)} sub={`target ${Math.round(targets.within24h * 100)} %`} delta={pk ? fmtDelta(kk.decided ? (kk.within_24h / kk.decided) * 100 : 0, pk.decided ? (pk.within_24h / pk.decided) * 100 : null, { goodWhen: 'up', unit: 'pts', decimals: 1, word: ['up', 'down'] }) : null} />
              </div>
              {/* The queue is per client and the bare `/uir` path IS McDonald's — see
                  lib/uir-stats/queue-link.ts. With no client picked this explorer spans
                  all of them, so it offers one link per section rather than guessing. */}
              <ChartCard id="status" title="Status split" tag="internal" hint={<span className="inline-flex flex-wrap items-center gap-2">{queueLinks.length > 1 && <span>Open in queue:</span>}{queueLinks.map((l) => <a key={l.key} className={cn(TAP_MD, 'inline-flex items-center text-blue-700')} href={l.href}>{l.label} →</a>)}</span>}
                state={kk.total ? 'ready' : 'empty'} summary={UIR_STATUSES.map((s) => `${s} ${r.status_split[s]}`).join(', ')} onViewAll={openView}>
                <StatusStack split={r.status_split} onPick={(s: UirStatus) => onChange({ status: [s] })} />
              </ChartCard>
              <TargetsCard result={r} targets={targets} isAdmin={isAdmin} showTable={showTable('targets')} onToggleTable={toggleTable} />
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <WaterfallCard result={r} statusFiltered={statusFiltered} showTable={showTable('waterfall')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
                <PendingOverTimeCard result={r} targets={targets} showTable={showTable('pending-over-time')} onToggleTable={toggleTable} onViewAll={openView} />
              </div>
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                <BacklogAgeCard result={r} showTable={showTable('backlog-age')} onToggleTable={toggleTable} onViewAll={openView} />
                <TurnaroundHistogram result={r} showTable={showTable('turnaround')} onToggleTable={toggleTable} onViewAll={openView} />
                <RejectionReasonsCard result={r} showTable={showTable('rejections')} onToggleTable={toggleTable} onViewAll={openView} />
              </div>
            </>
          )
        }}
      </TieredSection>

      {/* 7. People — who files and who decides */}
      <TieredSection id="people" title={SECTION_LABEL.people} tag="internal"
        headline={`${fmtInt(shellResult.headlines.sa_count)} SAs · ${fmtInt(k.guards)} guards`}
        hint="Attributed to the Security Assistant on record for the site, not to whoever reviewed the report."
        {...sectionProps('people')}>
        {(r) => (
          <>
            <SaTable result={r} targets={targets} isAdmin={isAdmin} showTable={showTable('by-sa')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />
            <GuardTable result={r} showTable={showTable('guards')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} range={{ from: params.from, to: params.to }} aiRatesHint={aiRatesHint} />
          </>
        )}
      </TieredSection>

      {/* 8. Data quality — the gaps, each with the way to close it */}
      <TieredSection id="dq" title={SECTION_LABEL.dq} tag="internal"
        headline={dqGaps === null ? undefined : `${dqGaps} ${dqGaps === 1 ? 'gap' : 'gaps'}`}
        hint="Counted inside the filters above, not across the whole organisation. Two of these are also filters; the rest link to the list that owns the fix."
        {...sectionProps('dq')}>
        {(r) => <DataQualityList result={r} isAdmin={isAdmin} showTable={showTable('dq')} onToggleTable={toggleTable} onViewAll={openView} onDrill={openDrill} />}
      </TieredSection>

      {/* PR4 adds the Client report section (`report`), the last id in SECTION_IDS
          with no <Section> on the page. It appends its id to RENDERED_SECTIONS above
          so the sticky nav grows with the page, exactly as PR3 did here. */}

      </div>

      <CardBoundary label="detail-panel" variant="section">
        <DetailPanel view={view} params={params} periodMode={periodMode} options={options} isAdmin={isAdmin} today={today} onNavigate={setView} onClose={() => setView(null)} onFilterPage={(p) => { setViewState(null); load(p, { clearView: true }) }} />
      </CardBoundary>

      <p className="text-xs text-gray-500">As of <PhtDateTime value={new Date(shellResult.meta.generated_at)} preset="medium" /> · numbers use the {params.basis} date in Asia/Manila, except where a card declares its own.</p>
    </div>
    </StatsBasisProvider>
  )
}
