// lib/ci-stats/period-bars.ts
// The ONE place a bar on one of the three PERIOD cards is mapped to the drill behind it.
//
// Twin of lib/ci-stats/flow-bars.ts and lib/uir-stats/waterfall-bars.ts, for the three
// cards that draw a bar per period and had, until now, no route from the bar to the rows:
// `period` (Critical incidents per period), `cctv_period` (CCTV requested vs given) and
// `effort` (Hours claimed). Each mapping is read by the chart that draws the bars and —
// where the drawer can state the same fact — by `cardList` in components/ci-stats/
// CiDetailPanel, so the two cannot drift apart.
//
// All three cards are FLOW: `ci_stats` builds them from the `inp` CTE, which is the
// page's window on the page's own basis, so a bar counts things that happened in the
// bucket rather than a level at its boundary. None of them needs `open_as_of`.
import { pivotSeries } from '@/lib/uir-stats/series'
import { seriesLabels, seriesPeriodDrill, type BarSeriesDef } from '@/lib/stats/bar-drills'
import { OTHER_TYPE_KEY, STAGES } from './types'
import { allowedStages } from './params'
import { STAGE_LABEL } from './format'
import type { Basis, CiStatsResult, RiskKey, Stage } from './types'
import type { CiDrill, CiDrillKey } from './view'

/* ------------------------------------------------------------------ period ---------- */

/** The five ways CiPeriodChart splits its stack. */
export type PeriodMode = 'stage' | 'risk' | 'type' | 'area' | 'client'
export const PERIOD_MODES = ['stage', 'risk', 'type', 'area', 'client'] as const satisfies readonly PeriodMode[]
export const DEFAULT_PERIOD_MODE: PeriodMode = 'stage'

/**
 * The URL param the split is carried in.
 *
 * It is CLIENT-ONLY — `page.tsx` never reads it, `toRpcInput` never sends it, and the
 * dashboard writes it with `{ shallow: true }` for the same reason `view` is written that
 * way (lib/use-url-params.ts). It is in the URL at all because the DRAWER has to know
 * which way the chart above it was split: without it the panel could only ever list
 * periods, while a segment drilled one step deeper than the row beside it — the chart and
 * its own drawer answering two different questions, which is the defect class every one
 * of these cards has been fixed for.
 */
export const PERIOD_MODE_PARAM = 'split'

export function parsePeriodMode(raw: string | null | undefined): PeriodMode {
  return (PERIOD_MODES as readonly string[]).includes(raw ?? '') ? (raw as PeriodMode) : DEFAULT_PERIOD_MODE
}

/**
 * The filter key each mode's series narrows to, or `null` when the series cannot be
 * expressed as a filter at all. Every mode has one today; `client` earned its key when
 * `series_client` started carrying the client's id alongside its name (see CLIENT below).
 */
const MODE_KEY: Record<PeriodMode, CiDrillKey> = {
  stage: 'stage', risk: 'risk', type: 'type', area: 'area', client: 'client',
}

/**
 * How many clients the client split names before the rest become one residual.
 *
 * It is a PRESENTATION limit wearing a data hat: CiPeriodChart has seven distinguishable
 * colours, the seventh is the residual grey, so six is what it can name. It lives here
 * rather than in the chart because the drawer lists the same stack and has to bucket the
 * tail identically — the two must not disagree about which clients exist. PeriodCards
 * asserts every drawn series gets its own colour, which is the check that catches this
 * drifting apart from the palette.
 */
export const PERIOD_CLIENT_CAP = 6

/** What ci_stats returns that the period card can be split by. */
export type PeriodSeriesData = Pick<
  CiStatsResult, 'series_stage' | 'series_risk' | 'series_type' | 'series_area' | 'series_client' | 'type_totals'
>

