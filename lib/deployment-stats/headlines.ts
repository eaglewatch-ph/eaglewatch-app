// lib/deployment-stats/headlines.ts
//
// The headline numbers of the Deployment Statistics Overview, built once so the Overview tiles, the weekly
// digest email and the monthly PDF cannot disagree (PR 5a). Moved out of OverviewTab.tsx: the computations are
// the tiles' own, with two deliberate additions (the "Through D" note claims only the contiguous covered
// prefix; every line carries a printed previous-period value). Pure and client-safe; nothing here reads the clock.
//
// Absent ≠ zero: an import-fed sum over a period with no covered day is null ("—"), never 0. A sum is taken
// first and rounded once, through `formatStatValue` (daily values are never rounded before adding).
import { eachDayPHT } from '@/lib/datetime/pht'
import { awaitingDaySet, latestKpi, sumStats, type StatValue } from './chart-data'
import {
  awaitingPartialNote, coveredNote, coveredPrefixThrough, pairedCoveredDays, sumKpiCovered, sumKpiOnDays, sumStatsCovered,
} from './covered'
import { formatStatValue } from './format'
import { diffStat, idofTrend, tileTrend, type TileTrend } from './tab-charts'
import { EXIT_METRICS } from './thresholds'
import type { ImportStateRow, StatRow } from './types'

export type PeriodPair = { from: string; to: string; prevFrom: string; prevTo: string }

export type HeadlineKey =
  | 'active_workforce' | 'idof' | 'net_movement' | 'movement_in' | 'movement_out'
  | 'temporary_out' | 'lacking_relievers' | 'exits' | 'loans_started' | 'loans_returned'

export type StatHeadline = {
  key: HeadlineKey
  /** The Overview tile label; 'Movements in' / 'Movements out' for the two extra lines. */
  label: string
  /** Exactly the text the tile prints (formatStatValue for sums, the raw value for stock lines). */
  valueText: string
  /** The unrounded number behind valueText (null = "—"). */
  value: number | null
  hasEstimate: boolean
  /** Import-fed sums: the previous period summed over the PAIRED days, the very days the trend compares (like with
   *  like, so "≈3 | 5 | −40%" compares matched days). That is the whole previous period only when the periods match
   *  day for day; a longer previous period is cut to the days that have a twin (see `prevTruncated`). Stock lines:
   *  the previous period's latest value. "—" when absent. */
  prevText: string
  /** `tileTrend(...)` as the tile computes it, with the paired suffix. */
  trend: TileTrend | undefined
  /** coveredNote / awaitingPartialNote. "Through D" is the contiguous covered prefix (`coveredPrefixThrough`), so it
   *  never claims coverage across an awaiting gap. */
  note: string | null
  importFed: boolean
  /** 0 for stock lines. */
  awaitingDays: number
  /** Stock lines: the day `latestKpi` took the value from; null for sums. */
  asOfDay: string | null
}

export type StatHeadlines = {
  /** Fixed order: the six tiles, then movement_in, movement_out, loans_started, loans_returned. */
  items: StatHeadline[]
  /** `coveredPrefixThrough(from, to, awaiting)`: "covered through" may only claim this day. */
  coveredThrough: string | null
  /** Import-fed days of [from, to] still awaiting. */
  awaitingDays: number
  /** awaitingDays > 0. */
  provisional: boolean
  /** `pairedCoveredDays(...).suffix`. */
  pairedSuffix: string
  /** "(first 10 of 31 days of the previous period)" when the previous period is longer than the current one, so
   *  the printed previous values and the trends cover only its first days; "" when no day of it was cut. */
  prevTruncated: string
}

const exact = (n: number | null): StatValue | null => (n === null ? null : { value: n, estimated: 0, hasEstimate: false })
const sumText = (s: StatValue | null): string => formatStatValue(s?.value ?? null, { hasEstimate: s?.hasEstimate })

type StockPick = { day: string; value: number } | null

