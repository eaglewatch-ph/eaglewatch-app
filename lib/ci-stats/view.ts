// The "View all" trail for CI cards. Re-uses the generic parse/serialize/bucketRange
// from lib/uir-stats/view (widened in Task 1); the keys, narrowing and labels are CI's.
import { parseView, serializeView, bucketRange, type View, type Drill } from '@/lib/uir-stats/view'
import { bucketLabel } from '@/lib/uir-stats/series'
import { addDaysPHT, formatDatePHT } from '@/lib/datetime/pht'
import { drillBasis, isStockSpec, seriesDrillBasis, seriesDrillHit } from '@/lib/stats/basis'
import type { CiStatsParams } from './params'
import { allowedStages } from './params'
import { ciCardBasis } from './basis'
import { FLOW_SERIES_LABEL } from './flow-bars'
import { BAND_LABEL, BAND_RANGE, CCTV_LABEL, STAGE_LABEL } from './format'
import type { Stage, RiskKey, CctvFilter, CritBand, GroupBy, Basis } from './types'

/**
 * `day` is its own key, NOT a `bucket` with `by` changed. A calendar cell is one calendar
 * day whatever the page is grouped by; interpreting it with `base.by` made one click on a
 * day select the whole week or month it fell in (reviewer: not defensible). Keeping it
 * distinct also keeps it legible in the breadcrumb trail.
 */
// 'bar' is a MARKER, not a filter: it names WHICH series of a flow card was clicked so
// seriesDrillBasis can re-query on that series' own date. It must be listed here or
// parseView drops it on the way back in from the URL, and the drill silently degrades to
// the card's default basis while the breadcrumb still claims the bar.
// 'hour' and 'dow' narrow to a cell of the When section; 'gps', 'filed24' and
// 'time_spent' to one report-quality gap. All five need an explicit arm in viewParams
// below, because the `default` there writes the drill's STRING value straight onto the
// param and these five are numbers and booleans.
export const CI_DRILL_KEYS = ['type', 'det', 'bucket', 'day', 'bar', 'stage', 'risk', 'band', 'area', 'city', 'client', 'region', 'pc', 'sa', 'owner', 'resolver', 'cctv', 'hour', 'dow', 'gps', 'filed24', 'time_spent', 'photos', 'video'] as const
export type CiDrillKey = (typeof CI_DRILL_KEYS)[number]
export type CiView = View<CiDrillKey>
export type CiDrill = Drill<CiDrillKey>

export const CARD_LABEL: Record<string, string> = {
  board: 'Open cases', owners: 'Workload by owner', ages: 'Open cases by age', period: 'CIs per period', types: 'Incident types', crit: 'Criticality', risk: 'Risk code by period',
  agency: 'Agency response', guard: 'Guard controllability', quadrant: 'Serious without response', ctrl_type: 'Guard-controllable by type',
  cctv: 'Police CCTV', cctv_out: 'Outstanding hand-overs', cctv_type: 'CCTV requests by type', cctv_period: 'Requested vs given',
  ttr: 'Time to resolve', flow: 'New vs resolved', bands: 'Resolution by criticality', delivery: 'Report delivery', lag: 'Resolved → emailed', targets: 'Against targets',
  area: 'Area and city', region: 'Region and PC', sites: 'Sites', repeat: 'Repeat sites', calendar: 'Calendar', hours: 'Hour bands', dow: 'Day of week',
  gauges: 'Report quality', filing: 'Filing lag', evidence: 'Evidence by site', by_sa: 'By Security Assistant', calibration: 'Rating calibration', by_resolver: 'By resolver', effort: 'Effort', dq: 'Data quality',
}
export const parseCiView = (raw: string | null): CiView | null => parseView<CiDrillKey>(raw, CI_DRILL_KEYS)
export const serializeCiView = (v: CiView | null): string | null => serializeView<CiDrillKey>(v)

