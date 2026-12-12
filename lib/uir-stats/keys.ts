// lib/uir-stats/keys.ts
// Which top-level keys of public.uir_stats(p) each part of the page needs.
//
// This file is the single source of truth for the tiered load (design D4): the SQL knows
// only raw key names and never learns UI grouping, and `npm run lint:stats-keys` checks
// this file against BOTH the migration's own key list and the components' actual reads.
// A key that is in no list below is unreachable and should be deleted from the SQL; a
// card that reads a key its section does not list renders with `undefined` data.

import type { UirStatsResult } from './types'
import type { SectionId } from './sections'
import type { DrillKey } from './view'
import { DEFAULT_PERIOD_MODE, type PeriodMode } from './period-bars'

export type UirKey = keyof UirStatsResult

/**
 * Every key uir_stats(p) can return, in the order the SQL builds them.
 * Kept in lockstep with `v_known` in 20260909110000_uir_stats_keys.sql.
 */
export const UIR_RESULT_KEYS = [
  'meta', 'kpis', 'status_split', 'headlines', 'guard_days', 'series_status', 'series_risk',
  'series_type', 'series_area', 'series_client', 'type_totals', 'top_sites', 'backlog_age',
  'turnaround', 'daily', 'pareto', 'by_area_city', 'by_region_pc', 'sites', 'repeat_issues',
  'controllable_by_type', 'dow', 'hour_dow', 'quality', 'markers', 'backlog',
  'rejection_reasons', 'by_sa', 'by_reviewer', 'guards', 'data_quality', 'streaks',
] as const satisfies readonly UirKey[]

/**
 * Tier 1 — blocking, awaited in the server component, everything that is mounted no
 * matter what the viewer has open or where they have scrolled: the page header, the
 * filter bar's status counts, the summary card, and every collapsed section's headline.
 *
 * `type_totals` is the one grouped pass that has to stay: SummaryCard prints the top
 * three types with their shares, which no single-row aggregate can produce, and it also
 * serves the `types` headline — one pass covering two always-visible consumers.
 * `headlines` carries the two figures that used to pin `by_sa` and `hour_dow` here
 * (20260909100000). `dq`'s headline is the one that cannot be reduced to a scalar
 * (design D8), so it waits for its own section rather than dragging three passes up.
 */
export const UIR_SHELL_KEYS = ['meta', 'kpis', 'status_split', 'headlines', 'type_totals'] as const satisfies readonly UirKey[]

/**
 * Tier 2 — streamed behind the shell from the same server render, not awaited.
 * NotableChanges and the guard-day figures are deferred out of the shell (D2, D9) and
 * land here, together with the first section, which is on screen for everyone.
 */
export const UIR_INSIGHT_KEYS = [
  // buildInsights (lib/uir-stats/insights.ts) — current window
  'series_risk', 'type_totals', 'sites', 'streaks', 'by_sa', 'data_quality', 'kpis',
  // buildInsights + buildSummary + the volume KPI tile all read the guard-day figures
  'guard_days',
] as const satisfies readonly UirKey[]

/**
 * Tier 3 — requested when a section comes within reach of the viewport, through a
 * coalescing queue so a fast scroll to the bottom costs one call and not eight.
 *
 * Each entry is the UNION of what every card inside that <Section> reads, so a section
 * is only rendered once all of them are present. Sections overlap on purpose (`kpis` is
 * read almost everywhere); the store asks only for what is not already in hand.
 */
export const UIR_KEYS_BY_SECTION: Record<SectionId, readonly UirKey[]> = {
  // KpiTile ×3, PeriodChart, DailyTrendCard
  volume: ['kpis', 'guard_days', 'series_status', 'series_risk', 'series_type', 'series_area', 'series_client', 'type_totals', 'daily', 'markers'],
  // TypeMatrix, RiskByPeriod, ParetoCard, RiskDonutCard, ControllableCard
  types: ['kpis', 'series_type', 'series_risk', 'type_totals', 'pareto', 'controllable_by_type'],
  // AreaCityCard, RegionPcCard, SiteTable, QuadrantCard, RepeatIssuesTable, CompareTable
  where: ['kpis', 'guard_days', 'by_area_city', 'by_region_pc', 'sites', 'repeat_issues', 'controllable_by_type'],
  // CalendarHeatmap, HeatmapGrid, DowCard
  when: ['meta', 'kpis', 'daily', 'hour_dow', 'dow'],
  // QualityGauges, EvidenceBySite
  'report-quality': ['quality', 'sites'],
  // KpiTile ×6, StatusStack, TargetsCard, WaterfallCard, PendingOverTimeCard,
  // BacklogAgeCard, TurnaroundHistogram, RejectionReasonsCard
  // series_status is here for the sparklines on the pending / approved / rejected tiles,
  // not for a chart of its own — exactly the kind of read lint:stats-keys exists to catch.
  pipeline: ['kpis', 'guard_days', 'series_status', 'status_split', 'backlog', 'backlog_age', 'turnaround', 'rejection_reasons'],
  // SaTable, GuardTable
  people: ['by_sa', 'by_reviewer', 'guards'],
  // Not rendered yet — PR4's Client report section. Listed so lint:stats-keys can see
  // the id, with no keys of its own until it has cards.
  report: [],
  // DataQualityList, and the section's own headline (design D8)
  dq: ['data_quality'],
}

