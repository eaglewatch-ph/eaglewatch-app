// lib/experience/recalibrate.ts
// Drain-threshold auto-recalibration math (pure). The monthly cron
// (/api/cron/experience-drain-recalibrate) feeds this from real episode flow
// and stores the result in app_settings; lib/experience/drain.ts resolves the
// stored values with the hand-calibrated constants as fallback.
//
// Methodology = the 2026-07-22 manual calibration, automated: thresholds are
// multiples of the WORST ORGANIC month (warn 1.5×, danger 3× = 2×warn),
// excluding (a) months before EXIT_TRACKING_START_MONTH (missing data, not
// retention) and (b) exits stamped on the EXIT_BACKFILL_DATE bulk-close day
// (one-time artifact; ~4.4k historical exits collapsed onto 2026-05-27).
// Refuses on thin data: < MIN_ORGANIC_MONTHS complete months, or no organic
// net-loss month at all.
import { EXIT_TRACKING_START_MONTH, isUndatedExitDate } from './constants'
import type { GainedRow, LostRow } from './types'
import type { DrainThresholds } from './drain'

export const MIN_ORGANIC_MONTHS = 6

/** Never let a calm period produce a hair-trigger warn threshold. */
export const WARN_FLOOR_NET_YEARS = -60

export type MonthlyNet = { month: string; gained: number; lost: number; net: number }

export type RecalResult =
  | { updated: true; warn: number; danger: number; basis: { months: MonthlyNet[]; worstMonth: { month: string; net: number } } }
  | { updated: false; reason: 'insufficient-organic-months' | 'no-organic-drain-observed'; monthsAvailable: number }

/** 'YYYY-MM' keys from EXIT_TRACKING_START_MONTH through the last COMPLETE
 *  calendar month before `today` (the in-progress month is excluded). */
export function completeOrganicMonths(today: string): string[] {
  const months: string[] = []
  const [sy, sm] = EXIT_TRACKING_START_MONTH.split('-').map(Number)
  const currentMonth = today.slice(0, 7)
  for (let y = sy, m = sm; ; m === 12 ? (y++, m = 1) : m++) {
    const key = `${y}-${String(m).padStart(2, '0')}`
    if (key >= currentMonth) break
    months.push(key)
  }
  return months
}

/** Per-month organic gained/lost/net years. Only months in `months` count;
 *  lost rows dated exactly EXIT_BACKFILL_DATE are the bulk-close artifact and
 *  are excluded. */
export function monthlyOrganicNets(gained: GainedRow[], lost: LostRow[], months: string[]): MonthlyNet[] {
  const idx = new Map(months.map((m, i) => [m, i]))
  const out: MonthlyNet[] = months.map(month => ({ month, gained: 0, lost: 0, net: 0 }))
  for (const r of gained) {
    const i = idx.get(r.hireDate.slice(0, 7))
    if (i != null) out[i].gained += r.totalYears
  }
  for (const r of lost) {
    // Defence in depth: loadExperienceData already drops these at the query,
    // so this only fires for callers feeding rows in by hand (tests).
    if (isUndatedExitDate(r.exitDate)) continue
    const i = idx.get(r.exitDate.slice(0, 7))
    if (i != null) out[i].lost += r.totalYearsLost
  }
  for (const o of out) o.net = o.gained - o.lost
  return out
}

const round10 = (n: number) => Math.round(n / 10) * 10

/** Thresholds from monthly organic nets; refuses on thin/lossless data. */
export function computeDrainThresholds(nets: MonthlyNet[]): RecalResult {
  if (nets.length < MIN_ORGANIC_MONTHS) {
    return { updated: false, reason: 'insufficient-organic-months', monthsAvailable: nets.length }
  }
  const worst = nets.reduce((w, n) => (n.net < w.net ? n : w), nets[0])
  if (worst.net >= 0) {
    return { updated: false, reason: 'no-organic-drain-observed', monthsAvailable: nets.length }
  }
  const warn = Math.min(round10(1.5 * worst.net), WARN_FLOOR_NET_YEARS)
  const danger = 2 * warn
  return { updated: true, warn, danger, basis: { months: nets, worstMonth: { month: worst.month, net: worst.net } } }
}

export type RecalNotifyDecision =
  | { notify: false }
  | { notify: true; old: DrainThresholds; new: DrainThresholds }

/** Decides whether the monthly recalibration cron should notify admins of a
 *  threshold change. Fires ONLY when the cron actually recomputed new
 *  numbers (result.updated) AND those numbers differ from what the cron
 *  itself had stored before (`previous` — the AUTO-calibration values, not
 *  any manual override sitting on top). Never fires on a thin-data refusal,
 *  and never fires when the recompute lands on the exact same values — a
 *  cron that reports "nothing changed" every month trains people to ignore
 *  it (see the 2026-07-26 drain-calibration-panel spec). */
export function decideRecalNotification(result: RecalResult, previous: DrainThresholds): RecalNotifyDecision {
  if (!result.updated) return { notify: false }
  if (result.warn === previous.warn && result.danger === previous.danger) return { notify: false }
  return { notify: true, old: previous, new: { warn: result.warn, danger: result.danger } }
}
