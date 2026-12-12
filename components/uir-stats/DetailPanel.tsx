'use client'
import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { serializeUirStatsParams, type UirStatsParams } from '@/lib/uir-stats/params'
import { viewParams, breadcrumbs, serializeView, type View, type Drill, type DrillKey } from '@/lib/uir-stats/view'
import { bucketLabel } from '@/lib/uir-stats/series'
import { DOW_LONG, hourWindow } from '@/lib/uir-stats/where-when'
import { fmtInt, fmtPct, STATUS_LABEL } from '@/lib/uir-stats/format'
import { UIR_STATUSES, type UirStatsResult, type RiskKey, type TurnaroundBucketKey } from '@/lib/uir-stats/types'
import type { UirStatsOptions } from '@/lib/uir-stats/options'
import type { UirStatsRow } from '@/lib/uir-stats/query'
import { getUirStatsAction, getUirStatsRowsAction } from '@/app/dashboard/reports/securityassistant/uir/stats/actions'
import { uirKeysForCard } from '@/lib/uir-stats/keys'
import { uirCardBasis, uirPageBasis } from '@/lib/uir-stats/basis'
import { declareDrillBasis } from '@/lib/stats/basis'
import { uirQueueLinks } from '@/lib/uir-stats/queue-link'
import { waterfallBarDrill, type WaterfallBarId } from '@/lib/uir-stats/waterfall-bars'
import { periodBarDrill, periodSeries, pinnedPeriodKey, DEFAULT_PERIOD_MODE, type PeriodMode } from '@/lib/uir-stats/period-bars'
import { rowActivation, ROW_ACTIVATION_CLASS } from '@/components/stats/row-activation'
import { withRowKeys } from '@/components/stats/list-row-key'
import { RiskSwatch } from './TypeMatrix'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

type Props = {
  view: View | null
  params: UirStatsParams
  /** How the period card above is split. The drawer's rows ARE its slices and the keys it
   *  fetches follow it, so it is part of this panel's load identity — see the effect. */
  periodMode: PeriodMode
  options: UirStatsOptions
  /** Kept for the callers' symmetry with the page's other panels; the panel is an
   *  internal surface, so guard codes render for SAs too (spec §8 bars names from
   *  the CLIENT PDF only). */
  isAdmin: boolean
  today: string
  onNavigate: (v: View) => void
  onClose: () => void
  /** Must apply the trail's filters AND clear `view` in ONE url write (spec §7:
   *  "applies the trail's filters to the whole page and closes the panel") —
   *  two writes in the same tick would clobber each other. */
  onFilterPage: (p: UirStatsParams) => void
}

/** The full list for a card at the current drill level. Rows are clickable when `drill` is set;
 *  the `repeat` card drills on TWO keys (`det` + `type`) at once. */
export type ListRow = { label: string; risk?: RiskKey; n: number; sub?: string; drill?: Drill | Drill[] }

/**
 * What a card's `n` column is a share OF. The panel used to divide every list by
 * `kpis.total`, which is only right when the rows partition the cohort's UIRs:
 *   · `waterfall` mixes a stock from BEFORE the period (the opening backlog) with
 *     flows inside it, so a quiet period with a big backlog printed 1,000 %;
 *   · `pending-over-time` rows are a LEVEL at end of day, not a count of anything —
 *     they do not add up to a population at all;
 *   · `dq` rows are not even the same unit (three of them count SITES, not UIRs).
 * `null` renders a dash, which is the same "not applicable" contract the zero
 * denominators got in #1118 — a share that cannot be computed is not 0 %.
 * The non-`total` denominators are the ones the RPC itself guarantees the rows sum
 * to (20260907210000: backlog_age ≡ status_split.pending, rejection_reasons ≡
 * kpis.rejected, and the turnaround buckets are every decided row of the cohort).
 */
export type ShareDenom = 'total' | 'pending' | 'decided' | 'rejected' | null
const DENOM_LABEL: Record<Exclude<ShareDenom, null>, string> = {
  total: 'Share', pending: 'Share of pending', decided: 'Share of decided', rejected: 'Share of rejected',
}

const has = (drill: Drill[], k: DrillKey) => drill.some((d) => d.key === k)
const asArr = (d: Drill | Drill[]) => (Array.isArray(d) ? d : [d])

