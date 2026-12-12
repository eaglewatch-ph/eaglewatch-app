// lib/deployment-stats/thresholds.ts
// O7 — horizontal threshold reference lines, one registry so the owner tunes
// them in one place. Values are deliberate judgment calls, not derived data.

export type ChartThreshold = {
  value: number
  label: string
  /** Where the label goes: 'inside-left' (default) at the top left INSIDE the plot, or 'outside-right' at
   *  the line's right end OUTSIDE the plot, wrapped — the chart widens its right margin to fit (U13: a label
   *  inside the plot runs over the lines). A chart passes the thresholds to chartMargin() for that margin. */
  labelPlacement?: 'inside-left' | 'outside-right'
}

/** Daily exits (resigned + dismissed + AWOL-permanent) watch level. 3/day is
 *  the floor the exit-spike anomaly rule alerts above — the chart line and the
 *  alert agree by construction (see EXIT_SPIKE below). */
export const EXITS_WATCH_LEVEL: ChartThreshold = { value: 3, label: 'Watch level — 3 exits/day' }

/**
 * What "an exit" means, in ONE place.
 *
 * Four surfaces count exits and they must all count the same three routes out
 * of the workforce: the Overview tab's "Exits this period" tile, the
 * `deployment-stats` dashboard card's hero number, the Daily Report's "Total
 * exits" row, and the exit-spike anomaly rule. Before this constant each
 * spelled the triple out by hand, which is exactly how a fourth consumer ends
 * up counting something slightly different. `registry.test.ts` asserts the
 * card's severity thresholds stay in lockstep with EXITS_WATCH_LEVEL;
 * exit-spike.test.ts asserts this list stays in lockstep with the rule.
 */
export const EXIT_METRICS: ReadonlyArray<{ metricKey: string; dim: string; label: string }> = [
  { metricKey: 'resigned', dim: 'total', label: 'resigned' },
  { metricKey: 'dismissed', dim: 'total', label: 'dismissed' },
  { metricKey: 'awol_notice', dim: '4th', label: 'AWOL permanent' },
]

/**
 * Exit-spike detection (O2). A day is a spike when its exit count is both at
 * least `minExits` in absolute terms AND at least `multiplier` times the mean
 * of the trailing window.
 *
 * `minExits` is EXITS_WATCH_LEVEL: 1 exit against a 0.2 mean is a 5x ratio and
 * means nothing. `minBaselineDays` is the other half of the same guard — with
 * fewer than 14 observed days behind it, a "mean" is noise, and the day is not
 * evaluated at all rather than compared against a number nobody should trust.
 *
 * Why 14, not the original 10 (re-tuned 2026-10-30, weekly-import work): from
 * the zero floor (2026-08-13) a quiet day is a real 0 and enters the baseline,
 * so the mean is the true calendar average (about 1–3 exits/day) instead of the
 * old mean over only the days that had a filing. A count that small needs two
 * full weekly cycles behind it — the roster import lands weekly and weekdays
 * differ — before 3x its mean is a stable bar; 10 days can be one busy week
 * plus a stub. 14 is still well under the 30-day window, so a window that
 * straddles the floor or the Jul 27 – Aug 12 filing gap (absent days there are
 * NOT zeros and still do not count) has enough observed days to be judged.
 *
 * `lookbackDays` matches the dashboard card's 14-day sparkline window, so a
 * spike the card is still drawing is a spike the anomalies list still names.
 *
 * Tuned against live data on 2026-08-18 (minBaselineDays then 10): over the 81
 * observed days since the app era became reliable, these values fire on 8 of
 * them (~1 in 10) — the largest being 2026-08-05 at 29 exits against a 3.1
 * mean. Zero days now lower the mean, so a day at the 3-exit floor is flagged
 * whenever the mean is 1/day or less. That is intended (3 exits on a 1/day
 * average is news), so the multiplier and the floor were left alone.
 */
export const EXIT_SPIKE = {
  multiplier: 3,
  minExits: EXITS_WATCH_LEVEL.value,
  trailingDays: 30,
  minBaselineDays: 14,
  lookbackDays: 14,
  /** At or above this many exits in one day the finding is red, not amber —
   *  the same line the dashboard card draws for its hero number. */
  dangerAt: 6,
} as const

/** First day `unmanned_post` is trustworthy: the nightly sweep took over on
 *  2026-07-29. Everything earlier is BOTH missing days and inflated (see
 *  coverage note) — render it under the muted "unreliable era" band and never
 *  compare it to the swept era. */
export const UNMANNED_SWEEP_RELIABLE_FROM = '2026-07-29'

/** Only biometric import window ever run — the Operations tab's jump-to link. */
export const BIOMETRIC_WINDOW = { from: '2026-02-02', to: '2026-02-17' }