/**
 * The window a drill off `card` starts from, BEFORE any drill step narrows it.
 *
 * This is the class-B fix, and it is one rule rather than three special cases: a drill
 * inherits the cohort of the card that was clicked, so it has to start from that card's
 * declared basis and not the page's. Without it the panel and its CSV answered a
 * different question from the card above them —
 *   * a work card ("time to resolve") re-queried on the incident basis, so the rows
 *     behind "27 resolved within target" were the incidents that HAPPENED in the window;
 *   * a stock card (the live board, open-by-age, workload by owner) re-queried WITH the
 *     period, so an open case older than the window disappeared and resolved/emailed
 *     cases appeared — the reviewer's "not defensible";
 *   * a When card on a non-incident page basis lost the incident-day cohort entirely.
 *
 * A `flow` card names its drill basis explicitly in the registry, because "which of my
 * series does a drill off the whole card belong to" is a judgement the series list cannot
 * answer — the flow card drills to its INFLOW, the lag card to its emailed median.
 */
/** The widest window `ci_stats` will accept — it raises above this (migration 20260911170000 l.114). */
const CI_MAX_RANGE_DAYS = 3660

/**
 * A card whose own figures are computed over a NARROWER set than "every incident in the
 * window", expressed as the page filter that narrows it.
 *
 * `cctv_out` is the reported instance and the only entry today: the card counts CCTV
 * requests still outstanding, its breakdown list was fixed to the outstanding rows' own
 * sites — and the cohort underneath both was still the whole window, so the drawer's
 * "Incidents behind this view" table and the CSV export off it listed every incident in
 * the period. One outstanding hand-over, nine unrelated incidents, ten rows exported.
 *
 * Seeded BEFORE the trail is applied, so a drill step can still narrow further (or, on a
 * card that offered it, replace it) — this is the card's starting cohort, not a lock.
 */
const CARD_COHORT_PREDICATE: Record<string, Partial<CiStatsParams>> = {
  cctv_out: { cctv: 'outstanding' },
}

/**
 * The stage set a LIVE stock series narrows to, keyed by its `bar` marker. The stages
 * are CI vocabulary, which is why this sits here rather than in the shared registry.
 * `resolved` is literally "resolved, awaiting email" on this dashboard (STAGE_LABEL), so
 * the lag card's awaiting bar and this one line are the same claim.
 */
const LIVE_STOCK_STAGE: Record<string, Stage[]> = {
  awaiting: ['resolved'],
}

