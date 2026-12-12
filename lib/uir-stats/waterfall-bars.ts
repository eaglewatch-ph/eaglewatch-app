// lib/uir-stats/waterfall-bars.ts
// The ONE place a waterfall bar is mapped to the drill behind it.
//
// Three surfaces read this: the chart bars (components/uir-stats/charts/Waterfall.impl),
// the card that draws them (WaterfallCard) and the drawer list
// (components/uir-stats/DetailPanel `cardList('waterfall')`). Before this module the
// drawer owned the mapping alone; making the bars clickable would have made the chart a
// second, independent statement of the same fact, which is precisely the shape every
// class-A defect on this dashboard has had (a card, its table twin and its summary each
// deriving one fact and disagreeing).
//
// Only three of the six bars carry a drill, and that is deliberate:
//   · `opening` and `closing` are STOCKS read off the RPC's unbounded backlog CTEs. No
//     value-filter selects "the pile as it stood at a boundary", so a click could only
//     ever land on a different set from the one drawn.
//   · `other` is a RESIDUAL — what left the pending pile without a decision. It is a
//     subtraction, not a predicate.
// A bar that looks clickable and silently answers a different question is worse than a
// bar that is plainly static; the drawer already made that call and this keeps it.
import { withdrawnByTrail } from '@/lib/stats/bar-drills'
import type { Drill } from './view'

export type WaterfallBarId = 'opening' | 'filed' | 'approved' | 'rejected' | 'other' | 'closing'

/**
 * The drill trail a bar opens, or `null` for a bar that is not a control.
 *
 * `filed` is a MARKER step (`bar=filed`), not a filter: no value-filter can express
 * "filed in the period" — the BASIS is the filter — so `seriesDrillHit` reads the marker
 * and `viewParams` narrows nothing for it. `approved` / `rejected` are ordinary status
 * filters that the same series machinery re-bases onto `decided`.
 */
export const WATERFALL_BAR_DRILL: Record<WaterfallBarId, readonly Drill[] | null> = {
  opening: null,
  filed: [{ key: 'bar', value: 'filed' }],
  approved: [{ key: 'status', value: 'approved' }],
  rejected: [{ key: 'status', value: 'rejected' }],
  other: null,
  closing: null,
}

/**
 * The drill a bar offers GIVEN the trail already taken, or `null` when it offers none.
 *
 * The three movement bars are mutually exclusive claims about one card and
 * `seriesDrillHit` resolves the FIRST match in TRAIL order — so a trail of
 * `[bar=filed, status=approved]` would answer 'submitted' and bring back the wrong rows.
 * Once any one of them is in the trail, none of the three is offered again. The chart on
 * the dashboard is always at level 0, so it passes an empty trail and offers all three;
 * the drawer passes its own trail and withdraws them together.
 */
export function waterfallBarDrill(id: WaterfallBarId, trail: readonly Drill[] = []): readonly Drill[] | null {
  const drill = WATERFALL_BAR_DRILL[id]
  if (!drill) return null
  return withdrawnByTrail(trail, ['status', 'bar']) ? null : drill
}
