// lib/ci-stats/keys.ts
// Which top-level keys of public.ci_stats(p) each part of the page needs. The Critical
// Incident twin of lib/uir-stats/keys.ts — same contract, same guard
// (`npm run lint:stats-keys`), same reason it exists: the tiered store hands a section's
// cards the merged object typed as a COMPLETE result, so a card reading a key its section
// forgot to list gets `undefined` off something the type system says is fully populated.

import { DEFAULT_PERIOD_MODE, type PeriodMode } from './period-bars'
import type { CiStatsResult } from './types'
import type { SectionId } from './sections'

export type CiKey = keyof CiStatsResult

/**
 * Every key ci_stats(p) can return, in the order the SQL builds them.
 * Kept in lockstep with `v_known` in 20260909120000_ci_stats_keys.sql.
 */
export const CI_RESULT_KEYS = [
  'meta', 'kpis', 'guard_days', 'headlines', 'stage_split', 'series_stage', 'series_risk',
  'series_type', 'series_type_all', 'series_area', 'series_client', 'type_totals', 'crit_hist',
  'agency_hist', 'guard_hist', 'crit_by_period', 'quadrant', 'guard_ctrl_by_type', 'cctv',
  'resolution', 'delivery', 'by_area_city', 'by_region_pc', 'sites', 'repeat_sites', 'calendar',
  'hour_bands', 'hour_dow', 'dow', 'quality', 'filing_lag_hist', 'evidence_by_site',
  'by_sa', 'calibration', 'by_resolver', 'effort', 'data_quality',
] as const satisfies readonly CiKey[]

/**
 * Tier 1 — blocking, awaited on the server. The filter bar's stage counts, the page's own
 * figures, and every one of the twelve collapsed-section headlines except `dq`'s.
 *
 * `headlines` carries the five that used to hold a grouped key up here — type_totals'
 * length, the red sum over series_risk, repeat_sites' length, the hour_bands argmax and
 * by_resolver's length (20260909120000). `dq`'s gap count is the sixth and is the one
 * that cannot reduce (design D8): it is computed by the same dataQualityRows() the card
 * uses, admin-only row included, and a headline that disagreed with the card under it
 * would be worse than one that arrives late.
 *
 * `guard_days` is deliberately NOT here. On this page it IS the shell: 155 ms of 231 ms.
 */
export const CI_SHELL_KEYS = ['meta', 'kpis', 'stage_split', 'headlines'] as const satisfies readonly CiKey[]

/**
 * The subset of the shell the page cannot render at all without. `headlines` is
 * deliberately NOT in it: it is fetched with the shell and is there on every normal
 * render, but it is also the newest key, and a page that BLANKS whenever one key is
 * missing is the opposite of what tiering is for. Without it the five reducible section
 * headlines are simply absent, exactly as `dq`'s already is (design D8) -- which is also
 * what makes the deploy-then-apply order safe on this page.
 */
export const CI_CORE_KEYS = ['meta', 'kpis', 'stage_split'] as const satisfies readonly CiKey[]

/** buildSummary / summaryToMarkdown (lib/ci-stats/summary.ts), plus its per-100 rate. */
export const CI_SUMMARY_KEYS = ['meta', 'kpis', 'type_totals', 'series_risk', 'guard_days'] as const satisfies readonly CiKey[]

/** notableChanges (lib/ci-stats/insights.ts) — the current window. */
export const CI_INSIGHT_KEYS = [
  'kpis', 'meta', 'series_risk', 'delivery', 'cctv', 'repeat_sites', 'by_sa', 'type_totals',
] as const satisfies readonly CiKey[]

/**
 * The only keys the `previous` window is ever read for (design D6). CI's `mcdo-monthly`
 * preset sets cmp=true, so this page pays the second call on a default path.
 *
 *   kpis        — kpiDeltas, buildSummary's "up/down on the previous period", notableChanges
 *   guard_days  — the per-100-guard-days delta
 *   type_totals — notableChanges ("<type> moved up/down")
 */
export const CI_COMPARE_KEYS = ['kpis', 'guard_days', 'type_totals'] as const satisfies readonly CiKey[]

/**
 * Tier 3 — the union of what every card inside each <TieredSection> reads. `now` and
 * `report` read nothing off ci_stats: the board is fed by ci_stats_now, which keeps its
 * own cadence and its own call, and the report section is a static contents list.
 */
export const CI_KEYS_BY_SECTION: Record<SectionId, readonly CiKey[]> = {
  now: [],
  // KpiTile ×4, CiPeriodChart. Not repeat_sites: the "had two or more" subtitle reads
  // headlines.repeat_site_count, which is the same number without the grouping.
  volume: ['kpis', 'guard_days', 'series_stage', 'series_risk', 'series_type', 'series_area', 'series_client', 'type_totals'],
  // TypeMatrix, RatingHistogram (crit), RiskByPeriod, TypesPareto, the crit_by_period card
  types: ['series_type_all', 'crit_hist', 'series_risk', 'type_totals', 'crit_by_period'],
  // RatingHistogram ×2, Quadrant, GuardCtrlByType
  ratings: ['agency_hist', 'guard_hist', 'quadrant', 'guard_ctrl_by_type'],
  // CctvFunnel, CctvOutstanding, CctvByType, CctvByPeriod
  cctv: ['cctv'],
  // KpiTile ×5, TtrHistogram, FlowChart, ResolutionByBand, DeliveryStatus, LagCard,
  // TargetsCard, StatusStack
  resolution: ['kpis', 'resolution', 'delivery', 'quality', 'stage_split'],
  // AreaCityBars, RegionPcBars (which reads data_quality for its unlinked-sites note),
  // SitesCard, RepeatSitesTable
  where: ['by_area_city', 'by_region_pc', 'data_quality', 'sites', 'repeat_sites'],
  // CalendarHeatmap, HeatmapGrid, DowBars
  when: ['calendar', 'hour_bands', 'hour_dow', 'dow'],
  // QualityGauges, FilingLagHistogram, EvidenceBySite
  quality: ['quality', 'kpis', 'filing_lag_hist', 'evidence_by_site'],
  // BySaTable, CalibrationCard, ByResolverTable, EffortCard
  people: ['by_sa', 'calibration', 'by_resolver', 'effort'],
  report: [],
  // DataQualityList (and its own headline, design D8), ExportsCard
  dq: ['data_quality', 'meta', 'kpis'],
}