/** What the period drawer's first column is called, per split. The chart's own toggle
 *  labels are "By outcome" / "By risk" / …; a column heading reads better without the
 *  preposition, so the two are written out rather than derived from each other. */
const PERIOD_COLUMN: Record<PeriodMode, string> = {
  status: 'Outcome', risk: 'Risk code', type: 'Incident type', area: 'Area', client: 'Client',
}

/** Anything not named here partitions the cohort's UIRs, so `kpis.total` is right. */
const SHARE_DENOM: Record<string, ShareDenom> = {
  waterfall: null,
  'pending-over-time': null,
  dq: null,
  'backlog-age': 'pending',
  turnaround: 'decided',
  rejections: 'rejected',
}
/**
 * The list a card shows AT ONE DRILL LEVEL. Exported for the key-contract test
 * (__tests__/DetailPanel.keys.test.tsx): which top-level result keys this reads depends
 * on the TRAIL as well as the card, and asking for the wrong set ships a .map() over
 * undefined — uir_stats omits an unasked key entirely rather than returning it null.
 * uirKeysForCard() in lib/uir-stats/keys.ts is the other half of that contract.
 */
export function cardList(
  card: string,
  r: UirStatsResult,
  by: UirStatsParams['by'],
  drill: Drill[],
  basis: UirStatsParams['basis'] = 'incident',
  mode: PeriodMode = DEFAULT_PERIOD_MODE,
): { columns: [string, string]; rows: ListRow[] } | null {
  if (card === 'types') return { columns: ['Incident type', 'UIRs'], rows: r.type_totals.map((t) => ({ label: t.type ?? 'No type', risk: t.risk, n: t.n, drill: t.type ? { key: 'type' as const, value: t.type } : undefined })) }
  // The period card lists the stack's SLICES, one row per slice and period, because that
  // is what its bars are. The split (outcome / risk / type / area / client) reaches the
  // drawer through the `split` URL param — while it was local state inside PeriodChart
  // this branch could only list bare periods, so every segment drilled one step deeper
  // than the row beside it. Both halves now read `periodSeries`, so the row's figure IS
  // the bar's figure and its trail IS the bar's trail.
  //
  // Shape follows the CI flow and CCTV cards: at level 0 a row is slice-and-period; once
  // a slice is pinned the list is already narrowed to it and goes back to bare periods,
  // which at that point are the DAYS inside the period clicked (#1125).
  if (card === 'period') {
    const stack = periodSeries(mode, r)
    const pinned = pinnedPeriodKey(stack, drill)
    const drillFor = (k: string, bucket: string) => periodBarDrill(stack, k, bucket, { basis, trail: drill }) ?? undefined
    if (pinned) {
      return { columns: ['Period', stack.label(pinned)], rows: stack.rows.map((x) => ({
        label: bucketLabel(x.bucket, by), n: x[pinned], drill: drillFor(pinned, x.bucket),
      })) }
    }
    return { columns: [`${PERIOD_COLUMN[mode]} and period`, 'UIRs'], rows: stack.keys.flatMap((k) => stack.rows.map((x) => ({
      label: `${stack.label(k)} · ${bucketLabel(x.bucket, by)}`, n: x[k], drill: drillFor(k, x.bucket),
    }))) }
  }
  if (card === 'risk') {
    const keys: RiskKey[] = ['blue', 'red', 'orange', 'green', 'none']
    const totals = new Map<RiskKey, number>(); r.series_risk.forEach((x) => totals.set(x.risk, (totals.get(x.risk) ?? 0) + x.n))
    return { columns: ['Risk code', 'UIRs'], rows: keys.map((k) => ({ label: k === 'none' ? 'No code' : `Code ${k}`, risk: k, n: totals.get(k) ?? 0, drill: { key: 'risk', value: k } })) }
  }
  if (card === 'status') return { columns: ['Status', 'UIRs'], rows: UIR_STATUSES.map((s) => ({ label: STATUS_LABEL[s], n: r.status_split[s], drill: { key: 'status', value: s } })) }

  const sitesList = (): { columns: [string, string]; rows: ListRow[] } => ({
    columns: ['Site', 'UIRs'],
    rows: r.sites.map((s) => ({ label: s.site, n: s.n, sub: s.client ?? undefined, drill: s.detachment_id && !has(drill, 'det') ? { key: 'det', value: s.detachment_id } : undefined })),
  })
  const typesList = () => ({ columns: ['Incident type', 'UIRs'] as [string, string], rows: r.type_totals.map((t) => ({ label: t.type ?? 'No type', risk: t.risk, n: t.n, drill: t.type && !has(drill, 'type') ? { key: 'type' as const, value: t.type } : undefined })) })
  const dowList = () => ({ columns: ['Weekday', 'UIRs'] as [string, string], rows: r.dow.map((d) => ({ label: DOW_LONG[d.dow - 1], n: d.n, sub: d.guard_days ? `${(d.n / d.guard_days).toFixed(2)}/gd` : undefined, drill: !has(drill, 'dow') ? { key: 'dow' as const, value: String(d.dow) } : undefined })) })
  const dayList = (): { columns: [string, string]; rows: ListRow[] } => ({
    columns: ['Day', 'UIRs'],
    rows: r.daily.filter((d) => d.n > 0).map((d) => ({ label: bucketLabel(d.day, 'day'), n: d.n, sub: d.gd ? `${(d.n / d.gd).toFixed(2)}/gd` : undefined, drill: !has(drill, 'day') ? { key: 'day', value: d.day } : undefined })),
  })

  if (card === 'daily' || card === 'calendar') return dayList()
  if (card === 'pareto' || card === 'controllable') return typesList()
  if (card === 'riskmix') {
    const keys: RiskKey[] = ['blue', 'red', 'orange', 'green', 'none']
    const totals = new Map<RiskKey, number>(); r.series_risk.forEach((x) => totals.set(x.risk, (totals.get(x.risk) ?? 0) + x.n))
    return { columns: ['Risk code', 'UIRs'], rows: keys.map((k) => ({ label: k === 'none' ? 'No code' : `Code ${k}`, risk: k, n: totals.get(k) ?? 0, drill: !has(drill, 'risk') ? { key: 'risk', value: k } : undefined })) }
  }
  if (card === 'where-area') {
    if (!has(drill, 'area')) {
      const m = new Map<string, number>(); r.by_area_city.forEach((x) => m.set(x.area, (m.get(x.area) ?? 0) + x.n))
      return { columns: ['Area', 'UIRs'], rows: Array.from(m, ([area, n]) => ({ label: area, n, drill: { key: 'area', value: area } })) }
    }
    if (!has(drill, 'city')) {
      const m = new Map<string, number>(); r.by_area_city.forEach((x) => m.set(x.city, (m.get(x.city) ?? 0) + x.n))
      return { columns: ['City', 'UIRs'], rows: Array.from(m, ([city, n]) => ({ label: city, n, drill: { key: 'city', value: city } })) }
    }
    return sitesList()
  }
  if (card === 'where-region') {
    // The unlinked bucket (region/pc null) cannot be a filter — the engine has no "is null" arm — so it lists without a drill.
    if (!has(drill, 'region')) {
      const m = new Map<string | null, number>(); r.by_region_pc.forEach((x) => m.set(x.region, (m.get(x.region) ?? 0) + x.n))
      return { columns: ['Region', 'UIRs'], rows: Array.from(m, ([region, n]) => ({ label: region ?? 'No store record linked', n, drill: region ? { key: 'region', value: region } : undefined })) }
    }
    if (!has(drill, 'pc')) {
      const m = new Map<string | null, number>(); r.by_region_pc.forEach((x) => m.set(x.pc, (m.get(x.pc) ?? 0) + x.n))
      return { columns: ['PC', 'UIRs'], rows: Array.from(m, ([pc, n]) => ({ label: pc ?? 'No store record linked', n, drill: pc ? { key: 'pc', value: pc } : undefined })) }
    }
    return sitesList()
  }
  if (card === 'sites' || card === 'quadrants' || card === 'compare') return sitesList()
  if (card === 'evidence') {
    return { columns: ['Site', 'UIRs'], rows: [...r.sites].sort((a, b) => (a.n ? a.with_photo / a.n : 0) - (b.n ? b.with_photo / b.n : 0)).map((s) => ({ label: s.site, n: s.n, sub: `${s.n ? Math.round((s.with_photo / s.n) * 100) : 0} % with photos`, drill: s.detachment_id && !has(drill, 'det') ? { key: 'det', value: s.detachment_id } : undefined })) }
  }
  if (card === 'repeat') {
    // Once a site AND a type are picked, the list becomes the DAYS it happened on —
    // matching the ladder in lib/uir-stats/keys.ts. Re-listing `repeat_issues` under the
    // same two filters gave one non-drillable row repeating the row just clicked, and
    // under a narrowed window (the streak insight's last three periods) it could
    // legitimately be EMPTY, because the repeat rule needs >= 3 UIRs at least 14 days
    // apart and three days cannot hold one.
    if (has(drill, 'det') && has(drill, 'type')) return dayList()
    return { columns: ['Site · type', 'Times'], rows: r.repeat_issues.map((x) => ({ label: `${x.site} · ${x.type}`, risk: x.risk, n: x.n, sub: `${x.span_days} days`, drill: has(drill, 'det') ? undefined : [{ key: 'det', value: x.detachment_id }, { key: 'type', value: x.type }] })) }
  }
  if (card === 'hour-dow') {
    if (!has(drill, 'hour')) {
      const totals = Array<number>(24).fill(0); r.hour_dow.forEach((c) => { totals[c.hour] += c.n })
      return { columns: ['Hour', 'UIRs'], rows: totals.map((n, h) => ({ label: hourWindow(h, h + 1), n, drill: { key: 'hour', value: String(h) } })) }
    }
    return dowList()
  }
  if (card === 'dow') return dowList()
  if (card === 'quality') {
    const q = r.quality
    return { columns: ['Flag', 'UIRs'], rows: [
      { label: 'Agency notified', n: q.agency_notified, drill: !has(drill, 'agency') ? { key: 'agency', value: '1' } : undefined },
      { label: 'With photos', n: q.with_photo, drill: !has(drill, 'photos') ? { key: 'photos', value: '1' } : undefined },
      { label: 'GPS captured', n: q.with_gps, drill: !has(drill, 'gps') ? { key: 'gps', value: '1' } : undefined },
      { label: 'Filed within 2 h', n: q.filed_within_2h, sub: 'not a filter' },
    ] }
  }
  // ------------------------------- PR3 cards -------------------------------
  // Most of these rows carry NO drill, on purpose. The numbers engine has no
  // filter for an age bucket, a turnaround bucket, a rejection keyword group or
  // a pending-at-end-of-day figure, and a row that looks clickable and silently
  // does nothing is worse than a row that is plainly static.
  if (card === 'waterfall') {
    const w = r.backlog.waterfall
    // waterfallBarDrill owns which bars are controls and when they withdraw — the chart
    // bars read the SAME helper, so the drawer and the chart cannot drift apart. Its
    // rule: the three movement bars are mutually exclusive claims about one card, and
    // seriesDrillHit resolves the FIRST match in TRAIL order, so a trail of
    // [bar=filed, status=approved] would answer 'submitted' and bring back the wrong rows.
    const bar = (id: WaterfallBarId) => { const d = waterfallBarDrill(id, drill); return d ? [...d] : undefined }
    return { columns: ['Movement', 'UIRs'], rows: [
      { label: 'Opening backlog', n: w.opening, sub: 'before the period' },
      { label: 'Filed in period', n: w.new, drill: bar('filed') },
      { label: 'Approved', n: w.approved, drill: bar('approved') },
      { label: 'Rejected', n: w.rejected, drill: bar('rejected') },
      ...(w.other !== 0 ? [{ label: 'Left pending without a decision', n: w.other }] : []),
      { label: 'Closing backlog', n: w.closing },
    ] }
  }
  if (card === 'pending-over-time') {
    // Pending at END OF DAY, so a day's figure is a level, not a count of that
    // day's filings — drilling on `day` would filter to UIRs FILED that day and
    // give a different number from the one clicked. No drill.
    return { columns: ['Day', 'Pending at end of day'], rows: r.backlog.per_day.map((d) => ({ label: bucketLabel(d.day, 'day'), n: d.pending })) }
  }
  if (card === 'backlog-age') {
    const a = r.backlog_age
    return { columns: ['Waiting', 'Pending'], rows: [
      { label: 'Under a day', n: a.lt1d }, { label: '1–3 days', n: a.d1_3 },
      { label: '3–7 days', n: a.d3_7 }, { label: 'Over a week', n: a.gt7 },
    ] }
  }
  if (card === 'turnaround') {
    const TA: Record<TurnaroundBucketKey, string> = { lt4h: 'Under 4 h', h4_24: '4–24 h', d1_3: '1–3 days', d3_7: '3–7 days', gt7d: 'Over a week' }
    return { columns: ['Time to a decision', 'Decisions'], rows: r.turnaround.buckets.map((b) => ({ label: TA[b.k], n: b.approved + b.rejected, sub: b.rejected ? `${fmtInt(b.rejected)} rejected` : undefined })) }
  }
  if (card === 'rejections') {
    return { columns: ['Reason', 'UIRs'], rows: r.rejection_reasons.map((g) => ({ label: g.group, n: g.n })) }
  }
  if (card === 'by-sa') {
    return { columns: ['Security Assistant', 'UIRs'], rows: r.by_sa.map((s) => ({
      label: s.sa, n: s.n, sub: `${fmtInt(s.pending)} pending`,
      drill: s.sa_id && !has(drill, 'sa') ? { key: 'sa', value: s.sa_id } : undefined,
    })) }
  }
  if (card === 'guards') {
    // The RPC caps each leaderboard at ten, so this is the UNION of the three,
    // deduped — at most thirty guards, not "all". The rows table underneath is
    // the complete set behind the view, which is what "all" actually means here.
    const seen = new Map<string, ListRow>()
    for (const g of [...r.guards.most_filed, ...r.guards.most_rejected, ...r.guards.below_2]) {
      if (seen.has(g.guard_id)) continue
      seen.set(g.guard_id, {
        label: g.guard ?? g.guard_code ?? 'Guard', n: g.n,
        sub: g.per_duty_day === null ? (g.site ?? undefined) : `${g.per_duty_day.toFixed(2)}/duty day`,
        drill: !has(drill, 'guard') ? { key: 'guard', value: g.guard_id } : undefined,
      })
    }
    return { columns: ['Guard', 'UIRs'], rows: Array.from(seen.values()) }
  }
  if (card === 'dq') {
    const q = r.data_quality
    return { columns: ['Gap', 'Rows'], rows: [
      { label: 'No risk code', n: q.no_risk, drill: !has(drill, 'risk') ? { key: 'risk', value: 'none' } : undefined },
      { label: 'No GPS', n: q.no_gps, drill: !has(drill, 'gps') ? { key: 'gps', value: '0' } : undefined },
      { label: 'GPS far from the site', n: q.gps_far, sub: `of ${fmtInt(q.gps_measured)} measurable` },
      { label: 'Filed more than 24 h late', n: q.late_gt24h },
      { label: 'Incident time after the filing time', n: q.future_incident },
      { label: "McDonald's sites with no store record", n: q.unlinked_mcdo_sites, sub: `${fmtInt(q.unlinked_mcdo_uirs)} reports` },
      // Drillable since 20260914120000 gave uir_stats_base a `nosa` filter. The ROW counts
      // sites and the drill opens the pending REPORTS at them — which is what the Notable
      // Changes line beside it promises, and what it could not deliver before.
      { label: 'Sites with no Security Assistant', n: q.sites_without_sa, sub: `${fmtInt(q.pending_without_sa)} pending`, drill: !has(drill, 'nosa') ? [{ key: 'nosa', value: '1' }, { key: 'status', value: 'pending' }] : undefined },
    ] }
  }
  return null
}

