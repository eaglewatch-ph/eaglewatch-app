// lib/deployment-stats/dashboard-card.ts
//
// The numbers behind the admin dashboard's "Deployment statistics" card
// (components/dashboard/cards/DeploymentStatsCard.tsx), shaped and formatted in
// one pure place so they follow the same rules as the statistics page (F4,
// weekly-import work): a sum that includes weekly-import estimates prints as
// "≈6.8" (formatStatValue, D8), an exact one prints exactly as it always did
// ('plain' style, so "3", never "3.00"), and an absent range reads "—".
//
// Exits are never import-spread, so the hero and the exits sparkline are exact
// in practice; they still go through the same estimate-aware helpers so a
// future spread exit could not slip a bare fraction onto the card. Movements
// in/out DO carry estimates (the import's out-status changes, and the returns
// it could not file, are spread over the days since the previous import; the
// returns it filed are exact movements).
//
// Awaiting days (stats-correctness plan, PR β): exits and movements only ARRIVE with the roster import, so a day
// no import has covered yet is unknown, not 0. The hero number stays short ("—" or the stored n) and a small
// caption under it says "awaiting import" / "so far", the 14-day sums are
// over covered days only ("through D Mon"), and the sparkline leaves those days as gaps. With no import state
// (old schema, or nothing awaiting) every output is exactly what it was.
//
// The card's 14 days END YESTERDAY (D9): today is not finished, so its movements and exits
// read low and would drag the sums and the sparkline's last point down. See deploymentCardWindow.

import { addDaysPHT, eachDayPHT } from '@/lib/datetime/pht'
import type { ImportStateRow, StatRow } from './types'
import { awaitingDaySet, sparklineStat, sumKpiStat, sumSparklineStats, sumStats } from './chart-data'
import { awaitingPartialNote, coveredPrefixThrough, sumKpiCovered, sumStatsCovered } from './covered'
import { formatStatValue } from './format'
import { formatDayMonth } from './import-explain'
import { EXIT_METRICS } from './thresholds'

/** Days the card sums and draws. */
export const DEPLOYMENT_CARD_WINDOW_DAYS = 14

/** The card's window: the 14 finished days ending yesterday (PHT). `today` must be the server's PHT
 *  date (getRequestTodayPHT), never the clock — it only decides which day is "yesterday". */
export function deploymentCardWindow(today: string): { from: string; to: string; yesterday: string } {
  const yesterday = addDaysPHT(today, -1)
  return { from: addDaysPHT(yesterday, -(DEPLOYMENT_CARD_WINDOW_DAYS - 1)), to: yesterday, yesterday }
}

export type DeploymentStatsCardModel = {
  /** Exits yesterday as text, number-only (it sits in the card's big, fixed-width slot): "—" when none of the
   *  three routes has a row, "≈…" when an estimate contributes. While yesterday is uncovered it is the stored
   *  value when that is above 0, else "—" (0 / nothing stored is a claim we cannot make); heroCaption says which. */
  heroText: string
  /** Small text under the hero number: "so far" while yesterday awaits its import and a value is stored,
   *  "awaiting import" while it awaits and nothing is stored; null once yesterday is covered. */
  heroCaption: string | null
  /** From the exact numeric value (warn >= 3, danger >= 6; mirrors the 'deployment-stats' CardDef). A "so far"
   *  value is a true lower bound (exits only grow once the import arrives), so it can fire; "awaiting import" is ok. */
  severity: 'ok' | 'warn' | 'danger'
  /** The card subtitle: the thresholds, plus "covered through D Mon" when any of the 14 days awaits an import. */
  subtitle: string
  /** Daily exits over [from, yesterday]; null = no row that day, or the day awaits an import (a gap, not a zero). */
  exitsSpark: Array<number | null>
  /** "+k so far in N awaiting days" (exits stored on days still awaiting the import); null when there are none. */
  exitsAwaitingNote: string | null
  /** Movements in / out over the COVERED days of [from, yesterday] as text. */
  inText: string
  outText: string
  /** What the in/out sums cover: "14 days to yesterday", or "12 of 14 days · through 17 Oct" when some await. */
  windowText: string
  /** True when any figure on the card is an import estimate (so the card says so). */
  hasEstimate: boolean
}

/** Wording shown (and used as the tooltip) when any figure on the card is ≈. */
export const DEPLOYMENT_CARD_ESTIMATE_NOTE = '≈ estimated from the roster import'

/** The card subtitle's fixed part. */
export const DEPLOYMENT_CARD_SUBTITLE = 'Exits yesterday — ≥3 amber, ≥6 red'

/** Hero captions (the small line under the hero number) while yesterday awaits its import. */
export const DEPLOYMENT_CARD_HERO_CAPTION_SO_FAR = 'so far'
export const DEPLOYMENT_CARD_HERO_CAPTION_AWAITING = 'awaiting import'

