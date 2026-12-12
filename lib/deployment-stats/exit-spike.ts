// lib/deployment-stats/exit-spike.ts
//
// O2 — the pure half of the exit-spike anomaly rule. Given the app-era daily
// exit counts, find the days that stand out against their own recent history.
//
// Client-safe: no supabase, no React. The anomaly rule
// (lib/dashboard/anomalies/rules/exit-spike.ts) does the I/O and turns these
// into AnomalyItems; everything judgemental lives here, under test.
//
// THREE THINGS THIS FILE REFUSES TO DO, all of them ways a spike detector
// quietly invents alarms on this dataset:
//
//   1. It never treats an absent day as zero. Before 2026-08-13 (the zero
//      floor of the weekly-import work) `compute_deployment_stats` only emits
//      the discipline block for days with at least one movement event — the
//      Jul 27 – Aug 12 2026 filing gap alone is a dozen such days. Filling
//      those with 0 would drag every baseline toward zero and make ordinary
//      days read as 10x spikes. FROM the floor on, a quiet day is written as a
//      real 0 (a zero row, not an absent one), so those days DO enter the
//      baseline: this file still only folds the rows it is given, which is
//      exactly the difference between "absent" and "zero". The baseline is
//      therefore the true calendar average from the floor on, which is lower
//      than the events-only mean it replaces — see EXIT_SPIKE.minBaselineDays.
//      A recent day can also read LOW for a while: exits count on the day
//      they happened and filings lag (resignations by a week on average;
//      sheet-dated exits arrive with the weekly roster import and can backdate
//      recent days), so the nightly rollup recomputes a trailing window and the
//      newest days fill in over time. Low-then-corrected is the safe direction
//      for a spike detector — it under-alarms, never over-alarms — and days
//      that no import has covered yet (`awaitingDays`) are labelled "may still
//      rise" rather than hidden. Every day is evaluated, but an awaiting day
//      never enters a BASELINE: exits only ARRIVE with the roster import, so its
//      stored count (often 0) is "not known yet", and a run of uncovered zeros
//      would drag the mean down and make an ordinary day read as a spike.
//   2. It never compares across eras. Callers pass app-era rows from
//      `reliableFrom` onward only. The sheet era counted the same words by a
//      different hand, and the ramp era is documented as not-yet-in-use.
//   3. It never trusts a thin baseline. Under `minBaselineDays` observed days
//      the day is skipped outright, not compared against a mean built from
//      three numbers.

import { EXIT_SPIKE } from './thresholds'

/** One observed day. `total` is the sum of the three exit routes. */
export type ExitDay = {
  day: string
  resigned: number
  dismissed: number
  awolPermanent: number
  total: number
}

export type ExitSpike = ExitDay & {
  /** Mean exits/day over the observed, import-covered trailing window before `day`. */
  baselineMean: number
  /** How many observed days that mean was built from. */
  baselineDays: number
  /** total / baselineMean, or null when the baseline mean is 0. */
  ratio: number | null
  /** True when no roster import has covered this day yet (ExitSpikeOpts.awaitingDays), so the next import
   *  can still add exits dated to it and the count may rise. */
  awaiting: boolean
}

export type ExitSpikeOpts = {
  multiplier?: number
  minExits?: number
  trailingDays?: number
  minBaselineDays?: number
  lookbackDays?: number
  /** Today in PHT. Days on/after this are not evaluated — today's rollup has
   *  not run yet, so a partial count would look like a collapse, not a day. */
  today: string
  /** Days no weekly roster import has covered yet (`deployment_stat_import_state.awaiting`). They are still
   *  evaluated and a flagged one is marked `awaiting` ("may still rise"), but they are left out of every
   *  trailing baseline (an uncovered 0 is unknown, not a quiet day). Omit when the import state is unknown or the
   *  migration is not applied yet: nothing is marked or excluded. */
  awaitingDays?: Iterable<string>
}

/** Days between two 'YYYY-MM-DD' strings, noon-UTC anchored per the repo's
 *  PHT date invariant. */
function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000,
  )
}

/**
 * Fold long stat rows into one observed day per calendar day.
 *
 * A day is OBSERVED when at least one of the three exit metrics has a row for
 * it; a metric missing from an observed day contributes 0, because the three
 * are written together by the same block of `compute_deployment_stats` (all
 * 81 app-era days carry all three, zeros included — verified 2026-08-18). A
 * day with no rows at all simply does not appear.
 */