/**
 * One split of the period card, derived once and read by BOTH the chart that paints it
 * and `cardList('period')` in the drawer.
 *
 * It exists for the same reason `FLOW_SERIES` and `CCTV_PERIOD_SERIES` do: a drawer row
 * and the bar above it must be the same number and open the same cohort, and the only way
 * to guarantee that is for neither to re-derive it. The period card's stacks could not be
 * a static list like those two — the keys depend on the data (the top six types, whichever
 * clients are in the window) — so the shared thing is this function rather than a const.
 */
export type PeriodStack = {
  mode: PeriodMode
  /** Stack keys, in the order the chart paints them. */
  keys: string[]
  /** What one key is called wherever it is named: legend, announcement, drawer row. */
  label: (k: string) => string
  /** One row per bucket, zero-filled for every key. */
  rows: ({ bucket: string } & Record<string, number>)[]
  /**
   * The filter VALUE behind a stack key, or `null` when that segment is not a control
   * because no filter selects the set it counted. Four cases, all real:
   *
   *  · `type` mode's "Other" — the chart draws the top six types and folds the rest into
   *    OTHER_TYPE_KEY. A residual computed in the browser, not a type any filter selects;
   *    the same call waterfall-bars makes for its own `other` bar.
   *  · `area` mode's "Unknown" — `series_area` groups by `coalesce(area, 'Unknown')` while
   *    the filter is `b.area = a.v_area`, so `area=Unknown` matches the literal string and
   *    finds nothing. The bar counts sites with NO area.
   *  · `client` mode's "Other clients" — the tail past PERIOD_CLIENT_CAP, bucketed in the
   *    browser exactly like `type`'s.
   *  · `client` mode's "Unknown", and any client NAME that does not resolve to exactly one
   *    id. The stack is keyed by name because that is what a reader sees and what orders
   *    the legend, but the `client` param is a UUID (params.ts: "null = McDonald's, 'all'
   *    = every client, otherwise a client uuid") — so the id `series_client` now carries
   *    is what the drill uses. A name shared by two client rows is not one cohort and is
   *    withdrawn rather than guessed at.
   */
  value: (k: string) => string | null
}

type Long = { bucket: string; n: number; k: string }

export function periodSeries(mode: PeriodMode, data: PeriodSeriesData): PeriodStack {
  let keys: string[] = []
  let long: Long[] = []
  let label: (k: string) => string = (k) => k
  let value: (k: string) => string | null = (k) => k

  if (mode === 'stage') {
    keys = [...STAGES]
    long = data.series_stage.map((r) => ({ bucket: r.bucket, n: r.n, k: r.stage }))
    label = (k) => STAGE_LABEL[k as Stage] ?? k
  }
  if (mode === 'risk') {
    keys = ['green', 'orange', 'red', 'blue'] satisfies RiskKey[]
    long = data.series_risk.map((r) => ({ bucket: r.bucket, n: r.n, k: r.risk }))
    label = (k) => `Code ${k[0].toUpperCase()}${k.slice(1)}`
  }
  if (mode === 'type') {
    const top = data.type_totals.slice(0, 6).map((t) => t.type)
    keys = [...top, OTHER_TYPE_KEY]
    long = data.series_type.map((r) => ({ bucket: r.bucket, n: r.n, k: top.includes(r.type) ? r.type : OTHER_TYPE_KEY }))
    label = (k) => (k === OTHER_TYPE_KEY ? 'Other' : k)
    value = (k) => (k === OTHER_TYPE_KEY ? null : k)
  }
  if (mode === 'area') {
    keys = ['NCR', 'Luzon', 'Visayas', 'Mindanao', 'Unknown']
    long = data.series_area.map((r) => ({ bucket: r.bucket, n: r.n, k: r.area }))
    value = (k) => (k === 'Unknown' ? null : k)
  }
  if (mode === 'client') {
    // Capped and bucketed like `type` above (#1149). Uncapped, the chart's seven-colour
    // palette wrapped, so the eighth client drew in the first client's colour — two
    // indistinguishable series in one stacked bar with nothing on screen saying so.
    // Ranked by VOLUME, not alphabetically, so the residual is genuinely the tail rather
    // than whichever names sort last.
    //
    // The id behind each name is collected in the same pass: a name that turns up with
    // two different ids — or with none, which is what `coalesce(client_name, 'Unknown')`
    // produces for an incident with no site — has no single cohort and is not a control.
    const byVolume = new Map<string, number>()
    const ids = new Map<string, Set<string>>()
    for (const r of data.series_client) {
      byVolume.set(r.client, (byVolume.get(r.client) ?? 0) + r.n)
      const set = ids.get(r.client) ?? new Set<string>()
      if (r.client_id) set.add(r.client_id)
      ids.set(r.client, set)
    }
    const top = [...byVolume.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, PERIOD_CLIENT_CAP).map(([c]) => c)
    keys = byVolume.size > top.length ? [...top, OTHER_TYPE_KEY] : top
    long = data.series_client.map((r) => ({ bucket: r.bucket, n: r.n, k: top.includes(r.client) ? r.client : OTHER_TYPE_KEY }))
    label = (k) => (k === OTHER_TYPE_KEY ? 'Other clients' : k)
    // The residual is a bucket the browser made out of every client past the cap, so no
    // single `client=` filter selects it — the same call `type` makes for its own tail.
    value = (k) => {
      if (k === OTHER_TYPE_KEY) return null
      const set = ids.get(k)
      return set && set.size === 1 ? [...set][0] : null
    }
  }

  return { mode, keys, label, value, rows: pivotSeries(long, 'k', keys) }
}

