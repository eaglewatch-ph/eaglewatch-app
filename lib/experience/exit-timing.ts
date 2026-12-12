// lib/experience/exit-timing.ts
// Median tenure-at-exit per month over the trailing 12 months — answers
// "are leavers leaving earlier than they used to?" (spec chart 4). Pure.
//
// Two exit populations are withheld from the median but still counted:
//
// • Exits whose closing episode has no recorded start date (tenureAtExitYears
//   null — reseed/xls-import rows) are EXCLUDED from the median: treating them
//   as 0 dragged Jul-2026's median to 0.0 when 52 of 136 exits were undated.
// • Back-outs never started (isNeverStartedExit), so they have no tenure AT
//   ALL — their ~8-day paperwork spans understated the 12-month median by 26%
//   (206 vs 279 days, measured 2026-08-13) until lostRows nulled them.
//
// `count` stays "all exits that month" so the tooltip's exit total matches the
// trend chart; `unknownCount` / `backoutCount` let the UI say how many were
// withheld and why (the distinction matters: undated rows are FIXABLE via the
// backfill worklist, back-outs are permanently out of scope).
import { median } from './stats'
import { trailing12Months } from './flow'
import { isNeverStartedExit } from './constants'
import type { ExitTimingPoint, LostRow } from './types'

/** Whole-set roll-up of the same population the series buckets — the headline
 *  above a unit-scoped exit-timing chart. `medianYears` is the median across
 *  ALL dated exits in the set (not derivable from the monthly medians), null
 *  when none are dated — never a confident 0. `undated` is fixable rows only
 *  (no recorded start, back-outs excluded); `backouts` is its own figure. */
export type ExitTimingSummary = {
  exits: number
  undated: number
  backouts: number
  medianYears: number | null
}

export function exitTimingSummary(
  lost: { tenureAtExitYears: number | null; reason: string }[],
): ExitTimingSummary {
  const backouts = lost.filter(r => isNeverStartedExit(r.reason)).length
  const known = lost
    .filter(r => r.tenureAtExitYears != null)
    .map(r => r.tenureAtExitYears as number)
  return {
    exits: lost.length,
    undated: lost.length - known.length - backouts,
    backouts,
    medianYears: known.length ? median(known) : null,
  }
}

export function exitTimingSeries(lost: LostRow[], today: string): ExitTimingPoint[] {
  const months = trailing12Months(today)
  const byMonth = new Map<string, { known: number[]; unknown: number; backouts: number }>()
  for (const r of lost) {
    const k = r.exitDate.slice(0, 7)
    const cur = byMonth.get(k) ?? { known: [], unknown: 0, backouts: 0 }
    if (isNeverStartedExit(r.reason)) cur.backouts += 1
    else if (r.tenureAtExitYears == null) cur.unknown += 1
    else cur.known.push(r.tenureAtExitYears)
    byMonth.set(k, cur)
  }
  return months.map(month => {
    const { known, unknown, backouts } = byMonth.get(month) ?? { known: [], unknown: 0, backouts: 0 }
    return {
      month,
      medianTenureYears: known.length ? median(known) : null,
      count: known.length + unknown + backouts,
      unknownCount: unknown,
      backoutCount: backouts,
    }
  })
}