function pht(v: unknown): string {
  if (typeof v !== 'string') return ''
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '' : formatPhtDateTime(d, 'medium')
}

type SortKey = 'label' | 'n'

export function DetailPanel({ view, params, periodMode, options, today, onNavigate, onClose, onFilterPage }: Props) {
  /**
   * The loaded result is kept WITH the load key it was fetched for, and read back
   * only while that key still matches the panel's current view.
   *
   * A bare `result` was a live crash. It is cleared inside the load effect, which
   * early-returns while the panel is closed — so closing a panel LEFT the last
   * card's result in state, and the next panel's very first render (before its own
   * effect runs) called `cardList(newCard, previousCardsResult)`. The panel asks
   * only for the keys its card reads and uir_stats omits an unasked key entirely
   * rather than returning it null, so that render `.map()`s over undefined.
   *
   * Reproduced deterministically in a browser: open "Sites" (asks for `sites`),
   * close it, open "UIRs per period" (reads `series_status`) → TypeError. Worse,
   * the section boundary that catches it only resets via its Retry button, so
   * EVERY later panel stayed dead until the page was reloaded.
   *
   * Deriving `result` from the key rather than clearing it in an effect closes the
   * whole class: a response for a view the user has already left cannot render
   * either, without relying on effect ordering to hide it.
   */
  const [loaded, setLoaded] = useState<{ key: string; data: UirStatsResult } | null>(null)
  const [rows, setRows] = useState<UirStatsRow[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'n', dir: 'desc' })
  const [isPending, startTransition] = useTransition()
  const opener = useRef<HTMLElement | null>(null)
  const loadKey = useRef<string | null>(null)

  const narrowed = useMemo(() => (view ? viewParams(params, view) : params), [params, view])
  const search = useMemo(() => serializeUirStatsParams(narrowed, today).toString(), [narrowed, today])
  // `view` is an object rebuilt on every parent render; the trail string is the
  // stable identity, so the load effect keys on it and never re-fires in a loop.
  const viewKey = useMemo(() => serializeView(view), [view])

  // Remember what was focused BEFORE the sheet opened. Capturing inside the load
  // effect would be too late: Radix's focus trap is a child effect and has already
  // moved focus into the panel by then.
  useEffect(() => {
    if (viewKey) return
    const onFocusIn = (e: FocusEvent) => { opener.current = e.target as HTMLElement | null }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [viewKey])

  useEffect(() => {
    // Both guards: viewKey is the stable identity the effect is keyed on, and `view`
    // itself is what the card's key list is read from.
    if (!viewKey || !view) return
    // The split is part of the identity of a period-card load: it changes WHICH keys this
    // call asks for, so a result fetched under another split is not merely stale — it is
    // missing the block `cardList` is about to read. Folding it into the key is what makes
    // the `result` read below refuse such a payload instead of `.map`ping over undefined.
    const key = `${viewKey}::${search}::${periodMode}`
    loadKey.current = key
    setRows([]); setHasMore(false); setError(null); setQ('')
    // A drilled URL opens this panel on page load: not before the page has
    // finished streaming in (lib/ui/stream-settled.ts). The wait is OUTSIDE the
    // transition: an async transition held open keeps every other router update
    // on the page entangled behind it.
    void whenStreamSettled().then(() => {
      if (loadKey.current !== key) return
      startTransition(async () => {
        // The panel is a fresh call under the drilled filter, so it cannot slice the page's
        // result -- but it only needs the keys THIS card reads, not all 33.
        const [a, b] = await Promise.all([
          getUirStatsAction(search, uirKeysForCard(view.card, view.drill, periodMode)),
          getUirStatsRowsAction(search, null),
        ])
        if (loadKey.current !== key) return   // a faster drill already superseded this one
        if ('error' in a) return setError(a.error)
        if ('error' in b) return setError(b.error)
        setLoaded({ key, data: a.data.current as UirStatsResult }); setRows(b.rows); setHasMore(b.hasMore)
      })
    })
    // `periodMode` is in the deps because it changes which keys this call asks for: the
    // period drawer lists the stack's slices, so a split changed while it is open needs a
    // refetch, not just a re-render.
  }, [viewKey, search, periodMode])

  const loadMore = () => startTransition(async () => {
    const key = loadKey.current
    const last = rows[rows.length - 1]?.id ?? null
    const b = await getUirStatsRowsAction(search, last)
    if (loadKey.current !== key) return
    if ('error' in b) return setError(b.error)
    setRows((r) => [...r, ...b.rows]); setHasMore(b.hasMore)
  })

  // Both close paths — Escape / overlay / the X (Radix's onOpenChange) and the
  // "All UIRs" crumb — go through here, so focus always returns to the opener.
  // Deferred a tick so it lands after Radix's own unmount focus restore.
  const close = () => {
    const el = opener.current
    onClose()
    if (el) setTimeout(() => el.focus(), 0)
  }

  if (!view) return null
  // The ONLY read of the loaded result: null unless it was fetched for exactly this
  // view and these filters. A stale one (a closed-and-reopened panel, or a response
  // for a drill already navigated past) reads as "still loading", so the panel shows
  // its skeleton instead of feeding one card's data to another card's list.
  const result = loaded && loaded.key === `${viewKey}::${search}::${periodMode}` ? loaded.data : null
  const names: Partial<Record<DrillKey, Record<string, string>>> = {
    client: Object.fromEntries(options.clients.map((c) => [c.id, c.name])),
    sa: Object.fromEntries(options.sas.map((s) => [s.id, s.name])),
    det: { ...Object.fromEntries((result?.sites ?? []).filter((s) => s.detachment_id).map((s) => [s.detachment_id as string, s.site])), ...Object.fromEntries(rows.filter((r) => r.site).map((r) => [String(r.detachment_id ?? ''), String(r.site)])) },
  }
  const crumbs = breadcrumbs(view, { by: params.by, names })
  // The drill's half of "no card may pick a basis silently". Same derivation as the card
  // face, asked with the TRAIL — so the Approved bar's drill says "the basis of the
  // Approved bar you drilled" while a whole-card drill off the same card says submitted.
  const drillBasisLine = declareDrillBasis(uirCardBasis(view.card), view.drill, uirPageBasis(params.basis))
  const list = result ? cardList(view.card, result, narrowed.by, view.drill, narrowed.basis, periodMode) : null
  // Keys assigned in SOURCE order, before the filter and the sort, so a row keeps its
  // key as the user types or flips the sort — see components/stats/list-row-key.ts.
  const filtered = list
    ? withRowKeys(list.rows)
      .filter((r) => r.label.toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => (sort.dir === 'asc' ? 1 : -1) * (sort.key === 'n' ? a.n - b.n : a.label.localeCompare(b.label)))
    : []
  const k = result?.kpis
  // `??` would be wrong here — `null` IS a listed value, meaning "no share".
  const denom: ShareDenom = view.card in SHARE_DENOM ? SHARE_DENOM[view.card] : 'total'
  const denomValue = denom && k ? k[denom] : null
  const exportHref = `/api/export/uir-stats?${search}&format=csv`
  // The queue is per client (`/uir` IS the McDonald's one — lib/uir/sections.ts), and
  // it reads store/sa/guard as well as the dates. Sending every drill to McDonald's
  // with the dates alone opened the wrong client's queue, unfiltered.
  const queueLinks = uirQueueLinks(narrowed, options)
  const sortBy = (key: SortKey) => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }))
  const ariaSort = (key: SortKey) => (sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none')

  return (
    <Sheet open onOpenChange={(o) => { if (!o) close() }}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-[960px]">
        <SheetHeader>
          <nav aria-label="Breadcrumb"><ol className="flex flex-wrap items-center gap-1 text-sm">
            {crumbs.map((c, i) => (
              <li key={i} className="flex items-center gap-1">
                {i > 0 && <span aria-hidden="true" className="text-gray-400">›</span>}
                {i === crumbs.length - 1
                  ? <span aria-current="page" className="font-semibold">{c.label}</span>
                  : <button type="button" onClick={() => (c.view ? onNavigate(c.view) : close())} className={cn(TAP_MD, 'rounded px-1 text-blue-700 hover:underline')}>{c.label}</button>}
              </li>
            ))}
          </ol></nav>
          <SheetTitle className="sr-only">{crumbs.map((c) => c.label).join(' › ')}</SheetTitle>
          <p className="pt-0.5 text-xs text-gray-500">{drillBasisLine}</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button type="button" onClick={() => onFilterPage(narrowed)} className={cn(TAP_MD, 'rounded-md border px-3 text-sm font-medium')}>Filter page to this</button>
            {queueLinks.length > 1 && <span className="inline-flex items-center text-sm text-gray-500">Open in queue:</span>}
            {queueLinks.map((l) => (
              <a key={l.key} href={l.href} className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')}>{l.label} →</a>
            ))}
            <a href={exportHref} className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 text-sm font-medium')}>Export these rows</a>
          </div>
        </SheetHeader>

        {error && <p role="alert" className="mt-3 rounded-md bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
        {!result && !error && <div className="mt-4 grid gap-3"><Skeleton className="h-16" /><Skeleton className="h-40" /></div>}

        {result && k && (
          <div className="mt-4 grid grid-cols-1 gap-4">
            <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">UIRs</div><div className="text-lg font-semibold tabular-nums">{fmtInt(k.total)}</div></div>
              <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">Pending</div><div className="text-lg font-semibold tabular-nums">{fmtInt(k.pending)}</div></div>
              <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">Approved</div><div className="text-lg font-semibold tabular-nums">{fmtPct(k.approved, k.decided)}</div></div>
              <div className="rounded-md border p-2"><div className="text-[11px] uppercase text-gray-500">Red + Blue</div><div className="text-lg font-semibold tabular-nums">{fmtPct(k.red_blue, k.total)}</div></div>
            </div>
            {result.top_sites.length > 0 && (
              <p className="text-xs text-gray-600">Top sites: {result.top_sites.slice(0, 5).map((s) => `${s.site ?? 'Unknown'} (${fmtInt(s.n)})`).join(' · ')}</p>
            )}

            {list && (
              <div className="grid grid-cols-1 gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">{list.columns[0]} · all {fmtInt(list.rows.length)}</h3>
                  <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" aria-label="Search this list" className={cn(TAP_MD, 'max-w-[220px]')} />
                </div>
                <Table>
                  <TableHeader><TableRow>
                    <TableHead aria-sort={ariaSort('label')}><button type="button" onClick={() => sortBy('label')} className={cn(TAP_MD, 'inline-flex items-center font-medium hover:underline')}>{list.columns[0]}</button></TableHead>
                    <TableHead aria-sort={ariaSort('n')} className="text-right"><button type="button" onClick={() => sortBy('n')} className={cn(TAP_MD, 'inline-flex items-center font-medium hover:underline')}>{list.columns[1]}</button></TableHead>
                    <TableHead className="text-right">{denom ? DENOM_LABEL[denom] : 'Share'}</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>
                    {filtered.map((r) => (
                      <TableRow key={r.rowKey} className={r.drill ? cn(TAP_ROW_MD, ROW_ACTIVATION_CLASS) : ''}
                        {...rowActivation(r.drill ? () => onNavigate({ card: view.card, drill: [...view.drill, ...asArr(r.drill!)] }) : undefined)}>
                        <TableCell>{r.risk && <RiskSwatch risk={r.risk} />} <span className={r.drill ? 'ml-1 text-blue-700' : 'ml-1'}>{r.label}</span>{r.sub && <span className="ml-2 text-xs text-gray-500">{r.sub}</span>}</TableCell>
                        <TableCell className="text-right tabular-nums">{fmtInt(r.n)}</TableCell>
                        <TableCell className="text-right tabular-nums text-gray-500">{denomValue === null ? '—' : fmtPct(r.n, denomValue)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

            <div className="grid grid-cols-1 gap-2">
              <h3 className="text-sm font-semibold">UIRs behind this view · {fmtInt(k.total)}{rows.length < k.total ? ` (showing ${fmtInt(rows.length)})` : ''}</h3>
              <div className="-mx-1 overflow-x-auto">
                <Table>
                  <TableHeader><TableRow><TableHead>Ref</TableHead><TableHead>Incident</TableHead><TableHead>Site</TableHead><TableHead>Guard</TableHead><TableHead>Risk</TableHead><TableHead>Status</TableHead><TableHead>Type</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {rows.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell><a className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')} href={`/dashboard/reports/securityassistant/uir/${r.id}`}>{String(r.uir_ref ?? '')}</a></TableCell>
                        <TableCell className="whitespace-nowrap">{pht(r.incident_at)}</TableCell>
                        <TableCell>{String(r.site ?? '')}</TableCell>
                        <TableCell>{String(r.guard_code ?? '')}</TableCell>
                        <TableCell><RiskSwatch risk={String(r.risk) as RiskKey} /></TableCell>
                        <TableCell>{STATUS_LABEL[String(r.status) as keyof typeof STATUS_LABEL] ?? String(r.status)}</TableCell>
                        <TableCell>{String(r.type ?? '')}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {hasMore && <button type="button" onClick={loadMore} disabled={isPending} className={cn(TAP_MD, 'justify-self-start rounded-md border px-3 text-sm')}>{isPending ? 'Loading…' : 'Load more'}</button>}
            </div>
          </div>
        )}
        {/* The drawer's own state key — `types|type=Theft|risk=red`. It is here for
            the e2e suite, not for a person: read aloud it is noise at the end of every
            drill. A data- attribute keeps the selector and leaves the accessibility
            tree. Same fix as the CI drawer; this copy was found by the presentation
            guard, not by either reviewer. */}
        <div hidden data-uir-view={serializeView(view) ?? undefined} />
      </SheetContent>
    </Sheet>
  )
}