/**
 * The trail one stacked segment opens, or `null` when that segment is not a control.
 *
 * A segment is a narrower claim than its column — "this stage, in this bucket" — so it
 * drills BOTH: the mode's filter, then the period. That is what keeps the figure recharts
 * drew and the cohort the drawer opens the same set, which is the invariant every class-A
 * defect on these dashboards has broken.
 *
 * Three kinds of segment are deliberately NOT controls:
 *
 *  · a key `stack.value` cannot resolve to a filter value — the three cases documented on
 *    PeriodStack.
 *  · a segment counting NOTHING. HealthBarChart withdraws a zero-height bar before it ever
 *    asks for an activation (an invisible tab stop is the inert-control defect), so the
 *    rule has to live here too or the drawer would offer a route the chart does not. The
 *    figure comes off the stack rather than from the caller, so the chart and the drawer
 *    cannot be looking at two different numbers.
 *  · a `stage` outside the page basis' allowed set. `viewParams` intersects a stage drill
 *    with `allowedStages(basis)` and, when that comes out empty, restores every allowed
 *    stage — so the drill would silently open the card's FULL cohort. That is the "Open ·
 *    0 opened 58 rows" defect #1132 fixed on the lag card. Such a bar is normally drawn at
 *    zero height anyway (an emailed-basis page carries `stage: ['emailed']`, so no other
 *    stage reaches `inp`); this makes the guarantee explicit rather than a consequence of
 *    the rule above it.
 *
 * Past those, the shape is `seriesPeriodDrill`'s, shared with the flow and CCTV cards: at
 * level 0 a click is the slice then the period; once THIS slice is pinned the list is
 * already narrowed to it, so a click is the period alone (the days inside the period, per
 * #1125); and a DIFFERENT slice of a pinned stack offers nothing, because its cohort is
 * not inside the pinned one and the click would widen the trail rather than narrow it.
 */
export function periodBarDrill(
  stack: PeriodStack,
  seriesKey: string,
  bucket: string,
  opts: { basis: Basis; trail?: readonly CiDrill[] },
): CiDrill[] | null {
  const value = stack.value(seriesKey)
  if (!value) return null
  if (!(periodValue(stack, seriesKey, bucket) > 0)) return null
  if (stack.mode === 'stage' && !allowedStages(opts.basis).includes(value as Stage)) return null
  return seriesPeriodDrill<CiDrill>({
    seriesKey: MODE_KEY[stack.mode], bucketKey: 'bucket', series: value, bucket, trail: opts.trail ?? [],
  })
}

/** The figure one segment draws — the single number the bar, its announcement and the
 *  drawer row all state, so none of them can re-derive it and disagree. */
