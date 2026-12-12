// lib/uir-stats/period-bars.ts
// The ONE place a stacked segment of the "UIRs per period" card is mapped to the drill
// behind it, and the ONE place its stack is derived.
//
// Twin of lib/ci-stats/period-bars.ts, which shipped the same fix for the CI dashboard's
// period card in #1148. The two pages have different vocabularies — status vs stage, a
// fifth `none` risk code, a nullable incident type — so this is a port rather than a
// shared module; what IS genuinely shared lives in lib/stats/bar-drills.ts.
//
// The card is a FLOW card: `uir_stats` builds every `series_*` block from the `inp` CTE,
// which is the page's window on the page's own basis, so a segment counts reports that
// happened in the bucket rather than a level at its boundary. Nothing here needs a
// re-basing step — `uirCardBasis('period')` is `{ kind: 'cohort' }`.
import { pivotSeries } from './series'
import { seriesPeriodDrill } from '@/lib/stats/bar-drills'
import { allowedStatuses } from './params'
import { STATUS_LABEL } from './format'
import { UIR_STATUSES, RISK_KEYS, OTHER_TYPE_KEY, type Basis, type UirStatsResult, type UirStatus } from './types'
import type { Drill, DrillKey } from './view'

/** The five ways PeriodChart splits its stack. */
export type PeriodMode = 'status' | 'risk' | 'type' | 'area' | 'client'
export const PERIOD_MODES = ['status', 'risk', 'type', 'area', 'client'] as const satisfies readonly PeriodMode[]
export const DEFAULT_PERIOD_MODE: PeriodMode = 'status'

/**
 * The URL param the split is carried in.
 *
 * CLIENT-ONLY — `page.tsx` never reads it, `toRpcInput` never sends it, and the dashboard
 * writes it with `{ shallow: true }` for the same reason `view` is written that way
 * (lib/use-url-params.ts). It is in the URL at all because the DRAWER has to know which
 * way the chart above it was split: without it the panel could only ever list periods,
 * while a segment drilled one step deeper than the row beside it — the chart and its own
 * drawer answering two different questions, which is the defect class every one of these
 * cards has been fixed for.
 */
export const PERIOD_MODE_PARAM = 'split'

export function parsePeriodMode(raw: string | null | undefined): PeriodMode {
  return (PERIOD_MODES as readonly string[]).includes(raw ?? '') ? (raw as PeriodMode) : DEFAULT_PERIOD_MODE
}

/** The filter key each mode's series narrows to. Every mode has one; `client` earned its
 *  key when `series_client` started carrying the client's id alongside its name. */
const MODE_KEY: Record<PeriodMode, DrillKey> = {
  status: 'status', risk: 'risk', type: 'type', area: 'area', client: 'client',
}

/**
 * How many clients the client split names before the rest become one residual.
 *
 * A PRESENTATION limit wearing a data hat: PeriodChart has seven distinguishable colours
 * and the seventh is the residual grey, so six is what it can name. Before the cap the
 * palette index wrapped (`% p.length`), so the eighth client drew in the first client's
 * colour — two indistinguishable bands in one stacked bar with nothing on screen saying
 * so. That was #1149's finding on the CI card; this card had the same line.
 *
 * It lives here rather than in the chart because the drawer lists the same stack and has
 * to bucket the tail identically — the two must not disagree about which clients exist.
 * PeriodCard.test asserts every drawn series gets a colour of its own, which is the check
 * that catches this drifting apart from the palette.
 */
export const PERIOD_CLIENT_CAP = 6

/** What uir_stats returns that the period card can be split by. */
export type PeriodSeriesData = Pick<
  UirStatsResult, 'series_status' | 'series_risk' | 'series_type' | 'series_area' | 'series_client' | 'type_totals'
>

/**
 * One split of the period card, derived once and read by BOTH the chart that paints it
 * and `cardList('period')` in the drawer.
 *
 * The period card's stacks could not be a static list the way the waterfall's bars are —
 * the keys depend on the data (the top six types, whichever clients are in the window) —
 * so the shared thing is this function rather than a const.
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
   *    the same call waterfall-bars makes for its own `other` bar. (uir_stats has its own
   *    `__other` for everything outside the top TEN, which lands in the same bucket.)
   *  · `area` mode's "Unknown" — `series_area` groups by `coalesce(area, 'Unknown')` while
   *    the filter is `x.area = v_area`, so `area=Unknown` matches the literal string and
   *    finds nothing. The bar counts sites with NO area.
   *  · `client` mode's "Other clients" — the tail past PERIOD_CLIENT_CAP, bucketed in the
   *    browser exactly like `type`'s.
   *  · `client` mode's "Unknown", and any client NAME that does not resolve to exactly one
   *    id. The stack is keyed by name because that is what a reader sees and what orders
   *    the legend, but the `client` param is a UUID — so the id `series_client` now
   *    carries is what the drill uses. A name shared by two client rows is not one cohort
   *    and is withdrawn rather than guessed at.
   *
   * `status` and `risk` have no such key: all four statuses and all five risk codes are
   * real filter values, `none` included (`uir_stats_base` matches it as
   * `coalesce(u.risk_category, 'none') = any(v_risk)`).
   */
  value: (k: string) => string | null
}

