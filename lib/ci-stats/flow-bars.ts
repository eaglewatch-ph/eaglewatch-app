// lib/ci-stats/flow-bars.ts
// The ONE place a flow-card series is mapped to the drill behind it.
//
// Four surfaces read this: the chart bars (components/ci-stats/FlowChart), the card that
// draws them, the drawer list (components/ci-stats/CiDetailPanel `cardList('flow')`) and
// the breadcrumb's bar label (lib/ci-stats/view.ts `BAR_LABEL`). Before this module the
// drawer owned the mapping alone and the breadcrumb kept its own copy of the labels;
// making the bars clickable would have made the chart a third independent statement of
// the same fact, which is the shape every class-A defect on these dashboards has had (a
// card, its table twin and its summary each deriving one fact and disagreeing). Same call
// lib/uir-stats/waterfall-bars.ts makes for the waterfall.
//
// The card draws three series two different ways: `new` and `resolved` are BARS, `open`
// is the line beneath them. Only the bars become controls — see FLOW_BAR_KEYS.
import { seriesLabels, seriesPeriodDrill, type BarSeriesDef } from '@/lib/stats/bar-drills'
import type { CiStatsResult } from './types'
import type { CiDrill } from './view'

export type FlowSeriesKey = 'new' | 'resolved' | 'open'
export type FlowBucket = CiStatsResult['resolution']['flow'][number]

/** The series' name everywhere it is named: legend, drawer row, breadcrumb, bar label. */
export type FlowSeries = BarSeriesDef<FlowSeriesKey, FlowBucket>

/** Declaration order is the drawer's row order and the chart's series order. */
export const FLOW_SERIES: readonly FlowSeries[] = [
  { key: 'new', label: 'New', pick: (f) => f.new },
  { key: 'resolved', label: 'Resolved', pick: (f) => f.resolved },
  { key: 'open', label: 'Open at end', pick: (f) => f.open_at_end },
] as const

/**
 * The two series drawn as bars, in chart order.
 *
 * `open` is deliberately absent. It is drawn as a LINE, and a line's marks are ~4px dots:
 * making those the control would be a tap target a thumb cannot hit and a focus ring with
 * nothing to draw around — the same call the waterfall made for its stock bars, for the
 * same reason (a control that looks clickable and is not reachable is worse than a mark
 * that is plainly static). Its drawer row stays the route to it, and that row drills:
 * `open` is a LEVEL at a past boundary, which `open_as_of` expresses — see
 * migration 20260914153000 and lib/ci-stats/view.ts.
 */
export const FLOW_BAR_KEYS = ['new', 'resolved'] as const satisfies readonly FlowSeriesKey[]

export const FLOW_SERIES_LABEL: Record<FlowSeriesKey, string> = seriesLabels(FLOW_SERIES)

/**
 * The drill trail one bucket of one series opens, GIVEN the trail already taken, or `null`
 * when it offers none.
 *
 * At level 0 — where the dashboard chart always is — a click is two steps: the `bar`
 * MARKER naming which series was clicked, then the period. The marker narrows nothing
 * (`viewParams` has an explicit `case 'bar': break`); it exists so `seriesDrillBasis` can
 * re-query the row on THAT series' own date, which is what makes the number on the bar and
 * the rows behind it the same set.
 *
 * Once a bar is pinned the list is already narrowed to that one series, so a further click
 * is the period alone — the second-level behaviour #1125 fixed, where a bucket drill may
 * follow a bucket drill and lists the days inside the first.
 *
 * `open` is TERMINAL: its cohort is the whole unbounded pile at a boundary, so there is no
 * period series left to list under it (measured live: 3,651 day rows, with React duplicate
 * -key warnings, because a label like "15 Jul" repeats once a year).
 */
export function flowBarDrill(
  series: FlowSeriesKey,
  bucket: string,
  trail: readonly CiDrill[] = [],
): CiDrill[] | null {
  return seriesPeriodDrill<CiDrill>({ seriesKey: 'bar', bucketKey: 'bucket', series, bucket, trail, terminal: ['open'] })
}