export function cardCohort(baseIn: CiStatsParams, card: string, today: string, trail: readonly CiDrill[] = []): CiStatsParams {
  const spec = ciCardBasis(card)
  const base: CiStatsParams = CARD_COHORT_PREDICATE[card] ? { ...baseIn, ...CARD_COHORT_PREDICATE[card] } : baseIn
  // A drill onto ONE series of a flow card is a narrower claim than the card, so it is
  // asked before `drill` below — the flow card's Resolved bar is resolved-basis even
  // though a bare drill off the card as a whole is its filed-basis inflow. Same order
  // lib/uir-stats/view.ts resolves in, and the same order declareDrillBasis narrates.
  const hit = seriesDrillHit(spec, trail)
  const series = hit?.basis ?? null
  // A LIVE stock series (the lag card's "Awaiting email") is the pile as it stands NOW,
  // so it takes the same unbounded, today-anchored window the three Right-now cards use
  // — not the past-boundary treatment the flow card's "Open at end" needs. Its own stage
  // set is what makes it a different pile from the open board.
  if (series === 'stock' && hit?.asOfNow) {
    return {
      ...base,
      from: addDaysPHT(today, -(CI_MAX_RANGE_DAYS - 10)),
      to: today,
      by: 'month',
      basis: 'filed',
      stage: LIVE_STOCK_STAGE[hit.value] ?? [...allowedStages('filed')],
    }
  }
  if (series && series !== 'stock') {
    const keep = allowedStages(series as Basis)
    const stage = base.stage.filter((s) => keep.includes(s))
    return { ...base, basis: series as Basis, stage: stage.length ? stage : keep }
  }
  // A STOCK SERIES is not the live board. "Open at end of a period" is a level at a past
  // boundary, so unlike the three Right-now cards it must NOT narrow to currently-open —
  // a case open at the end of August and resolved since is one the bar counted. The
  // window is what ci_stats' own `stock` CTE uses (unbounded up to the page's `to`,
  // filed basis, every stage); `open_as_of` is what makes it a level, and viewParams
  // sets it from the bucket step. See migration 20260914153000.
  if (series === 'stock') {
    return {
      ...base,
      from: addDaysPHT(base.to, -(CI_MAX_RANGE_DAYS - 10)),
      // The COARSEST grouping, not 'day' like the live-board branch below. Nothing
      // renders this cohort's period series — cardList returns null for an as-of drill —
      // but ci_stats still BUILDS resolution.flow, and at 'day' over a ten-year window
      // that is 3,651 buckets each with three lateral counts, for a list no one sees.
      by: 'month',
      basis: 'filed',
      stage: [...allowedStages('filed')],
    }
  }
  if (isStockSpec(spec)) {
    // The window ci_stats_now forces (20260905131000): no dates and basis `filed`, so the
    // drill returns currently-open cases matching the board's NON-PERIOD filters —
    // "regardless of dashboard dates/basis/stage", which is the reviewer's wording.
    // `stage: ['open']` rather than ci_stats_now's open+resolved because all three stock
    // cards on this page ARE the open pile; the board's resolved figure lives in its own
    // `awaiting` tile, which is not drillable.
    //
    // 🚨 The window is the WIDEST ci_stats ACCEPTS, not a literal 2000..2100. The panel
    // asks three RPCs with this same search: ci_stats_now (which strips the dates again
    // server-side) for the list, ci_stats_rows for the rows, and ci_stats for the header
    // KPI strip. Only the last one guards its range, and `2000-01-01..2100-12-31` is
    // 36,889 days — it raised `date range too wide`, the panel took the error branch
    // before setting any state, and EVERY stock drill on this page (Open cases, Workload
    // by owner, Open cases by age) died on the first click. Anchoring on `today` keeps it
    // unbounded in practice (the data does not reach back ten years) and keeps the
    // json/md export of the same URL working, which skipping the call here would not.
    return {
      ...base,
      from: addDaysPHT(today, -(CI_MAX_RANGE_DAYS - 10)),
      to: today,
      by: 'day',
      basis: 'filed',
      stage: ['open'],
    }
  }
  const b = drillBasis(spec)
  if (!b) return base
  // Narrowing the basis narrows which stages are selectable with it (resolved -> resolved
  // + emailed, emailed -> emailed only), so re-intersect rather than carrying a stage set
  // the new basis cannot express.
  const allowed = allowedStages(b as Basis)
  const stage = base.stage.filter((s) => allowed.includes(s))
  return { ...base, basis: b as Basis, stage: stage.length ? stage : allowed }
}