const severityOf = (n: number | null): DeploymentStatsCardModel['severity'] =>
  n == null ? 'ok' : n >= 6 ? 'danger' : n >= 3 ? 'warn' : 'ok'

export function buildDeploymentStatsCardModel(
  rows: StatRow[],
  range: { from: string; yesterday: string },
  importState: ImportStateRow[] = [],
): DeploymentStatsCardModel {
  const { from, yesterday } = range
  const awaiting = awaitingDaySet(importState)

  // Hero: exits yesterday. The three routes come from EXIT_METRICS, the one list the Overview tile, the Daily
  // Report row and the exit-spike anomaly rule also read. "absent ≠ zero" — null ('—') only when every one of the
  // three has no row for yesterday, not when any single one is legitimately silent.
  const hero = sumStats(EXIT_METRICS.map((m) => sumKpiStat(rows, m.metricKey, m.dim, yesterday, yesterday)))
  const heroValue = hero?.value ?? null
  const yesterdayAwaits = awaiting.has(yesterday)
  // Awaiting yesterday: what is stored is only what has arrived so far. 0 / nothing is a claim we cannot make.
  const stored = !!heroValue
  const heroText =
    yesterdayAwaits && !stored ? '—' : formatStatValue(heroValue, { hasEstimate: hero?.hasEstimate, style: 'plain' })
  const heroCaption = !yesterdayAwaits
    ? null
    : stored
      ? DEPLOYMENT_CARD_HERO_CAPTION_SO_FAR
      : DEPLOYMENT_CARD_HERO_CAPTION_AWAITING
  const severity = severityOf(heroValue)

  // Body: 14-day daily exits sparkline ending yesterday (null-preserving — a day with no rows in any of the three
  // metrics stays a gap, not a fake zero; an awaiting day is a gap too). `reliableFrom` is deliberately omitted: the
  // rolling 14-day window never reaches before 2026-05-28, so no ramp-era rows can blend in. Revisit if the window widens.
  const days = eachDayPHT(from, yesterday)
  const spark = sumSparklineStats(EXIT_METRICS.map((m) => sparklineStat(rows, m.metricKey, m.dim, from, yesterday)))
    .map((p, i) => (awaiting.has(days[i]) ? { value: null, estimated: 0, hasEstimate: false } : p))

  const exits = sumStatsCovered(rows, EXIT_METRICS, from, yesterday, awaiting)
  const inCovered = sumKpiCovered(rows, 'movement_in', 'total', from, yesterday, awaiting)
  const outCovered = sumKpiCovered(rows, 'movement_out', 'total', from, yesterday, awaiting)
  const inStat = inCovered.stat
  const outStat = outCovered.stat

  // "Covered through" claims only the contiguous covered run from the first day: a covered day behind an awaiting
  // gap does not cover the days before it, so a gap is named ("N days awaiting import") instead.
  const prefix = coveredPrefixThrough(from, yesterday, awaiting)
  const awaitingNote = `${exits.awaitingDays} day${exits.awaitingDays === 1 ? '' : 's'} awaiting import`
  const subtitle =
    exits.awaitingDays === 0
      ? DEPLOYMENT_CARD_SUBTITLE
      : !prefix
        // No covered run from the first day: say "none" only when truly none; otherwise just count the gaps.
        ? exits.coveredDays === 0
          ? `${DEPLOYMENT_CARD_SUBTITLE} · no day covered yet`
          : `${DEPLOYMENT_CARD_SUBTITLE} · ${awaitingNote}`
        : prefix === exits.coveredThrough
          ? `${DEPLOYMENT_CARD_SUBTITLE} · covered through ${formatDayMonth(prefix)}`
          : `${DEPLOYMENT_CARD_SUBTITLE} · covered through ${formatDayMonth(prefix)}, ${awaitingNote}`
  // What the in/out sums actually cover: the covered days only, never the whole 14.
  const windowText =
    inCovered.awaitingDays === 0
      ? `${DEPLOYMENT_CARD_WINDOW_DAYS} days to yesterday`
      : inCovered.coveredThrough
        ? `${inCovered.coveredDays} of ${inCovered.totalDays} days · through ${formatDayMonth(inCovered.coveredThrough)}`
        : `0 of ${inCovered.totalDays} days covered`

  return {
    heroText,
    heroCaption,
    severity,
    subtitle,
    exitsSpark: spark.map((p) => p.value),
    exitsAwaitingNote: awaitingPartialNote(exits),
    inText: formatStatValue(inStat?.value, { hasEstimate: inStat?.hasEstimate, style: 'plain' }),
    outText: formatStatValue(outStat?.value, { hasEstimate: outStat?.hasEstimate, style: 'plain' }),
    windowText,
    hasEstimate: !!(hero?.hasEstimate || inStat?.hasEstimate || outStat?.hasEstimate || spark.some((p) => p.hasEstimate)),
  }
}