export function toExitDays(
  rows: Array<{ day: string; metric_key: string; dim: string; value: number }>,
): ExitDay[] {
  const byDay = new Map<string, ExitDay>()
  for (const r of rows) {
    // Classify BEFORE creating the day's entry: a row that is not one of the
    // three exit routes (a `desirable` split, a 1st notice) must not make its
    // day count as "observed with zero exits" — that would quietly deflate
    // every baseline it falls into.
    let field: 'resigned' | 'dismissed' | 'awolPermanent'
    if (r.metric_key === 'resigned' && r.dim === 'total') field = 'resigned'
    else if (r.metric_key === 'dismissed' && r.dim === 'total') field = 'dismissed'
    else if (r.metric_key === 'awol_notice' && r.dim === '4th') field = 'awolPermanent'
    else continue

    let d = byDay.get(r.day)
    if (!d) {
      d = { day: r.day, resigned: 0, dismissed: 0, awolPermanent: 0, total: 0 }
      byDay.set(r.day, d)
    }
    d[field] += r.value
    d.total += r.value
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
}

/**
 * The days in the lookback window whose exit count spikes against their own
 * trailing baseline. Worst ratio first, then most exits, then newest — a
 * stable order, so the card does not reshuffle between renders.
 */
export function detectExitSpikes(days: ExitDay[], opts: ExitSpikeOpts): ExitSpike[] {
  const multiplier = opts.multiplier ?? EXIT_SPIKE.multiplier
  const minExits = opts.minExits ?? EXIT_SPIKE.minExits
  const trailingDays = opts.trailingDays ?? EXIT_SPIKE.trailingDays
  const minBaselineDays = opts.minBaselineDays ?? EXIT_SPIKE.minBaselineDays
  const lookbackDays = opts.lookbackDays ?? EXIT_SPIKE.lookbackDays

  const awaitingDays = new Set(opts.awaitingDays ?? [])
  const sorted = [...days].sort((a, b) => a.day.localeCompare(b.day))
  const out: ExitSpike[] = []

  for (let i = 0; i < sorted.length; i++) {
    const d = sorted[i]
    // Today (and anything later) is excluded: the nightly rollup writes the
    // previous day, so today's row is either absent or half-formed.
    if (d.day >= opts.today) continue
    const age = daysBetween(d.day, opts.today)
    if (age > lookbackDays) continue

    const baseline: number[] = []
    for (let j = i - 1; j >= 0; j--) {
      const prev = sorted[j]
      if (daysBetween(prev.day, d.day) > trailingDays) break
      if (awaitingDays.has(prev.day)) continue // unknown, not a quiet day
      baseline.push(prev.total)
    }
    if (baseline.length < minBaselineDays) continue

    const mean = baseline.reduce((a, b) => a + b, 0) / baseline.length
    if (d.total < minExits) continue
    if (d.total < multiplier * mean) continue

    out.push({
      ...d,
      baselineMean: Math.round(mean * 100) / 100,
      baselineDays: baseline.length,
      ratio: mean > 0 ? Math.round((d.total / mean) * 100) / 100 : null,
      awaiting: awaitingDays.has(d.day),
    })
  }

  return out.sort(
    (a, b) =>
      (b.ratio ?? Infinity) - (a.ratio ?? Infinity) ||
      b.total - a.total ||
      b.day.localeCompare(a.day),
  )
}

/** Appended to a flagged day no roster import has covered yet. */
export const EXIT_SPIKE_AWAITING_NOTE = 'may still rise — the next roster import can add exits dated this day'

/** The one-line reason a day was flagged, for the anomaly item's subText. */
export function describeSpike(s: ExitSpike): string {
  const ratio = s.ratio === null ? 'against a flat baseline of 0' : `${s.ratio.toFixed(1)}x the 30-day average`
  const parts = [
    s.resigned > 0 ? `${s.resigned} resigned` : null,
    s.dismissed > 0 ? `${s.dismissed} dismissed` : null,
    s.awolPermanent > 0 ? `${s.awolPermanent} AWOL permanent` : null,
  ].filter(Boolean)
  const text = `${s.total} exits — ${ratio} of ${s.baselineMean} (${s.baselineDays} observed days) · ${parts.join(', ')}`
  return s.awaiting ? `${text} · ${EXIT_SPIKE_AWAITING_NOTE}` : text
}
