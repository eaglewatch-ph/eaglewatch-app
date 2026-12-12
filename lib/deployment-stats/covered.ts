// lib/deployment-stats/covered.ts
//
// Headline numbers that stay honest about days no roster import has covered yet (stats-correctness
// plan, PR β, D1). Pure and client-safe; nothing here reads the clock.
//
// Why: the import-fed metrics (exits, movements in/out ...) only ARRIVE with the weekly roster
// import. Until it has run, a day's stored 0 means "not known yet", yet a plain `sumKpiStat` prints
// it as a real 0. These helpers sum COVERED days only, say how many days they left out, and keep the
// awaiting days' stored values apart as a lower bound ("+k so far"). A day with no import-state row
// is NOT awaiting (the existing rule, chart-data.ts awaitingDaySet).
//
// Stock metrics (guard_balance, relievers ...) are never import-fed, so they are never awaiting and
// pass through unchanged.
import { addDaysPHT, eachDayPHT } from '@/lib/datetime/pht'
import { sumKpiStat, sumStats, type StatValue } from './chart-data'
import { formatDayMonth } from './import-explain'
import { formatStatValue } from './format'
import type { StatRow } from './types'

/** Metrics the weekly roster import spreads or files (compute_deployment_stats writes an `estimated` share for
 *  them, and the days before the next import can still change them). Snapshots (guard_balance), the nightly
 *  sweep (unmanned_post, beyond_12h), the lacking-relievers figure, the IDOF ledger and the document history
 *  are not import-fed, so their numbers and months are never "awaiting". `under_investigation` is import-fed in compute
 *  (the roster import files it as one of its 13 out-statuses and spreads its share over the window) but no headline reads
 *  it, so it is not listed here; the Daily Report PDF blanks it through DAILY_REPORT_AWAITING_METRICS.
 *  `status_change_unfiled` is NOT import-fed: it counts employees_status_audit rows on the day they were recorded (real
 *  counts that never wait for an import, no `estimated` share), so it is in neither set. */
export const IMPORT_FED_METRICS: ReadonlySet<string> = new Set([
  'awol_notice',
  'backout',
  'dismissed',
  'movement_in',
  'movement_out',
  'resigned',
  'suspension',
])

/** What the Daily Report PDF prints as "—" on a day still awaiting the import: the import-fed metrics plus
 *  `under_investigation`, whose stored value on such a day is only the live-filed part (the import's spread share is
 *  not in yet). Kept apart from IMPORT_FED_METRICS so the headlines and the KPI tab are unchanged. */
export const DAILY_REPORT_AWAITING_METRICS: ReadonlySet<string> = new Set([...IMPORT_FED_METRICS, 'under_investigation'])

export type CoveredStat = (StatValue & { value: number }) | null

export type CoveredSum = {
  /** The sum over covered days only; null when no covered day has a row (renders "—", never 0). */
  stat: CoveredStat
  /** Days of [from, to] the import has covered (all of them for a stock metric). */
  coveredDays: number
  /** Days of [from, to] still awaiting an import (always 0 for a stock metric). */
  awaitingDays: number
  /** Days in [from, to]. */
  totalDays: number
  /** The last covered day of [from, to], or null when none is covered. */
  coveredThrough: string | null
  /** The awaiting days' stored values, summed: a lower bound for a metric that only grows (exits). Null when
   *  no awaiting day has a row. */
  awaitingPartial: CoveredStat
}

type DayCounts = Pick<CoveredSum, 'coveredDays' | 'awaitingDays' | 'totalDays' | 'coveredThrough'>

function dayCounts(from: string, to: string, awaiting: ReadonlySet<string>, importFed: boolean): DayCounts {
  const days = eachDayPHT(from, to)
  let awaitingDays = 0
  let coveredThrough: string | null = null
  for (const d of days) {
    if (importFed && awaiting.has(d)) awaitingDays += 1
    else coveredThrough = d
  }
  return { coveredDays: days.length - awaitingDays, awaitingDays, totalDays: days.length, coveredThrough }
}

function onlyDays(rows: StatRow[], metricKey: string, keep: (day: string) => boolean): StatRow[] {
  return rows.filter((r) => r.metric_key === metricKey && keep(r.day))
}

/** `sumKpiStat` over covered days only (see the module header). For a stock metric, or when nothing in
 *  [from, to] awaits, `stat` is exactly `sumKpiStat(rows, metricKey, dim, from, to)`. */
export function sumKpiCovered(
  rows: StatRow[], metricKey: string, dim: string, from: string, to: string, awaiting: ReadonlySet<string>,
): CoveredSum {
  const importFed = IMPORT_FED_METRICS.has(metricKey)
  const counts = dayCounts(from, to, awaiting, importFed)
  if (!importFed || counts.awaitingDays === 0) {
    return { stat: sumKpiStat(rows, metricKey, dim, from, to), ...counts, awaitingPartial: null }
  }
  const stat =
    counts.coveredDays === 0
      ? null
      : sumKpiStat(onlyDays(rows, metricKey, (d) => !awaiting.has(d)), metricKey, dim, from, to)
  const awaitingPartial = sumKpiStat(onlyDays(rows, metricKey, (d) => awaiting.has(d)), metricKey, dim, from, to)
  return { stat, ...counts, awaitingPartial }
}

