// lib/stats/bar-drills.ts
// The pieces every "a chart bar is a control" mapping on the two statistics dashboards
// shares. It is deliberately NOT a single function that all five mappings call: they do
// genuinely different things, and flattening them into one configurable helper would hide
// the per-card reasoning that is the whole point of those modules.
//
// What IS shared, and lives here:
//
//   · BarSeriesDef / seriesLabels — one name per series, used by the legend, the drawer
//     row, the breadcrumb and the bar's own announcement. lib/ci-stats/view.ts kept its
//     own private copy of the flow card's three names until #1140, which is exactly the
//     drift this prevents.
//   · pinnedValue — "which value of this key is already in the trail", the question every
//     withdrawal rule starts from.
//   · seriesPeriodDrill — the whole body of a SERIES-OVER-PERIODS card's drill. Two cards
//     had it letter for letter (the CI flow card and CCTV per period); a third is one
//     option away.
//   · withdrawnByTrail — the other withdrawal shape: a set of mutually exclusive claims
//     about one card, withdrawn together once any of them is taken.
//
// The five mappings that read this: lib/uir-stats/waterfall-bars.ts,
// lib/ci-stats/flow-bars.ts and the three in lib/ci-stats/period-bars.ts.

/** A drill step, in whichever dashboard's key vocabulary. */
export type DrillStep = { key: string; value: string }

/**
 * A chart series, named once.
 *
 * `pick` is what keeps a drawer row and the bar above it the same number: both read it,
 * so neither can re-derive the figure and disagree — the shape every class-A defect on
 * these dashboards has had.
 */
export type BarSeriesDef<K extends string, Row> = { key: K; label: string; pick: (r: Row) => number }

/** The label lookup, built from the series list so the two cannot fall out of step. */
export function seriesLabels<K extends string, Row>(defs: readonly BarSeriesDef<K, Row>[]): Record<K, string> {
  return Object.fromEntries(defs.map((s) => [s.key, s.label])) as Record<K, string>
}

/**
 * The value of `key` already in the trail, or null.
 *
 * FIRST match in TRAIL order, which matters wherever several steps could answer: the UIR
 * waterfall's three movement bars are mutually exclusive claims, and a trail of
 * `[bar=filed, status=approved]` read the other way round would bring back the wrong rows.
 */
export function pinnedValue<D extends DrillStep>(trail: readonly D[], key: D['key']): string | null {
  return trail.find((d) => d.key === key)?.value ?? null
}

/** True once ANY of `keys` is in the trail — the withdrawal rule for a set of mutually
 *  exclusive claims about one card (see waterfall-bars, period-bars). */
export function withdrawnByTrail<D extends DrillStep>(trail: readonly D[], keys: readonly D['key'][]): boolean {
  return trail.some((d) => (keys as readonly string[]).includes(d.key))
}

/**
 * The trail one bucket of one series opens on a card that draws SERIES OVER PERIODS,
 * given the trail already taken — or `null` when it offers none.
 *
 * At level 0 — where a dashboard chart always is — a click is two steps: the step naming
 * WHICH SERIES was clicked, then the period. That first step may be a real filter (CCTV
 * per period: `cctv=requested` selects `b.cctv_requested`) or a pure MARKER that narrows
 * nothing (the CI flow card's `bar=new`, which exists only so `seriesDrillBasis` can
 * re-query the row on that series' own date). Either way it must come first, and either
 * way the number on the bar and the rows behind it end up the same set.
 *
 * Once a series is pinned the list is already narrowed to it, so a further click is the
 * period alone — the second-level behaviour #1125 fixed, where a bucket drill may follow
 * a bucket drill and lists the days inside the first. A DIFFERENT series offers nothing:
 * its cohort is not inside the pinned one, so a click would widen the trail rather than
 * narrow it.
 *
 * `terminal` names series that have no period list under them at all. The CI flow card's
 * "Open at end" is the case: it is a LEVEL at a boundary over the whole unbounded pile,
 * so its periods would be one row per bucket of a ten-year window — measured live at
 * 3,651 day rows, with React duplicate-key warnings because "15 Jul" repeats once a year.
 */
export function seriesPeriodDrill<D extends DrillStep>(opts: {
  /** The trail key that names which series was clicked. */
  seriesKey: D['key']
  /** The trail key for a period. `'bucket'` on both dashboards today. */
  bucketKey: D['key']
  series: string
  bucket: string
  trail?: readonly D[]
  /** Series with no period list beneath them. */
  terminal?: readonly string[]
}): D[] | null {
  const { seriesKey, bucketKey, series, bucket, trail = [], terminal = [] } = opts
  const pinned = pinnedValue(trail, seriesKey)
  if (pinned && terminal.includes(pinned)) return null
  // The generic cannot prove `{ key: D['key']; value: string }` is a `D` — every drill
  // type on both dashboards is exactly that shape, and `DrillStep` is the constraint that
  // says so.
  const step = (key: D['key'], value: string) => ({ key, value }) as unknown as D
  if (pinned) return pinned === series ? [step(bucketKey, bucket)] : null
  return [step(seriesKey, series), step(bucketKey, bucket)]
}