/** The panel's header renders on every card, whichever one was drilled. */
const CI_PANEL_BASE_KEYS = ['kpis'] as const satisfies readonly CiKey[]

/** What CiDetailPanel's `cardList` reads for a given card id. */
export const CI_KEYS_BY_CARD: Record<string, readonly CiKey[]> = {
  types: ['type_totals'], pareto: ['type_totals'], ctrl_type: ['type_totals'], cctv_type: ['type_totals'],
  // The DEFAULT split only; the period drawer's keys follow the `split` param through
  // CI_PERIOD_MODE_KEYS below, which is the one card-key list that is not fixed.
  period: ['series_stage'],
  // Each of these lists its OWN metric, so each needs its own block. They shared
  // `series_stage` while they shared one `cardList` branch, which is exactly why the CCTV
  // card's drawer used to report incident counts under a chart drawing CCTV requests.
  cctv_period: ['cctv'], effort: ['effort'],
  risk: ['series_risk'],
  delivery: ['stage_split'], lag: ['stage_split'],
  // The three stock cards read the LIVE board (ci_stats_now), not this result -- their
  // drill is "what is open now", and a stage split of an open-only cohort says nothing.
  // See CiDetailPanel: it fetches ci_stats_now for these and lists live owners.
  board: [], ages: [], owners: [],
  crit: ['crit_hist'], bands: ['crit_hist'], ttr: ['crit_hist'], quadrant: ['crit_hist'],
  area: ['by_area_city'],
  region: ['by_region_pc'],
  sites: ['sites'], repeat: ['sites'], evidence: ['sites'],
  // Outstanding hand-overs lists the sites of the OUTSTANDING rows, not every site in the
  // window -- a card showing 1 used to open a drawer showing 2.
  cctv_out: ['cctv'],
  by_sa: ['by_sa'], calibration: ['by_sa'],
  by_resolver: ['by_resolver'],
  cctv: ['cctv'],
  // The gauges card drills to its OWN six measures. It used to share the CCTV funnel's
  // key list because it shared the funnel's drill rows, which is what made "Filed within
  // 24 h" open a list of CCTV hand-over steps.
  gauges: ['quality'],
  calendar: ['calendar'],
  // Each of these lists ITS OWN buckets. They all used to list calendar days, so the
  // drawer behind "Time of day" and behind "Day of week" answered the calendar's
  // question instead of their own.
  hours: ['hour_dow'], dow: ['dow'],
  // Filing lag is a COHORT card (lib/ci-stats/basis.ts) and the calendar is pinned to the
  // incident date, so listing calendar days under it would drill an incident day into a
  // page-basis window. It lists its own buckets instead.
  filing: ['filing_lag_hist'],
  // The flow card lists its own periods, which are filed-basis buckets -- series_stage is
  // the cohort's bucketing and is a different set of numbers.
  flow: ['resolution'],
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
 * The `stage` entry is `CI_KEYS_BY_CARD.period`, which stays the literal the key guard and
 * the panel's default arm read; the tests assert the two agree.
 */
export const CI_PERIOD_MODE_KEYS: Record<PeriodMode, readonly CiKey[]> = {
  stage: ['series_stage'], risk: ['series_risk'], type: ['series_type', 'type_totals'],
  area: ['series_area'], client: ['series_client'],
}

/** The keys one opened drill panel needs. */
export function ciKeysForCard(card: string, periodMode: PeriodMode = DEFAULT_PERIOD_MODE): readonly CiKey[] {
  const own = card === 'period' ? CI_PERIOD_MODE_KEYS[periodMode] : CI_KEYS_BY_CARD[card] ?? []
  return [...new Set<CiKey>([...CI_PANEL_BASE_KEYS, ...own])]
}

/** Tier 2: what is deferred out of the shell but still above the fold. */
export const CI_ABOVE_FOLD_KEYS: readonly CiKey[] = Array.from(
  new Set<CiKey>(['guard_days', ...CI_SUMMARY_KEYS, ...CI_INSIGHT_KEYS, ...CI_KEYS_BY_SECTION.volume]),
).filter((k) => !(CI_SHELL_KEYS as readonly CiKey[]).includes(k))

/**
 * Compile-time exhaustiveness — a key added to CiStatsResult and not listed in
 * CI_RESULT_KEYS makes this assignment stop type-checking. lint:stats-keys reads text and
 * cannot see the result type; the two guards are complementary.
 */
type MissingFromResultKeys = Exclude<CiKey, (typeof CI_RESULT_KEYS)[number]>
const _everyKeyIsListed: MissingFromResultKeys extends never ? true : never = true
void _everyKeyIsListed