/**
 * The only keys the `previous` window is ever read for (design D6). `?cmp=1` used to
 * fire a second FULL uir_stats; it now asks for these five, which is ~1,000 ms back
 * whenever comparison is on, with no visual change.
 *
 *   kpis        — summary.ts, deltas.ts, insights.ts, every KPI tile's delta
 *   guard_days  — the per-guard-day and ">= 2 a day" deltas (summary.ts, insights.ts)
 *   type_totals — insights.ts ("<type> moved up/down")
 *   sites       — insights.ts ("<site> is new in the top five")
 *   daily       — DailyTrendCard's ghost line
 */
export const UIR_COMPARE_KEYS = ['kpis', 'guard_days', 'type_totals', 'sites', 'daily'] as const satisfies readonly UirKey[]

/**
 * What DetailPanel's `cardList` reads for a given card id. A drill panel is a fresh call
 * under a NARROWED filter -- it cannot slice the page's result -- so before this it fired
 * a second full uir_stats on every "View all". Derived by hand from cardList, and checked
 * by lint:stats-keys against the reads in DetailPanel.tsx.
 */
export const UIR_KEYS_BY_CARD: Record<string, readonly UirKey[]> = {
  types: ['type_totals'],
  pareto: ['type_totals'],
  controllable: ['type_totals'],
  // The DEFAULT split only; the period drawer's keys follow the `split` param through
  // UIR_PERIOD_MODE_KEYS below, which is the one card-key list on this page that is not fixed.
  period: ['series_status'],
  status: ['status_split'],
  risk: ['series_risk'],
  riskmix: ['series_risk'],
  daily: ['daily'],
  calendar: ['daily'],
  'where-area': ['by_area_city'],
  'where-region': ['by_region_pc'],
  sites: ['sites'],
  quadrants: ['sites'],
  compare: ['sites'],
  evidence: ['sites'],
  repeat: ['repeat_issues'],
  'hour-dow': ['hour_dow'],
  dow: ['dow'],
  quality: ['quality'],
  waterfall: ['backlog'],
  'pending-over-time': ['backlog'],
  'backlog-age': ['backlog_age'],
  turnaround: ['turnaround'],
  rejections: ['rejection_reasons'],
  'by-sa': ['by_sa'],
  guards: ['guards'],
  dq: ['data_quality'],
}

/**
 * The panel's own header renders on EVERY card, whichever one was drilled: four KPI
 * tiles off `kpis` and a "Top sites" line off `top_sites`. They are the floor of any
 * panel request, which is also what keeps `top_sites` a reachable key at all.
 */
const PANEL_BASE_KEYS = ['kpis', 'top_sites'] as const satisfies readonly UirKey[]

/**
 * Three cards do not show the same LIST all the way down: drilling into them switches
 * cardList to a different key entirely, and the one named in UIR_KEYS_BY_CARD stops
 * being read at that point. Asking for the card's key alone at those levels is not a
 * missing optimisation — it is a crash, because uir_stats omits an unasked key rather
 * than returning it null, so the list `.map()`s over `undefined` and, with no error
 * boundary above a chart card, takes the page down.
 *
 * Each rung's `after` is the FULL set of drill keys cardList tests before it switches
 * lists, so the rungs read as the same condition the panel branches on. The deepest
 * matching rung wins, and it REPLACES the card's top-level key rather than adding to
 * it — `by_area_city` is a grouped pass nobody looks at once you are inside a city.
 *
 * Entry points jump straight into the middle of these ladders, which is why `after` is
 * a set and not the last key: HeatmapGrid opens `hour-dow` with `dow` AND `hour` in one
 * cell click, and RegionPcCard opens `where-region` on a bare `pc`.
 *
 * Both halves are held up by components/uir-stats/__tests__/DetailPanel.keys.test.tsx,
 * which drives the real cardList through a proxy at every reachable drill level.
 */