export function viewParams(base: CiStatsParams, v: CiView, today: string): CiStatsParams {
  let p: CiStatsParams = { ...cardCohort(base, v.card, today, v.drill), tbl: [] }
  // Whether the trail lands on a STOCK series, which changes what its bucket step MEANS.
  const asOf = seriesDrillBasis(ciCardBasis(v.card), v.drill) === 'stock'
  for (const d of v.drill) {
    switch (d.key) {
      case 'type': p = { ...p, type: [d.value] }; break
      case 'stage': p = { ...p, stage: allowedStages(p.basis).filter((s) => s === (d.value as Stage)) }; break
      case 'risk': p = { ...p, risk: [d.value as RiskKey] }; break
      case 'band': p = { ...p, crit: BAND_RANGE[d.value as CritBand] ?? [1, 10] }; break
      case 'cctv': p = { ...p, cctv: d.value as CctvFilter }; break
      // Numbers, not strings. `Number('')` is 0 and 0 is a real hour, so an empty value
      // would silently select midnight rather than nothing; both arms reject anything
      // outside their range instead, leaving the cohort unnarrowed.
      case 'hour': { const n = Number(d.value); p = { ...p, hour: d.value !== '' && Number.isInteger(n) && n >= 0 && n <= 23 ? n : null }; break }
      case 'dow': { const n = Number(d.value); p = { ...p, dow: d.value !== '' && Number.isInteger(n) && n >= 1 && n <= 7 ? n : null }; break }
      // The quality gaps. '0' is the gap (missing), '1' its complement, matching the
      // tri-state the URL already uses for photos and video.
      case 'gps': p = { ...p, gps: d.value === '1' }; break
      case 'filed24': p = { ...p, filed24: d.value === '1' }; break
      case 'time_spent': p = { ...p, timeSpent: d.value === '1' }; break
      case 'photos': p = { ...p, photos: d.value === '1' }; break
      case 'video': p = { ...p, video: d.value === '1' }; break
      // Clamp to the window the user actually chose. A week or month bucket at either
      // end of the range is PARTIAL: selecting 3-11 Sep by week puts the first bar in
      // the bucket beginning 31 Aug, and drilling it used to re-query 31 Aug - 6 Sep,
      // so the panel and its CSV showed three days that were never in the bar clicked.
      case 'bucket': {
        // A stock series' bucket is a BOUNDARY, not a range. "Open at the end of this
        // period" is `created_at < boundary and not resolved by it` over the whole pile,
        // so narrowing from/to here would ask a different question entirely — and the
        // boundary is `bucket + one interval` exactly as ci_stats' own lateral computes
        // it, deliberately NOT clamped to the page window: the last bucket of a window is
        // usually partial, and its bar counts the pile at the bucket's end, not the
        // window's. `base.by`, because that is the grouping the bar was DRAWN at.
        if (asOf) { p = { ...p, openAsOf: addDaysPHT(bucketRange(d.value, base.by).to, 1) }; break }
        // `p.by`, NOT `base.by` — the twin of the UIR fix in #1125. The flow, period,
        // cctv_period and effort lists are unguarded, so a bucket drill can follow a
        // bucket drill, and the second one lists the DAYS inside the first (the panel
        // re-renders at `p.by`, which this case has already set to 'day'). Reading
        // `base.by` re-expanded a day back to its whole month or week BEFORE the clamp,
        // and the clamp cannot widen. Measured on this branch before the fix, page window
        // 1 Jan – 14 Sep by month: click Aug, then click 17 Aug, and the cohort stayed
        // 1–31 Aug — a complete NO-OP, with the breadcrumb growing anyway. By week over
        // 1 Aug – 14 Sep: clicking 17 Aug then 19 Aug selected 19–23 Aug, the days
        // FOLLOWING the one clicked, rather than 19 Aug alone.
        const r = bucketRange(d.value, p.by)
        // Clamp against `p`, not `base`: drills compose, and a later step must never
        // widen what an earlier one narrowed. For the first drill the two are equal.
        const from = r.from < p.from ? p.from : r.from
        const to = r.to > p.to ? p.to : r.to
        p = { ...p, from, to, by: 'day' }
        break
      }
      // One calendar day, never re-interpreted through `by`. The When cards are pinned to
      // the incident date (lib/ci-stats/basis.ts), and `cardCohort` above has already put
      // `basis` on 'incident' for them — so "from = to = that day" IS the cell that was
      // clicked, with no extra incident-day predicate needed. On a card that is NOT
      // incident-pinned the same narrowing still preserves that card's own basis, because
      // the basis was seeded before this loop ran.
      // A MARKER, not a filter: 'bar' exists only so seriesDrillBasis can tell which
      // series of a flow card was clicked, and it must narrow nothing itself. Without
      // this explicit arm the `default:` below would write `p.bar = 'open'`, leaking a
      // stray param into the URL and into the RPC input.
      case 'bar': break
      case 'day': p = { ...p, from: d.value, to: d.value, by: 'day' }; break
      default: p = { ...p, [d.key]: d.value }
    }
  }
  if (p.stage.length === 0) p.stage = allowedStages(p.basis)
  return p
}