export function periodValue(stack: PeriodStack, seriesKey: string, bucket: string): number {
  return stack.rows.find((r) => r.bucket === bucket)?.[seriesKey] ?? 0
}

/**
 * The stack key the trail has already pinned, or null — the drawer's half of the rule
 * above. `cardList('period')` lists slice-and-period rows at level 0 and bare periods
 * under a pinned slice, exactly as the flow and CCTV cards do.
 *
 * Matching on the VALUE rather than the key is what makes `client` work: the trail
 * carries the client's uuid, the stack is keyed by name.
 */
export function pinnedPeriodKey(stack: PeriodStack, trail: readonly CiDrill[]): string | null {
  const pinned = trail.find((d) => d.key === MODE_KEY[stack.mode])?.value
  if (!pinned) return null
  return stack.keys.find((k) => stack.value(k) === pinned) ?? null
}

/* ------------------------------------------------------------- cctv_period ---------- */

export type CctvPeriodKey = 'requested' | 'given'
export type CctvPeriodBucket = { bucket: string; requested: number; given: number }

/**
 * The card's two series, in chart order. `pick` is what makes the drawer row and the bar
 * the same number: both read it.
 *
 * Not a funnel. `given` is NOT a subset of `requested` — a recording can be handed to the
 * police with nothing on file — which is why `ci_stats` also emits `requested_given` for
 * the cards that do need the nested count. These two bars are independent counts, so each
 * one drills to its own filter.
 */
export const CCTV_PERIOD_SERIES: readonly BarSeriesDef<CctvPeriodKey, CctvPeriodBucket>[] = [
  { key: 'requested', label: 'Requested', pick: (b) => b.requested },
  { key: 'given', label: 'Given to police', pick: (b) => b.given },
] as const

export const CCTV_PERIOD_LABEL: Record<CctvPeriodKey, string> = seriesLabels(CCTV_PERIOD_SERIES)

/**
 * The trail one CCTV bar opens, given the trail already taken.
 *
 * The `cctv` drill key already existed for the funnel card, and its values are exactly
 * these two: `requested` selects `b.cctv_requested`, `given` selects
 * `b.cctv_given_to_police` (migration 20260914153000 l.128-130). The bars are counted by
 * the same predicates — `count(*) filter (where cctv_requested)` and `... where
 * cctv_given`, where `cctv_given` is the base's alias for `cctv_given_to_police`
 * (20260911170000 l.406) — so the bar and its cohort are the same set by construction,
 * not by coincidence.
 *
 * Shape follows the flow card: at level 0 a click is the series then the period; once a
 * series is pinned the list is already narrowed to it, so a further click is the period
 * alone, and the OTHER series offers nothing (its cohort is not inside this one).
 */
export function cctvPeriodBarDrill(
  series: CctvPeriodKey,
  bucket: string,
  trail: readonly CiDrill[] = [],
): CiDrill[] | null {
  return seriesPeriodDrill<CiDrill>({ seriesKey: 'cctv', bucketKey: 'bucket', series, bucket, trail })
}

/* ------------------------------------------------------------------ effort ---------- */

/**
 * The trail one Hours bar opens.
 *
 * The only card of the three whose bar is not a COUNT: it is
 * `round(sum(time_spent_mins) / 60, 1)` over the bucket (20260911170000 l.517). So the
 * usual "the bar's figure equals the drawer's row count" reading does not apply here and
 * pretending otherwise would be the defect, not the fix — 47.5 is hours, the cohort
 * behind it is however many incidents those hours were claimed on. What IS guaranteed is
 * that the cohort is exactly the set the hours were summed over, and the drawer states
 * the figure in its own units (see `cardList('effort')`, whose column reads "Hours").
 *
 * There is nothing to withdraw: a period is always expressible, and a repeated bucket
 * step is the legitimate second level (it lists the days inside the first).
 */
export function effortBarDrill(bucket: string): CiDrill[] {
  return [{ key: 'bucket', value: bucket }]
}