const UIR_CARD_DRILL_KEYS: Record<string, readonly { after: readonly DrillKey[]; keys: readonly UirKey[] }[]> = {
  // Hours, then the WEEKDAYS within the picked hour.
  'hour-dow': [{ after: ['hour'], keys: ['dow'] }],
  // Areas, then cities, then the SITES in the picked city.
  'where-area': [{ after: ['area', 'city'], keys: ['sites'] }],
  // Regions, then PCs, then the SITES under the picked PC.
  'where-region': [{ after: ['region', 'pc'], keys: ['sites'] }],
  // Repeat issues, then — once a site AND a type are picked — the DAYS it happened on.
  // The old second level re-listed `repeat_issues` under the same two filters, so it was
  // one non-drillable row repeating the row just clicked. Days are what the streak
  // insight's "appeared in each of the last three periods" actually points at, and a
  // narrowed window can legitimately hold no qualifying repeat issue at all (the rule
  // needs >= 3 UIRs at least 14 days apart), which would have left that level blank.
  repeat: [{ after: ['det', 'type'], keys: ['daily'] }],
}

/**
 * The block the period card's drawer reads for each split. Its drawer lists the stack's
 * SLICES now, not bare periods, so which `series_*` it reads depends on how the chart
 * above it was split — the one card on this page whose key list is not fixed.
 *
 * Mode-keyed rather than "just ask for all five": the panel's call is its own RPC round
 * trip under the drilled filter, and four of the five blocks would be grouped and thrown
 * away on every open. `type` needs `type_totals` as well — the stack is the top six types
 * plus a residual, and that ranking is what names them.
 *
 * The `status` entry is `UIR_KEYS_BY_CARD.period`, which stays the literal the key guard
 * and the panel's default arm read; PeriodCard.test asserts the two agree.
 */
export const UIR_PERIOD_MODE_KEYS: Record<PeriodMode, readonly UirKey[]> = {
  status: ['series_status'], risk: ['series_risk'], type: ['series_type', 'type_totals'],
  area: ['series_area'], client: ['series_client'],
}

/**
 * The keys one opened drill panel needs, for THIS card at THIS level. `sites` is also
 * added when the trail contains a detachment, because that is where the breadcrumb reads
 * the site's NAME from; without it the crumb would silently fall back to whatever the row
 * page happened to carry. An unrecognised card still gets the header's keys: its row list
 * renders from uir_stats_rows either way, and an empty p.keys is an error by design.
 */
export function uirKeysForCard(
  card: string,
  drill: readonly { key: string }[],
  periodMode: PeriodMode = DEFAULT_PERIOD_MODE,
): readonly UirKey[] {
  const drilled = new Set(drill.map((d) => d.key))
  const reached = (UIR_CARD_DRILL_KEYS[card] ?? []).filter((r) => r.after.every((k) => drilled.has(k))).at(-1)
  // The split wins over the card's fixed entry, and the drill LADDER still wins over the
  // split: a deeper rung means cardList has stopped reading the card's own block at all.
  const own = reached?.keys ?? (card === 'period' ? UIR_PERIOD_MODE_KEYS[periodMode] : UIR_KEYS_BY_CARD[card] ?? [])
  const wanted = new Set<UirKey>([...PANEL_BASE_KEYS, ...own])
  if (drilled.has('det')) wanted.add('sites')
  return [...wanted]
}

/** compareValues() in lib/uir-stats/where-when.ts — one narrowed call per picked column. */
export const UIR_COMPARE_COLUMN_KEYS = ['kpis', 'guard_days', 'controllable_by_type', 'repeat_issues'] as const satisfies readonly UirKey[]

/** Tier 2's key list: what is deferred out of the shell but still above the fold. */
export const UIR_ABOVE_FOLD_KEYS: readonly UirKey[] = Array.from(
  new Set<UirKey>([...UIR_INSIGHT_KEYS, ...UIR_KEYS_BY_SECTION.volume]),
).filter((k) => !(UIR_SHELL_KEYS as readonly UirKey[]).includes(k))

/**
 * SummaryCard sits above the fold but reports the per-guard-day rate and the "2 a day"
 * share, so it waits for `guard_days` (design D9) exactly as NotableChanges waits for
 * its own keys (D2). Until then it renders its skeleton rather than a wrong "—".
 */
export const UIR_SUMMARY_KEYS = ['meta', 'kpis', 'type_totals', 'guard_days'] as const satisfies readonly UirKey[]

/**
 * Compile-time exhaustiveness. A key added to `UirStatsResult` and not listed in
 * `UIR_RESULT_KEYS` makes `Missing` a real union, and the assignment below stops
 * type-checking. `npm run lint:stats-keys` cannot see this — it reads text, and TS is
 * the only thing that knows the result type — so the two guards are complementary:
 * this one says "the list is complete", the lint says "the SQL agrees with the list".
 */
type MissingFromResultKeys = Exclude<UirKey, (typeof UIR_RESULT_KEYS)[number]>
const _everyKeyIsListed: MissingFromResultKeys extends never ? true : never = true
void _everyKeyIsListed