export function buildStatHeadlines(rows: StatRow[], period: PeriodPair, importState: ImportStateRow[]): StatHeadlines {
  const { from, to, prevFrom, prevTo } = period
  const awaiting = awaitingDaySet(importState)
  const paired = pairedCoveredDays(period, awaiting)
  const prevDayCount = eachDayPHT(prevFrom, prevTo).length

  // Stock lines: the latest value inside each window (never awaiting).
  const stockLine = (metricKey: string, dim: string) => ({
    cur: latestKpi(rows, metricKey, dim, from, to),
    prev: latestKpi(rows, metricKey, dim, prevFrom, prevTo),
  })
  const stockItem = (
    key: HeadlineKey, label: string, cur: StockPick, prev: StockPick, trend: TileTrend | undefined,
  ): StatHeadline => ({
    key, label, valueText: cur ? String(cur.value) : '—', value: cur?.value ?? null, hasEstimate: false,
    prevText: prev ? String(prev.value) : '—', trend, note: null, importFed: false, awaitingDays: 0, asOfDay: cur?.day ?? null,
  })
  const pairText = (a: StockPick, b: StockPick): string => (a || b ? `${a?.value ?? '—'} / ${b?.value ?? '—'}` : '—')

  const workforce = stockLine('guard_balance', 'active_workforce')
  const deployed = stockLine('guard_balance', 'idof_deployed')
  const authorized = stockLine('guard_balance', 'idof_authorized')
  const idofGap = deployed.cur && authorized.cur ? authorized.cur.value - deployed.cur.value : null
  const tempOut = stockLine('temporary_out', 'total')
  const relievers = stockLine('lacking_relievers_4_1', 'total')
  const relievers61 = stockLine('lacking_relievers_6_1', 'total')

  // Import-fed sums: covered days only (a day no import has covered yet is unknown, not 0), with the estimate kept
  // so the line can print ≈. The trend compares the same matched covered days of both periods.
  const prefix = coveredPrefixThrough(from, to, awaiting)
  const inCovered = sumKpiCovered(rows, 'movement_in', 'total', from, to, awaiting)
  const outCovered = sumKpiCovered(rows, 'movement_out', 'total', from, to, awaiting)
  const exitsCovered = sumStatsCovered(rows, EXIT_METRICS, from, to, awaiting)
  const note = (awaitingDays: number) => coveredNote({ awaitingDays, coveredThrough: prefix })

  const onDays = (metricKey: string, dim: string, days: string[]) => sumKpiOnDays(rows, metricKey, dim, days)
  const inPaired = { cur: onDays('movement_in', 'total', paired.current), prev: onDays('movement_in', 'total', paired.previous) }
  const outPaired = { cur: onDays('movement_out', 'total', paired.current), prev: onDays('movement_out', 'total', paired.previous) }
  const exitsOnDays = (days: string[]) => sumStats(EXIT_METRICS.map((m) => onDays(m.metricKey, m.dim, days)))
  const exitsPaired = { cur: exitsOnDays(paired.current), prev: exitsOnDays(paired.previous) }

  // The previous period as printed beside the value is summed over the SAME paired days as the trend. When the
  // periods match day for day those are all of the previous period; otherwise (an awaiting gap, or a longer previous
  // period such as a month to date against a full month) it is a like-for-like part of it, and the report says so.
  const inPrev = inPaired.prev
  const outPrev = outPaired.prev
  const exitsPrev = exitsPaired.prev
  const netPrev = diffStat(inPrev, outPrev)

  const netMovement = diffStat(inCovered.stat, outCovered.stat)
  const netPaired = { cur: diffStat(inPaired.cur, outPaired.cur), prev: diffStat(inPaired.prev, outPaired.prev) }

  // Borrowed-guard loans (PR 4b): app-only figures counted from the loans themselves, so no import ever has to cover
  // a day first. Every day of [from, to] counts (no awaiting filter, no covered prefix); the previous period is cut to
  // the days that have a twin, so the printed previous value and the trend compare the same days. A key with no row in
  // the span is absent ("—"), never 0.
  const curDays = eachDayPHT(from, to)
  const matchedLoanDays = Math.min(curDays.length, prevDayCount)
  const loanSum = (metricKey: string, days: string[]): StatValue | null => {
    const set = new Set(days)
    return sumStats(rows.filter((r) => r.metric_key === metricKey && r.dim === 'total' && set.has(r.day)).map((r) => exact(r.value)))
  }
  const loanItem = (key: 'loans_started' | 'loans_returned', label: string): StatHeadline => {
    const cur = loanSum(key, curDays)
    const prev = loanSum(key, eachDayPHT(prevFrom, prevTo).slice(0, matchedLoanDays))
    // Like with like: a current period longer than the previous one (March against February) trends on its first matched days.
    const trimmed = matchedLoanDays < curDays.length
    return {
      key, label, valueText: sumText(cur), value: cur?.value ?? null, hasEstimate: false, prevText: sumText(prev),
      trend: tileTrend(key, trimmed ? loanSum(key, curDays.slice(0, matchedLoanDays)) : cur, prev,
        trimmed ? `(${matchedLoanDays} matched days of ${curDays.length})` : undefined),
      note: null, importFed: false, awaitingDays: 0, asOfDay: null,
    }
  }

  const sumItem = (
    key: HeadlineKey, label: string, stat: StatValue | null, prev: StatValue | null,
    trend: TileTrend | undefined, noteText: string | null, awaitingDays: number,
  ): StatHeadline => ({
    key, label, valueText: sumText(stat), value: stat?.value ?? null, hasEstimate: stat?.hasEstimate ?? false,
    prevText: sumText(prev), trend, note: noteText, importFed: true, awaitingDays, asOfDay: null,
  })

  const items: StatHeadline[] = [
    stockItem('active_workforce', 'Active workforce', workforce.cur, workforce.prev,
      tileTrend('workforce', exact(workforce.cur?.value ?? null), exact(workforce.prev?.value ?? null))),
    {
      ...stockItem('idof', 'IDOF deployed / authorized', deployed.cur, deployed.prev, idofTrend(idofGap)),
      valueText: deployed.cur && authorized.cur ? `${deployed.cur.value} / ${authorized.cur.value}` : '—',
      prevText: deployed.prev && authorized.prev ? `${deployed.prev.value} / ${authorized.prev.value}` : '—',
    },
    sumItem('net_movement', 'Net movement', netMovement, netPrev,
      tileTrend('net', netPaired.cur, netPaired.prev, paired.suffix), note(inCovered.awaitingDays), inCovered.awaitingDays),
    stockItem('temporary_out', 'Temporary out', tempOut.cur, tempOut.prev,
      tileTrend('temporary_out', exact(tempOut.cur?.value ?? null), exact(tempOut.prev?.value ?? null))),
    {
      ...stockItem('lacking_relievers', 'Lacking relievers (4:1 / 6:1)', relievers.cur, relievers.prev,
        tileTrend('relievers', exact(relievers.cur?.value ?? null), exact(relievers.prev?.value ?? null))),
      valueText: pairText(relievers.cur, relievers61.cur),
      prevText: pairText(relievers.prev, relievers61.prev),
    },
    sumItem('exits', 'Exits this period', exitsCovered.stat, exitsPrev,
      tileTrend('exits', exitsPaired.cur, exitsPaired.prev, paired.suffix),
      awaitingPartialNote(exitsCovered) ?? note(exitsCovered.awaitingDays), exitsCovered.awaitingDays),
    sumItem('movement_in', 'Movements in', inCovered.stat, inPrev,
      tileTrend('movement_in', inPaired.cur, inPaired.prev, paired.suffix), note(inCovered.awaitingDays), inCovered.awaitingDays),
    sumItem('movement_out', 'Movements out', outCovered.stat, outPrev,
      tileTrend('movement_out', outPaired.cur, outPaired.prev, paired.suffix), note(outCovered.awaitingDays), outCovered.awaitingDays),
    loanItem('loans_started', 'Loans started'),
    loanItem('loans_returned', 'Loans returned'),
  ]

  return {
    items,
    coveredThrough: prefix,
    awaitingDays: inCovered.awaitingDays,
    provisional: inCovered.awaitingDays > 0,
    pairedSuffix: paired.suffix,
    prevTruncated: prevDayCount > paired.totalDays ? `(first ${paired.totalDays} of ${prevDayCount} days of the previous period)` : '',
  }
}