/** The last day of the contiguous covered run that starts at `from` (every day up to it is covered), or null when
 *  `from` itself awaits. "Covered through D" may only claim THIS day: a later covered day behind an awaiting gap
 *  does not make the days before it covered. All days covered gives `to`. */
export function coveredPrefixThrough(from: string, to: string, awaiting: ReadonlySet<string>): string | null {
  let last: string | null = null
  for (const d of eachDayPHT(from, to)) {
    if (awaiting.has(d)) break
    last = d
  }
  return last
}

/** `sumKpiCovered` for a metric list such as the exit triple (`EXIT_METRICS`): the three routes' covered sums added up (null only
 *  when none of them has a covered row), and their awaiting-day values added up as the lower bound. */
export function sumStatsCovered(
  rows: StatRow[], metrics: ReadonlyArray<{ metricKey: string; dim: string }>,
  from: string, to: string, awaiting: ReadonlySet<string>,
): CoveredSum {
  const parts = metrics.map((m) => sumKpiCovered(rows, m.metricKey, m.dim, from, to, awaiting))
  const counts = dayCounts(from, to, awaiting, metrics.some((m) => IMPORT_FED_METRICS.has(m.metricKey)))
  return {
    stat: sumStats(parts.map((p) => p.stat)) as CoveredStat,
    ...counts,
    awaitingPartial: sumStats(parts.map((p) => p.awaitingPartial)) as CoveredStat,
  }
}

/** "Through 3 Nov · 2 days awaiting import" (the Net movement tile note); null when nothing awaits. */
export function coveredNote(c: Pick<CoveredSum, 'awaitingDays' | 'coveredThrough'>): string | null {
  if (c.awaitingDays === 0) return null
  const days = `${c.awaitingDays} day${c.awaitingDays === 1 ? '' : 's'} awaiting import`
  return c.coveredThrough ? `Through ${formatDayMonth(c.coveredThrough)} · ${days}` : `No day covered yet · ${days}`
}

/** "+3 so far in 2 awaiting days" (exits tile / card); null when no awaiting day has a stored value. */
export function awaitingPartialNote(c: Pick<CoveredSum, 'awaitingDays' | 'awaitingPartial'>): string | null {
  const k = c.awaitingPartial?.value
  if (c.awaitingDays === 0 || k === undefined || k === 0) return null
  const shown = formatStatValue(k, { hasEstimate: c.awaitingPartial?.hasEstimate })
  return `+${shown} so far in ${c.awaitingDays} awaiting day${c.awaitingDays === 1 ? '' : 's'}`
}

/** A daily series starting at `from` with the awaiting days blanked to null: a sparkline gap, not a drawn 0
 *  (absent ≠ zero). Pass only import-fed series. */
export function gapAwaitingDays<T>(values: Array<T | null>, from: string, awaiting: ReadonlySet<string>): Array<T | null> {
  if (awaiting.size === 0) return values
  return values.map((v, i) => (awaiting.has(addDaysPHT(from, i)) ? null : v))
}

// ── Like-for-like trends ───────────────────────────────────────────────────────────────────────────────

export type PairedDays = {
  /** The current period's covered days whose previous-period twin is also covered, ascending. */
  current: string[]
  /** Their twins in the previous period, same order. */
  previous: string[]
  /** Pairs found (N). */
  matchedDays: number
  /** Days in the current period (M). */
  totalDays: number
  /** "(4 matched covered days of 5)" when N < M, else "" (a fully covered pair of periods is unchanged). */
  suffix: string
}

/** Offsets of the current period whose day AND previous-period twin are both covered. Not "the first N":
 *  awaiting days may form internal gaps. Zero pairs means no trend can be drawn. */
export function pairedCoveredDays(
  range: { from: string; to: string; prevFrom: string; prevTo: string }, awaiting: ReadonlySet<string>,
): PairedDays {
  const cur = eachDayPHT(range.from, range.to)
  const prev = eachDayPHT(range.prevFrom, range.prevTo)
  const current: string[] = []
  const previous: string[] = []
  for (let i = 0; i < cur.length && i < prev.length; i++) {
    if (awaiting.has(cur[i]) || awaiting.has(prev[i])) continue
    current.push(cur[i])
    previous.push(prev[i])
  }
  const matchedDays = current.length
  const suffix = matchedDays < cur.length ? `(${matchedDays} matched covered days of ${cur.length})` : ''
  return { current, previous, matchedDays, totalDays: cur.length, suffix }
}

/** `sumKpiStat` over an explicit set of days (a paired-trend side). Null for an empty set or no rows. */
export function sumKpiOnDays(rows: StatRow[], metricKey: string, dim: string, days: string[]): CoveredStat {
  if (days.length === 0) return null
  const set = new Set(days)
  return sumKpiStat(
    rows.filter((r) => r.metric_key === metricKey && set.has(r.day)),
    metricKey, dim, days[0], days[days.length - 1],
  )
}
