// components/ci-stats/CiDetailPanel.tsx
'use client'
import { Fragment, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '@/components/ui/breadcrumb'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import AssignOwnerDialog from '@/components/reports/AssignOwnerDialog'
import UirsBeforeCard from '@/components/reports/UirsBeforeCard'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { allowedStages, serializeCiStatsParams, type CiStatsParams } from '@/lib/ci-stats/params'
import { viewParams, breadcrumbs, serializeCiView, type CiView, type CiDrill, type CiDrillKey } from '@/lib/ci-stats/view'
import { ciCardBasis, ciPageBasis } from '@/lib/ci-stats/basis'
import { declareDrillBasis, isStockSpec } from '@/lib/stats/basis'
import { ciKeysForCard } from '@/lib/ci-stats/keys'
import { FLOW_SERIES, flowBarDrill } from '@/lib/ci-stats/flow-bars'
import { CCTV_PERIOD_SERIES, cctvPeriodBarDrill, effortBarDrill, periodBarDrill, periodSeries, pinnedPeriodKey, DEFAULT_PERIOD_MODE, type CctvPeriodKey, type PeriodMode } from '@/lib/ci-stats/period-bars'
import { bucketLabel, pivotSeries } from '@/lib/uir-stats/series'
import { DOW_LONG } from '@/lib/uir-stats/where-when'
import { fmtInt, fmtPct, fmtDays, STAGE_LABEL, BAND_LABEL, BAND_RANGE, AGE_BUCKET_LABEL, FILING_LAG_LABEL } from '@/lib/ci-stats/format'
import { STAGES, type CiStatsNow, type CiStatsRow, type RiskKey, type Stage, type CritBand } from '@/lib/ci-stats/types'
import type { CiStatsForViewerShape } from '@/lib/ci-stats/viewer-projection'
import type { CiStatsOptions } from '@/lib/ci-stats/options'
import { ownerLabel } from '@/lib/critical-incidents/owner'
import { getCiStatsAction, getCiStatsNowAction, getCiStatsRowsAction } from '@/app/dashboard/reports/securityassistant/critical-incident/stats/actions'
import { assignIncident, getUirsBeforeIncident, type AssignableUser, type UirsBeforeResult } from '@/app/dashboard/reports/securityassistant/critical-incident/assign-actions'
import { RiskSwatch } from './RiskSwatch'
import { StagePill } from './StagePill'
import { CritChip } from './CritChip'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { withRowKeys } from '@/components/stats/list-row-key'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

const INC = '/dashboard/reports/securityassistant/critical-incident'
/** Static: only one drill drawer is ever mounted (the panel renders on a non-null `view`). */
const DESC_ID = 'ci-drill-basis'
/** What one slice of the period card's stack is, in the drawer's first column. The
 *  chart's own toggle says the same five words (CiPeriodChart's MODE_LABEL). */
const PERIOD_COLUMN: Record<PeriodMode, string> = { stage: 'Stage', risk: 'Risk code', type: 'Type', area: 'Area', client: 'Client' }
type Props = {
  view: CiView | null; params: CiStatsParams; periodMode: PeriodMode; options: CiStatsOptions; viewerId: string; isAdmin: boolean; isSa: boolean; ownFiledIds: ReadonlySet<string>; users: AssignableUser[]; today: string
  onNavigate: (v: CiView) => void; onClose: () => void
  /** Applies the trail's filters to the page AND clears `view` in ONE url write. */
  onFilterPage: (p: CiStatsParams) => void
}
/** `drill` may be MORE than one step: the flow card's rows carry a series marker plus
 *  the period, because the number on the row is only reproducible on that series' date. */
export type ListRow = { label: string; risk?: RiskKey; n: number; drill?: CiDrill | CiDrill[] }
/**
 * `total` and `fmt` exist for the ONE list whose figures are not a count of incidents:
 * the effort card states HOURS, so "share" has to be a share of the hours listed, not of
 * the cohort's row count (47.5 hours over 23 incidents is not 207%), and the value cell
 * has to keep its tenth. Every other list leaves them unset and renders against the
 * cohort total, exactly as before.
 */
export type CardList = { columns: [string, string]; rows: ListRow[]; total?: number; fmt?: (n: number) => string }
const asArr = (d: CiDrill | CiDrill[]) => (Array.isArray(d) ? d : [d])

/**
 * The live list for a STOCK card. The three cards in "Right now" are fed by ci_stats_now,
 * which has no date window at all, so their drill cannot be built from the period result:
 * doing that is what made an open case older than the window disappear from its own
 * board's drawer, and put resolved and emailed cases in it.
 *
 * The owner breakdown comes from the LIVE owners with an explicit unowned row — NOT from
 * `by_resolver`, which groups by who RESOLVED something and therefore omits every owner
 * who has resolved nothing (reviewer: not defensible). The unowned row is deliberately
 * not drillable: `owner` takes a uuid, and there is no filter value for "nobody".
 */
export function liveList(card: string, now: CiStatsNow): CardList | null {
  if (card === 'owners' || card === 'board') {
    return {
      columns: ['Owner', 'Open now'],
      rows: now.owners.map((o) => ({
        label: o.user_id ? (o.name ?? 'Owner') : 'Unassigned',
        n: o.open,
        drill: o.user_id ? { key: 'owner', value: o.user_id } : undefined,
      })),
    }
  }
  if (card === 'ages') {
    const b = now.age_buckets
    return {
      columns: ['Age', 'Open now'],
      // Not drillable: there is no age filter to narrow to, and a row that looks
      // clickable and does nothing is worse than one that plainly is not.
      // Same words as the bars, from the same owner — these two lists had drifted
      // into "Under 7 days" against "< 7 days" for one bucket.
      rows: (['lt7', 'd7_14', 'd14_30', 'gt30'] as const).map((k) => ({ label: AGE_BUCKET_LABEL[k], n: b[k] })),
    }
  }
  return null
}

/**
 * The payload a card may be rendered from, or null while its own keys are in flight.
 *
 * The panel fetches a PARTIAL result — `ciKeysForCard(card)`, not all 39 blocks — so a
 * result belonging to the previously opened card is not merely stale: it is missing the
 * block the new card reads. `cardList` would throw on it, and `tsc` cannot catch that
 * (the payload is cast to the complete shape when it is stored). The effect that refetches
 * clears `result`, but an effect runs AFTER the render that changed `view`, so there is
 * always one render with the new card and the old keys — which is exactly what threw
 * "Cannot read properties of undefined (reading 'by_period')" into the CardBoundary the
 * first time two period cards read two different blocks.
 *
 * The period card carries a SECOND axis of the same gap: its keys follow the split
 * (CI_PERIOD_MODE_KEYS), so a payload fetched under another split is missing the block
 *  is about to read even though the card has not changed. Same one-render
 * window, same TypeError; it is checked here rather than relied upon not to happen.
 */
export function payloadForCard<T>(
  card: string | null,
  result: { card: string; mode: PeriodMode; data: T } | null,
  mode: PeriodMode = DEFAULT_PERIOD_MODE,
): T | null {
  if (!card || !result || result.card !== card) return null
  if (card === 'period' && result.mode !== mode) return null
  return result.data
}

/** The full list for a card at the current drill level (one level per click). */
// Exported for components/ci-stats/__tests__/CiDetailPanel.keys.test.tsx, which drives the
// REAL function through a recording Proxy so the partial-response contract cannot drift
// from what the panel actually reads. Same shape as uir-stats/DetailPanel.
export function cardList(card: string, r: CiStatsForViewerShape, by: CiStatsParams['by'], basis: CiStatsParams['basis'] = 'incident', trail: readonly CiDrill[] = [], mode: PeriodMode = DEFAULT_PERIOD_MODE): CardList | null {
  const sum = <T,>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0)
  if (card === 'types' || card === 'pareto' || card === 'ctrl_type' || card === 'cctv_type') return { columns: ['Incident type', 'CIs'], rows: r.type_totals.map((t) => ({ label: t.type, risk: t.risk === 'none' ? undefined : t.risk, n: t.n, drill: { key: 'type', value: t.type } })) }
  // The flow card draws THREE series on three different dates, and until the
  // `seriesDrill` declaration landed only the inflow had rows behind it. Each series now
  // gets its own group of periods, and each row carries a `bar` marker as well as the
  // period — the marker is what re-queries the row on ITS series' date, so the number on
  // the row and the rows behind it are the same set. Measured against the RPC's own
  // arithmetic on prod, 14 buckets x 3 series, all 42 equal.
  //
  // Once a bar IS pinned the list narrows to that one series and goes back to listing
  // bare periods, which is exactly the second-level behaviour #1125 fixed (a bucket drill
  // may follow a bucket drill and lists the DAYS inside the first).
  //
  // `open` is the exception and is terminal: it is a level at a boundary, not a window,
  // so its cohort is the whole unbounded pile with an `open_as_of` — listing "flow
  // periods" under that would be a 10-year day-by-day list answering nothing.
  if (card === 'flow') {
    const pinned = trail.find((d) => d.key === 'bar')?.value ?? null
    // `open` is TERMINAL and has no list at all. Its cohort is the whole unbounded pile
    // with an `open_as_of`, so "the flow periods of this view" would be one row per
    // bucket of a ten-year window — measured live: 3,651 day rows, with React duplicate-
    // key warnings because a label like "15 Jul" repeats once a year. The panel's own
    // "Incidents behind this view" table is the payload, which is what the reader wanted.
    if (pinned === 'open') return null
    if (pinned) {
      const s = FLOW_SERIES.find((x) => x.key === pinned)
      if (!s) return null
      return { columns: ['Period', s.label], rows: r.resolution.flow.map((f) => ({
        label: bucketLabel(f.bucket, by), n: s.pick(f),
        drill: flowBarDrill(s.key, f.bucket, trail) ?? undefined,
      })) }
    }
    return { columns: ['Series and period', 'CIs'], rows: FLOW_SERIES.flatMap((s) => r.resolution.flow.map((f) => ({
      label: `${s.label} · ${bucketLabel(f.bucket, by)}`, n: s.pick(f),
      drill: flowBarDrill(s.key, f.bucket, trail) ?? undefined,
    }))) }
  }
  // The period card lists the stack's SLICES, one row per slice and period, because that
  // is what its bars are. The split (stage / risk / type / area / client) reaches the
  // drawer through the `split` URL param — while it was local state inside CiPeriodChart
  // this branch could only list bare periods, so every segment drilled one step deeper
  // than the row beside it. Both halves now read `periodSeries`, so the row's figure IS
  // the bar's figure and its trail IS the bar's trail.
  //
  // Shape follows the flow and CCTV cards: at level 0 a row is slice-and-period; once a
  // slice is pinned the list is already narrowed to it and goes back to bare periods,
  // which at that point are the DAYS inside the period clicked (#1125).
  if (card === 'period') {
    const stack = periodSeries(mode, r)
    const pinned = pinnedPeriodKey(stack, trail)
    const drillFor = (k: string, bucket: string) => periodBarDrill(stack, k, bucket, { basis, trail }) ?? undefined
    if (pinned) {
      return { columns: ['Period', stack.label(pinned)], rows: stack.rows.map((x) => ({
        label: bucketLabel(x.bucket, by), n: x[pinned], drill: drillFor(pinned, x.bucket),
      })) }
    }
    return { columns: [`${PERIOD_COLUMN[mode]} and period`, 'CIs'], rows: stack.keys.flatMap((k) => stack.rows.map((x) => ({
      label: `${stack.label(k)} · ${bucketLabel(x.bucket, by)}`, n: x[k], drill: drillFor(k, x.bucket),
    }))) }
  }
  // Its OWN metric, not the page's incident counts. Until this split all three of these
  // cards shared one branch reading `series_stage`, so the CCTV card's drawer answered
  // "how many incidents in this period" under a chart drawing "how many CCTV requests" —
  // a card and its drawer stating different facts, which is the shape every class-A
  // defect on these dashboards has had. Same series and same `pick` the bars use.
  if (card === 'cctv_period') {
    const pinned = (trail.find((d) => d.key === 'cctv')?.value ?? null) as CctvPeriodKey | null
    if (pinned) {
      const s = CCTV_PERIOD_SERIES.find((x) => x.key === pinned)
      if (!s) return null
      return { columns: ['Period', s.label], rows: r.cctv.by_period.map((b) => ({
        label: bucketLabel(b.bucket, by), n: s.pick(b),
        drill: cctvPeriodBarDrill(s.key, b.bucket, trail) ?? undefined,
      })) }
    }
    return { columns: ['Series and period', 'CIs'], rows: CCTV_PERIOD_SERIES.flatMap((s) => r.cctv.by_period.map((b) => ({
      label: `${s.label} · ${bucketLabel(b.bucket, by)}`, n: s.pick(b),
      drill: cctvPeriodBarDrill(s.key, b.bucket, trail) ?? undefined,
    }))) }
  }
  // HOURS, in the units the bar is drawn in. `total` is the hours listed rather than the
  // cohort's incident count, because that is what a share of this column means.
  if (card === 'effort') {
    const rows = r.effort.by_period.map((b) => ({ label: bucketLabel(b.bucket, by), n: b.hours, drill: effortBarDrill(b.bucket) }))
    return { columns: ['Period', 'Hours'], rows, total: rows.reduce((a, x) => a + x.n, 0), fmt: (n) => n.toFixed(1) }
  }
  if (card === 'risk') { const t = new Map<RiskKey, number>(); r.series_risk.forEach((x) => t.set(x.risk, (t.get(x.risk) ?? 0) + x.n)); return { columns: ['Risk code', 'CIs'], rows: (['blue', 'red', 'orange', 'green'] as RiskKey[]).map((k) => ({ label: `Code ${k}`, risk: k, n: t.get(k) ?? 0, drill: { key: 'risk', value: k } })) } }
  // Delivery and the lag card are pinned to the EMAILED date (lib/ci-stats/basis.ts), and
  // narrowing the basis narrows which stages are selectable with it — emailed can only
  // express 'emailed'. A 'stage=open' drill under that cohort filtered to nothing, and
  // viewParams' empty-set fallback then restored every allowed stage, so a row printing
  // "Open · 0" opened the card's FULL cohort (58 rows, prod 2026-09-14). Rows the cohort
  // cannot express are now plainly not clickable, which is the same call `ages` and
  // `filing` already make above.
  //
  // `stage` is NOT in this list any more: it was never a rendered card, only the id the L5
  // insight opened, and that rule now opens `lag` — the card that actually displays its
  // number. With no entry point left it was an unregistered id with no basis and no
  // breadcrumb label, so its branch and its CI_KEYS_BY_CARD entry are gone.
  if (card === 'delivery' || card === 'lag') {
    // TERMINAL, like the flow card's "Open at end" bar. Under `bar=awaiting` the cohort
    // is already the whole live resolved-not-yet-emailed pile at one stage, so a stage
    // breakdown under it is one row and four zeroes. The panel's own "Incidents behind
    // this view" table is the payload the reader came for.
    if (trail.some((d) => d.key === 'bar' && d.value === 'awaiting')) return null
    const selectable = allowedStages(basis)
    return { columns: ['Stage', 'CIs'], rows: STAGES.map((s) => ({ label: STAGE_LABEL[s], n: r.stage_split[s], drill: selectable.includes(s) ? { key: 'stage', value: s } : undefined })) }
  }
  if (card === 'crit' || card === 'bands' || card === 'ttr' || card === 'quadrant') { const bands: CritBand[] = ['minor', 'moderate', 'serious', 'severe']; return { columns: ['Criticality band', 'CIs'], rows: bands.map((b) => ({ label: BAND_LABEL[b], n: r.crit_hist.counts.slice(BAND_RANGE[b][0] - 1, BAND_RANGE[b][1]).reduce((a, x) => a + x, 0), drill: { key: 'band', value: b } })) } }
  if (card === 'area') return { columns: ['Area', 'CIs'], rows: Array.from(new Set(r.by_area_city.map((x) => x.area))).map((a) => ({ label: a, n: sum(r.by_area_city.filter((x) => x.area === a), (x) => x.n), drill: { key: 'area', value: a } })) }
  if (card === 'region') return { columns: ['PC', 'CIs'], rows: r.by_region_pc.map((x) => ({ label: x.pc ?? 'No store record', n: x.n, drill: x.pc ? { key: 'pc', value: x.pc } : undefined })) }
  if (card === 'sites' || card === 'repeat' || card === 'evidence') return { columns: ['Site', 'CIs'], rows: r.sites.map((s) => ({ label: s.site, n: s.n, drill: s.detachment_id ? { key: 'det', value: s.detachment_id } : undefined })) }
  // The OUTSTANDING rows' own sites, not every site in the window. Listing r.sites made a
  // card showing one outstanding hand-over open a drawer of every site that had any
  // incident at all -- the reported period-card predicate defect.
  if (card === 'cctv_out') {
    const bySite = new Map<string, { label: string; det: string | null; n: number }>()
    for (const o of r.cctv.outstanding) {
      const key = o.detachment_id ?? `__nosite:${o.site ?? ''}`
      const e = bySite.get(key)
      if (e) e.n += 1
      else bySite.set(key, { label: o.site ?? 'No site', det: o.detachment_id, n: 1 })
    }
    return { columns: ['Site', 'Outstanding'], rows: Array.from(bySite.values()).map((s) => ({ label: s.label, n: s.n, drill: s.det ? { key: 'det', value: s.det } : undefined })) }
  }
  if (card === 'by_sa' || card === 'calibration') return { columns: ['Security Assistant', 'CIs'], rows: r.by_sa.map((s) => ({ label: s.name ?? 'SA', n: s.filed, drill: s.sa_id ? { key: 'sa', value: s.sa_id } : undefined })) }
  if (card === 'by_resolver') return { columns: ['Resolver', 'Resolved'], rows: r.by_resolver.map((s) => ({ label: s.name ?? 'Resolver', n: s.resolved, drill: { key: 'resolver', value: s.user_id } })) }
  if (card === 'gauges') {
    // Six rows for six gauges. It used to share the CCTV funnel's rows, so "Filed
    // within 24 h" opened a list of hand-over steps — four rows about a different
    // question, none of which was the one clicked.
    const q = r.quality
    const gap = (n: number, of: number) => Math.max(0, of - n)
    return { columns: ['Quality gap', 'CIs'], rows: [
      { label: 'Filed more than 24 h after the incident', n: gap(q.filed_within_24h, q.total), drill: { key: 'filed24' as const, value: '0' } },
      { label: 'No photos', n: gap(q.photos, q.total), drill: { key: 'photos' as const, value: '0' } },
      { label: 'No video', n: gap(q.video, q.total), drill: { key: 'video' as const, value: '0' } },
      { label: 'No GPS', n: gap(q.gps, q.total), drill: { key: 'gps' as const, value: '0' } },
      { label: 'No time spent recorded', n: gap(q.time_spent, q.total), drill: { key: 'time_spent' as const, value: '0' } },
      // The one gauge measured against a denominator of its own: forms are only owed
      // where footage was requested, so its gap is over cctv_form_den, not the cohort.
      { label: 'CCTV requested with no form on file', n: gap(q.cctv_form_num, q.cctv_form_den), drill: { key: 'cctv' as const, value: 'no_form' } },
    ] }
  }
  if (card === 'cctv') return { columns: ['CCTV step', 'CIs'], rows: [['requested', 'Requested', r.cctv.funnel.requested], ['form', 'Form on file', r.cctv.funnel.form], ['given', 'Given to police', r.cctv.funnel.given], ['outstanding', 'Outstanding', r.kpis.cctv_outstanding]].map(([k, l, n]) => ({ label: l as string, n: n as number, drill: { key: 'cctv', value: k as string } })) }
  // `day`, not `bucket`: a calendar cell is one calendar day, and interpreting it through
  // the page's `by` made one click select the whole week or month it fell in. These three
  // cards are pinned to the incident date, so cardCohort has already put the drill on the
  // incident basis and from = to = that day is exactly the cell clicked.
  if (card === 'calendar') return { columns: ['Day', 'CIs'], rows: r.calendar.map((d) => ({ label: d.day, n: d.n, drill: { key: 'day', value: d.day } })) }
  // These two used to list calendar days as well, so the drawer behind "Time of day"
  // and behind "Day of week" answered the CALENDAR's question — a list of dates under
  // a card about which hour, or which weekday. Each lists its own buckets now, and
  // each row is a real drill (migration 20260915150000 gave `hour` and `dow` meaning).
  if (card === 'hours') {
    const byHour = Array.from({ length: 24 }, () => 0)
    for (const c of r.hour_dow) byHour[c.hour] += c.n
    return { columns: ['Hour', 'CIs'], rows: byHour.map((n, h) => ({ label: `${String(h).padStart(2, '0')}:00\u2013${String((h + 1) % 24).padStart(2, '0')}:00`, n, drill: { key: 'hour' as const, value: String(h) } })) }
  }
  // `dow` is a plain seven-element array indexed Monday-first, matching extract(isodow).
  if (card === 'dow') return { columns: ['Weekday', 'CIs'], rows: r.dow.map((n, i) => ({ label: DOW_LONG[i], n, drill: { key: 'dow' as const, value: String(i + 1) } })) }
  // Filing lag is a cohort card, so it lists its OWN buckets rather than the calendar's
  // incident days -- drilling one of those would have narrowed a page-basis window with an
  // incident-basis day. Not drillable: there is no filing-lag filter to narrow to.
  if (card === 'filing') {
    const h = r.filing_lag_hist
    return { columns: ['Filing lag', 'CIs'], rows: (['lt2h', 'h2_24', 'd1_3', 'd3_7', 'gt7'] as const).map((k) => ({ label: FILING_LAG_LABEL[k], n: h[k] })) }
  }
  return null
}
function pht(v: unknown): string { if (typeof v !== 'string') return ''; const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : formatPhtDateTime(d, 'medium') }