/**
 * What a bar MARKER is called in a breadcrumb — the series' own name.
 *
 * The flow card's three come from the one module that owns them, so the trail cannot come
 * to disagree with the chart legend and the drawer rows (lib/ci-stats/flow-bars.ts). The
 * lag card's two are still spelled here as well as in their `seriesDrill` declarations
 * (lib/ci-stats/basis.ts l.76-77) — the same duplication, one card later; worth folding
 * into a mapping of its own when that card's bars become controls.
 */
const BAR_LABEL: Record<string, string> = { ...FLOW_SERIES_LABEL, lag: 'Resolved to emailed', awaiting: 'Awaiting email' }

/** Monday-first, matching `extract(isodow)` and DOW_SHORT. */
const DOW_LABEL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
/** A quality drill reads as the GAP it opened, not as "gps: 0". */
const QUALITY_LABEL: Record<string, Record<string, string>> = {
  gps: { '0': 'No GPS', '1': 'GPS captured' },
  filed24: { '0': 'Filed after 24 h', '1': 'Filed within 24 h' },
  time_spent: { '0': 'No time recorded', '1': 'Time recorded' },
  photos: { '0': 'No photos', '1': 'With photos' },
  video: { '0': 'No video', '1': 'With video' },
}

export type Crumb = { label: string; view: CiView | null }
export function breadcrumbs(v: CiView, ctx: { by: GroupBy; names?: Partial<Record<CiDrillKey, Record<string, string>>> }): Crumb[] {
  const out: Crumb[] = [{ label: 'All CIs', view: null }, { label: CARD_LABEL[v.card] ?? v.card, view: { card: v.card, drill: [] } }]
  // Title-case only the raw lowercase-enum fallbacks (a group-by key like a risk code,
  // or a band/stage value the label map somehow misses) — NOT a resolved name or an
  // unresolved raw id. A blanket capitalize on every crumb used to upper-case one hex
  // character of a raw UUID fallback and re-case an already-proper name.
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  v.drill.forEach((d, i) => {
    const named = ctx.names?.[d.key]?.[d.value]
    const label = named ?? (d.key === 'bar' ? (BAR_LABEL[d.value] ?? cap(d.value))
      : d.key === 'bucket' ? bucketLabel(d.value, ctx.by)
      // A day reads as a day in the trail, not as whatever `by` the page happens to be on.
      : d.key === 'day' ? formatDatePHT(d.value)
      : d.key === 'band' ? (BAND_LABEL[d.value as CritBand] ?? cap(d.value))
      // Was `d.key === 'stage' ? d.value : d.value` — both branches identical, so a
      // resolved stage never went through STAGE_LABEL at all ("open" instead of "Open").
      : d.key === 'stage' ? (STAGE_LABEL[d.value as Stage] ?? cap(d.value))
      : d.key === 'risk' ? cap(d.value)
      : d.key === 'cctv' ? (CCTV_LABEL[d.value as CctvFilter] ?? cap(d.value))
      : d.key === 'hour' ? `${String(d.value).padStart(2, '0')}:00`
      : d.key === 'dow' ? (DOW_LABEL[Number(d.value) - 1] ?? d.value)
      : QUALITY_LABEL[d.key]?.[d.value] ?? d.value)
    out.push({ label, view: { card: v.card, drill: v.drill.slice(0, i + 1) } })
  })
  return out
}