type Long = { bucket: string; n: number; k: string }

export function periodSeries(mode: PeriodMode, data: PeriodSeriesData): PeriodStack {
  let keys: string[] = []
  let long: Long[] = []
  let label: (k: string) => string = (k) => k
  let value: (k: string) => string | null = (k) => k

  if (mode === 'status') {
    keys = [...UIR_STATUSES]
    long = data.series_status.map((r) => ({ bucket: r.bucket, n: r.n, k: r.status }))
    label = (k) => STATUS_LABEL[k as UirStatus] ?? k
  }
  if (mode === 'risk') {
    // Chart order, not RISK_KEYS order: green at the bottom of the stack rising to blue,
    // which is how every other risk visual on this page reads.
    keys = ['green', 'orange', 'red', 'blue', 'none'] satisfies (typeof RISK_KEYS)[number][]
    long = data.series_risk.map((r) => ({ bucket: r.bucket, n: r.n, k: r.risk }))
    label = (k) => (k === 'none' ? 'No code' : `Code ${k[0].toUpperCase()}${k.slice(1)}`)
  }
  if (mode === 'type') {
    // `incident_type` is nullable and `type_totals` carries that null row, which is never
    // one of the named series — an untyped UIR falls to "Other" along with the tail. So
    // the top slice can be five names rather than six, by design.
    const top = data.type_totals.slice(0, 6).map((t) => t.type).filter((t): t is string => t !== null)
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
    // Capped and bucketed like `type` above. Ranked by VOLUME, not alphabetically, so the
    // residual is genuinely the tail rather than whichever names sort last — the old line
    // took `Array.from(new Set(...)).sort()` and then wrapped the palette.
    //
    // The id behind each name is collected in the same pass: a name that turns up with two
    // different ids — or with none, which is what `coalesce(client_name, 'Unknown')`
    // produces for a report with no site — has no single cohort and is not a control.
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
 * A segment is a narrower claim than its column — "this status, in this bucket" — so it
 * drills BOTH: the mode's filter, then the period. That is what keeps the figure recharts
 * drew and the cohort the drawer opens the same set, which is the invariant every class-A
 * defect on these dashboards has broken.
 *
 * Three kinds of segment are deliberately NOT controls:
 *
 *  · a key `stack.value` cannot resolve to a filter value — the four cases documented on
 *    PeriodStack.
 *  · a segment counting NOTHING. HealthBarChart withdraws a zero-height bar before it ever
 *    asks for an activation (an invisible tab stop is the inert-control defect), so the
 *    rule has to live here too or the drawer would offer a route the chart does not. The
 *    figure comes off the stack rather than from the caller, so the chart and the drawer
 *    cannot be looking at two different numbers.
 *  · `pending` on the `decided` basis. A pending report has no decision date, so
 *    `parseUirStatsParams` throws that status away — the panel would re-parse its own
 *    serialized trail into an EMPTY status set and list nothing under a bar the reader had
 *    just clicked. Such a segment is drawn at zero height anyway (`inp` cannot contain a
 *    pending row on that basis), so this makes the guarantee explicit rather than a
 *    consequence of the rule above it. Same shape as CI's `allowedStages` withdrawal.
 *
 * Past those, the shape is `seriesPeriodDrill`'s, shared with the CI flow and CCTV cards:
 * at level 0 a click is the slice then the period; once THIS slice is pinned the list is
 * already narrowed to it, so a click is the period alone (the days inside the period, per
 * #1125); and a DIFFERENT slice of a pinned stack offers nothing, because its cohort is
 * not inside the pinned one and the click would widen the trail rather than narrow it.
 */
export function periodBarDrill(
  stack: PeriodStack,
  seriesKey: string,
  bucket: string,
  opts: { basis: Basis; trail?: readonly Drill[] },
): Drill[] | null {
  const value = stack.value(seriesKey)
  if (!value) return null
  if (!(periodValue(stack, seriesKey, bucket) > 0)) return null
  if (stack.mode === 'status' && !allowedStatuses(opts.basis).includes(value as UirStatus)) return null
  return seriesPeriodDrill<Drill>({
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
 * under a pinned slice, exactly as the CI flow and CCTV cards do.
 *
 * Matching on the VALUE rather than the key is what makes `client` work: the trail carries
 * the client's uuid, the stack is keyed by name.
 */
export function pinnedPeriodKey(stack: PeriodStack, trail: readonly Drill[]): string | null {
  const pinned = trail.find((d) => d.key === MODE_KEY[stack.mode])?.value
  if (!pinned) return null
  return stack.keys.find((k) => stack.value(k) === pinned) ?? null
}