export function CiDetailPanel({ view, params, periodMode, options, viewerId, isAdmin, isSa, ownFiledIds, users, today, onNavigate, onClose, onFilterPage }: Props) {
  // The PROJECTED shape, not CiStatsResult: this panel's data comes from
  // getCiStatsAction, which redacts the admin-only delivery fields. It used to
  // `as CiStatsResult` the payload, which is exactly how a projection gets
  // laundered back into "the complete result" — the cast is gone.
  // Paired with the card it was FETCHED FOR. The payload is a partial — one card's keys,
  // not all 39 — so a result belonging to the previously opened card is not merely stale,
  // it is missing the block the new card reads. Rendering across that gap threw
  // "Cannot read properties of undefined (reading 'by_period')" out of `cardList` and into
  // the panel's CardBoundary: the effect below clears it, but an effect runs AFTER the
  // render that changed `view`, so there is always one render with the new card and the
  // old keys. Invisible while the three period cards all read `series_stage`; immediate
  // once each reads its own block. Found in the browser — `tsc` cannot see it (line 271's
  // cast calls the partial a complete result) and no test opened two cards in a row.
  const [result, setResult] = useState<{ card: string; mode: PeriodMode; data: CiStatsForViewerShape } | null>(null)
  // Only fetched for a stock card. Its own state rather than a discriminated union with
  // `result` because the panel header's KPI strip still comes from `result` either way.
  const [live, setLive] = useState<CiStatsNow | null>(null)
  const [rows, setRows] = useState<CiStatsRow[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [uirs, setUirs] = useState<UirsBeforeResult | null>(null)
  const [isPending, startTransition] = useTransition()
  const opener = useRef<HTMLElement | null>(null)
  const loadKey = useRef<string | null>(null)

  const narrowed = useMemo(() => (view ? viewParams(params, view, today) : params), [params, view, today])
  const search = useMemo(() => serializeCiStatsParams(narrowed, today).toString(), [narrowed, today])
  const viewKey = useMemo(() => serializeCiView(view), [view])

  // Capture the opener while CLOSED — Radix's focus trap is a child effect and has already moved focus by the time the load effect runs.
  useEffect(() => { if (viewKey) return; const f = (e: FocusEvent) => { opener.current = e.target as HTMLElement | null }; document.addEventListener('focusin', f); return () => document.removeEventListener('focusin', f) }, [viewKey])

  useEffect(() => {
    // Both guards: viewKey is the stable identity the effect is keyed on, and `view`
    // itself is what the card's key list is read from.
    if (!viewKey || !view) return
    // The split is part of the identity of a period-card load: it changes which keys the
    // call asks for, so two loads that differ only by it are NOT the same request.
    const key = `${viewKey}::${search}::${periodMode}`; loadKey.current = key
    setResult(null); setLive(null); setRows([]); setHasMore(false); setError(null); setQ(''); setUirs(null)
    const stock = isStockSpec(ciCardBasis(view.card))
    // A drilled URL opens this panel on page load: not before the page has
    // finished streaming in (lib/ui/stream-settled.ts). The wait is OUTSIDE the
    // transition: an async transition held open keeps every other router update
    // on the page entangled behind it.
    void whenStreamSettled().then(() => {
      if (loadKey.current !== key) return
      startTransition(async () => {
        // The panel is a fresh call under the drilled filter, so it cannot slice the page's
        // result -- but it only needs the keys THIS card reads, not all 39.
        //
        // A STOCK card additionally reads ci_stats_now: its list is "what is open right
        // now", which the period RPC cannot answer at any window. `search` is already the
        // stock window (cardCohort), and toNowRpcInput strips the date keys again on the
        // server, so both calls describe the same set.
        const [a, b, c] = await Promise.all([
          getCiStatsAction(search, ciKeysForCard(view.card, periodMode)),
          getCiStatsRowsAction(search, null),
          stock ? getCiStatsNowAction(search) : Promise.resolve(null),
        ])
        if (loadKey.current !== key) return
        if ('error' in a) return setError(a.error)
        if ('error' in b) return setError(b.error)
        if (c && 'error' in c) return setError(c.error)
        setResult({ card: view.card, mode: periodMode, data: a.data.current as CiStatsForViewerShape }); setRows(b.rows); setHasMore(b.hasMore)
        if (c && 'ok' in c) setLive(c.data)
        // A drill that lands on ONE incident shows its summary and the UIRs at its site in the week before (spec §7).
        if (b.rows.length === 1 && !b.hasMore) { const u = await getUirsBeforeIncident(b.rows[0].id); if (loadKey.current === key) setUirs(u) }
      })
    })
    // `periodMode` is in the deps because it changes WHICH keys this call asks for: the
    // period drawer lists the stack's slices, so a split changed while it is open needs
    // the other series block or `cardList` reads an absent key.
  }, [viewKey, search, periodMode])

  const loadMore = () => startTransition(async () => { const key = loadKey.current; const last = rows[rows.length - 1]?.id ?? null; const b = await getCiStatsRowsAction(search, last); if (loadKey.current !== key) return; if ('error' in b) return setError(b.error); setRows((r) => [...r, ...b.rows]); setHasMore(b.hasMore) })
  const close = () => { const el = opener.current; onClose(); if (el) setTimeout(() => el.focus(), 0) }
  if (!view) return null

  const names: Partial<Record<CiDrillKey, Record<string, string>>> = {
    client: Object.fromEntries(options.clients.map((c) => [c.id, c.name])), sa: Object.fromEntries(options.sas.map((s) => [s.id, s.name])),
    owner: Object.fromEntries(options.owners.map((u) => [u.id, u.name])), resolver: Object.fromEntries(options.resolvers.map((u) => [u.id, u.name])),
    det: Object.fromEntries(rows.filter((r) => r.site).map((r) => [String(r.detachment_id ?? ''), String(r.site)])),
    cctv: { requested: 'Requested', form: 'Form on file', given: 'Given to police', outstanding: 'Outstanding' },
  }
  // `narrowed.by`, not `params.by`: after a bucket drill viewParams() sets by:'day'
  // (view.ts), and labelling later crumbs with the PAGE's original granularity mislabels
  // the buckets actually in effect.
  const crumbs = breadcrumbs(view, { by: narrowed.by, names })
  // The drill's half of "no card may pick a basis silently" — the stock cards in
  // particular drill to a window that is not the page's, and said nothing about it.
  const drillBasisLine = declareDrillBasis(ciCardBasis(view.card), view.drill, ciPageBasis(params.basis))
  // A stock card lists LIVE rows; every other card lists its own period key.
  // Only this card's own payload counts as loaded; anything else is the skeleton.
  const loaded = payloadForCard(view.card, result, periodMode)
  const list = live ? liveList(view.card, live) : loaded ? cardList(view.card, loaded, narrowed.by, narrowed.basis, view?.drill ?? [], periodMode) : null
  // Keys assigned in SOURCE order, before the filter and the sort, so a row keeps its
  // key as the user types — see components/stats/list-row-key.ts.
  const filtered = list ? withRowKeys(list.rows).filter((r) => r.label.toLowerCase().includes(q.toLowerCase())).sort((a, b) => b.n - a.n) : []
  const k = loaded?.kpis
  const single = rows.length === 1 && !hasMore ? rows[0] : null
  const exportHref = `/api/export/ci-stats?${search}&format=csv`
  const incidentsHref = single ? `${INC}/${single.id}` : INC

  return (
    <Sheet open onOpenChange={(o) => { if (!o) close() }}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-[960px]" aria-describedby={DESC_ID}>
        <SheetHeader>
          <Breadcrumb><BreadcrumbList>
            {crumbs.map((c, i) => (
              // BreadcrumbSeparator and BreadcrumbItem both render an <li> — they
              // must be SIBLINGS inside BreadcrumbList, never nested, or the browser
              // repairs the invalid <li><li> nesting itself and React's hydration
              // then mismatches the server tree (found live, spec §7's own drill).
              <Fragment key={i}>
                {i > 0 && <BreadcrumbSeparator />}
                <BreadcrumbItem>
                  {i === crumbs.length - 1 ? <BreadcrumbPage>{c.label}</BreadcrumbPage>
                    : <BreadcrumbLink asChild><button type="button" onClick={() => (c.view ? onNavigate(c.view) : close())} className={cn(TAP_MD, 'rounded px-1 text-blue-700 hover:underline')}>{c.label}</button></BreadcrumbLink>}
                </BreadcrumbItem>
              </Fragment>
            ))}
          </BreadcrumbList></Breadcrumb>
          <SheetTitle className="sr-only">{crumbs.map((c) => c.label).join(' › ')}</SheetTitle>
          {/* The drawer had no description at all, so a screen reader announced only
              the joined breadcrumb on open (and Radix warns about the missing
              SheetDescription). This sentence already says which cohort and which
              date the rows below are built on — exactly what a description is for —
              so it is named as one rather than duplicated into a second string that
              could drift from it. */}
          <p id={DESC_ID} className="pt-0.5 text-xs text-gray-500">{drillBasisLine}</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button type="button" onClick={() => onFilterPage(narrowed)} className={cn(TAP_MD, 'rounded-md border px-3 text-sm font-medium')}>Filter page to this</button>
            <Link href={incidentsHref} className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')}>Open in Incidents →</Link>
            <a href={exportHref} className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')}>Export these rows</a>
          </div>
        </SheetHeader>

        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
        {/* The same three attributes TieredSection's SectionSkeleton carries. Without
            them, opening a drill announced the breadcrumb and then went silent for the
            length of the fetch — the reader had no way to tell a slow drawer from an
            empty one. */}
        {!loaded && !error && (
          <div aria-busy="true" aria-live="polite" className="mt-4 grid gap-3">
            <span className="sr-only">Loading these rows…</span>
            <Skeleton className="h-16" /><Skeleton className="h-40" />
          </div>
        )}

        {loaded && k && (
          <div className="mt-4 grid gap-4">
            <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              {[['CIs', fmtInt(k.total)], ['Open', fmtInt(k.open)], ['Median resolve', fmtDays(k.ttr_p50_d)], ['Red + Blue', fmtPct(k.red_blue, k.total)]].map(([l, v]) => <div key={l} className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">{l}</div><div className="text-lg font-semibold tabular-nums">{v}</div></div>)}
            </div>

            {single && (
              <div className="grid gap-3 rounded-md border p-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Link href={`${INC}/${single.id}`} className={cn(TAP_MD, 'inline-flex items-center font-mono text-blue-700 hover:underline')}>{String(single.ref ?? '')}</Link>
                  <RiskSwatch risk={String(single.risk) as RiskKey} /> <span>{String(single.type ?? '')}</span> <span className="text-gray-500">· {String(single.site ?? 'No site')}</span>
                  <StagePill stage={String(single.stage) as Stage} short /> <CritChip value={single.criticality as number | null} />
                </div>
                <p className="text-xs text-gray-600">CCTV: {single.cctv_given ? 'given to police' : single.cctv_form ? 'form on file, not given' : single.cctv_requested ? 'requested, no form' : 'not requested'} · Filed {pht(single.filed_at)} · Owner {ownerLabel({ assignedTo: (single.owner_id as string | null) ?? null, ownerName: (single.owner as string | null) ?? null }, viewerId)}</p>
                {/* isSa comes from the viewer, NOT from !isAdmin — see CaseBoard.
                    Was: this panel only renders on the Stats page, gated
                    SA/admin-only at the route (requireSaOrAdmin) — a non-admin
                    viewer here is always an SA, never a supervisor. */}
                <AssignOwnerDialog ids={[single.id]} assignedTo={(single.owner_id as string | null) ?? null} viewerId={viewerId} isAdmin={isAdmin} isSa={isSa} submittedBy={ownFiledIds.has(single.id) ? viewerId : null} users={users}
                  onAssign={async (ids, uid) => { const r = await assignIncident(ids[0], uid); if ('ok' in r) setRows([{ ...single, owner_id: uid, owner: users.find((u) => u.id === uid)?.name ?? null }]); return r }} />
                {uirs && <UirsBeforeCard result={uirs} siteName={(single.site as string | null) ?? null} />}
              </div>
            )}

            {list && !single && (
              <div className="grid gap-2">
                {/* Agrees with what the table below actually shows: a search narrows to
                    `filtered`, and "all N" was claiming the unfiltered total even while
                    the rows on screen were a subset of it. */}
                <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-semibold">{list.columns[0]} · {q ? `${fmtInt(filtered.length)} of ${fmtInt(list.rows.length)}` : `all ${fmtInt(list.rows.length)}`}</h3><Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" aria-label="Search this list" className={cn(TAP_MD, 'max-w-[220px]')} /></div>
                <Table>
                  <TableHeader><TableRow><TableHead>{list.columns[0]}</TableHead><TableHead className="text-right">{list.columns[1]}</TableHead><TableHead className="text-right">Share</TableHead></TableRow></TableHeader>
                  <TableBody>{filtered.length === 0 ? (
                <TableRow><TableCell colSpan={3} className="py-6 text-center text-sm text-gray-500">No rows match “{q}”. Clear the search to see all {fmtInt(list.rows.length)}.</TableCell></TableRow>
              ) : filtered.map((r) => (
                    // Keyed by the row's DRILL, not its label or its index in `filtered`:
                    // two rows can share a label (a duplicate SA/site name, a bucket label
                    // that repeats once a year), and an index into the FILTERED list moves
                    // under the reader as they type. See components/stats/list-row-key.ts.
                    <TableRow key={r.rowKey} className={r.drill ? cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS) : ''} {...rowActivation(r.drill ? () => onNavigate({ card: view.card, drill: [...view.drill, ...asArr(r.drill!)] }) : undefined)}>
                      <TableCell>{r.risk && <RiskSwatch risk={r.risk} />} <span className={r.drill ? 'ml-1 text-blue-700' : 'ml-1'}>{r.label}</span></TableCell>
                      <TableCell className="text-right tabular-nums">{(list.fmt ?? fmtInt)(r.n)}</TableCell><TableCell className="text-right tabular-nums text-gray-500">{fmtPct(r.n, list.total ?? k.total)}</TableCell>
                    </TableRow>))}</TableBody>
                </Table>
              </div>
            )}

            <div className="grid gap-2">
              <h3 className="text-sm font-semibold">Incidents behind this view · {fmtInt(k.total)}{rows.length < k.total ? ` (showing ${fmtInt(rows.length)})` : ''}</h3>
              <div className="-mx-1 overflow-x-auto"><Table>
                <TableHeader><TableRow><TableHead>Ref</TableHead><TableHead>Incident</TableHead><TableHead>Site</TableHead><TableHead>Type</TableHead><TableHead>Code</TableHead><TableHead>Crit</TableHead><TableHead>Stage</TableHead><TableHead>Owner</TableHead></TableRow></TableHeader>
                <TableBody>{rows.map((r) => (
                  // No `det` drill when the row has no detachment: params.ts serializes
                  // `if (p[k])`, so an empty string is dropped from both the URL and the
                  // RPC input — the drill would return the unchanged cohort while
                  // breadcrumbs() still pushed a blank extra crumb.
                  <TableRow key={r.id} className={cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS)} {...rowActivation(r.detachment_id ? () => onNavigate({ card: view.card, drill: [...view.drill, { key: 'det', value: String(r.detachment_id) }] }) : undefined)}>
                    <TableCell><Link href={`${INC}/${r.id}`} onClick={(e) => e.stopPropagation()} className={cn(TAP_MD, 'inline-flex items-center font-mono text-xs text-blue-700 hover:underline')}>{String(r.ref ?? '')}</Link></TableCell>
                    <TableCell className="whitespace-nowrap text-xs">{pht(r.incident_at)}</TableCell><TableCell className="max-w-[160px] truncate">{String(r.site ?? '')}</TableCell><TableCell className="max-w-[160px] truncate">{String(r.type ?? '')}</TableCell>
                    <TableCell><RiskSwatch risk={String(r.risk) as RiskKey} /></TableCell><TableCell><CritChip value={r.criticality as number | null} /></TableCell><TableCell><StagePill stage={String(r.stage) as Stage} short /></TableCell>
                    <TableCell className="text-xs">{ownerLabel({ assignedTo: (r.owner_id as string | null) ?? null, ownerName: (r.owner as string | null) ?? null }, viewerId)}</TableCell>
                  </TableRow>))}</TableBody>
              </Table></div>
              {hasMore && <button type="button" onClick={loadMore} disabled={isPending} className={cn(TAP_MD, 'justify-self-start rounded-md border px-3 text-sm')}>{isPending ? 'Loading…' : 'Load more'}</button>}
            </div>
          </div>
        )}
        {/* The drawer's own state key — `types|type=Theft|risk=red`. It is here for
            the e2e suite and for debugging, NOT for a person: read aloud it is noise at
            the end of every single drill. A data- attribute keeps the selector working
            and takes it out of the accessibility tree. The drawer's readable identity is
            the breadcrumb, which SheetTitle already carries. */}
        <div hidden data-ci-view={serializeCiView(view) ?? undefined} />
      </SheetContent>
    </Sheet>
  )
}
