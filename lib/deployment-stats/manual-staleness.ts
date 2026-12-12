// lib/deployment-stats/manual-staleness.ts
//
// Which manual metrics are falling behind. Pure + client-safe; the I/O lives
// in load.ts:loadManualCoverage (one SELECT on v_deployment_stat_coverage —
// max day per metric × source).
//
// "Ever maintained" is a DATA fact, not registry prose: a metric counts as
// maintained when any sheet or manual row has ever existed for it. HR rows
// were sheet-encoded Jan–Apr, so they count — and correctly nag until someone
// resumes them in Manual Entry. accessibility_category / hr_backout have zero
// rows anywhere → they never nag (their pills and gray cells still show).

import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'
import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { MANUAL_SECTIONS } from './manual'
import type { StatSource } from './types'

/** Manual metrics with no entry in this many days count as stale — shared by
 *  the Daily Report nudge and the dashboard card line. */
export const MANUAL_STALE_DAYS = 7

export type ManualCoverageRow = {
  metric_key: string
  source: StatSource
  max_day: string | null
}

export type ManualFreshness = {
  metricKey: string
  label: string
  latestManualDay: string | null
  everFilled: boolean
  /** Latest day a manual OR sheet row carries (a tie reads as manual); null when neither does. App rows never
   *  count — the same "ever maintained" fact `everFilled` uses. */
  latestDay: string | null
  /** Which source `latestDay` came from; null exactly when `latestDay` is. */
  latestSource: 'manual' | 'sheet' | null
}

export function manualFreshness(rows: ManualCoverageRow[]): ManualFreshness[] {
  const latestManual = new Map<string, string | null>()
  const latestSheet = new Map<string, string>()
  const filled = new Set<string>()
  for (const r of rows) {
    if (r.source === 'manual') latestManual.set(r.metric_key, r.max_day)
    if (r.source === 'sheet' && r.max_day) {
      const prev = latestSheet.get(r.metric_key)
      if (!prev || r.max_day > prev) latestSheet.set(r.metric_key, r.max_day)
    }
    if ((r.source === 'manual' || r.source === 'sheet') && r.max_day) filled.add(r.metric_key)
  }
  const out: ManualFreshness[] = []
  for (const section of MANUAL_SECTIONS) {
    for (const m of section.metrics) {
      const manualDay = latestManual.get(m.key) ?? null
      const sheetDay = latestSheet.get(m.key) ?? null
      const fromManual = manualDay !== null && (sheetDay === null || manualDay >= sheetDay)
      out.push({
        metricKey: m.key,
        label: m.label,
        latestManualDay: manualDay,
        everFilled: filled.has(m.key),
        latestDay: fromManual ? manualDay : sheetDay,
        latestSource: fromManual ? 'manual' : sheetDay !== null ? 'sheet' : null,
      })
    }
  }
  return out
}

/** The nudge list: maintained-but-quiet manual metrics. Strictly older than
 *  the cutoff — an entry exactly `staleDays` ago is still fresh. */
export function staleManualMetrics(
  freshness: ManualFreshness[],
  today: string,
  staleDays = MANUAL_STALE_DAYS,
): ManualFreshness[] {
  const cutoff = addDaysPHT(today, -staleDays)
  return freshness.filter(
    (f) => f.everFilled && (f.latestManualDay === null || f.latestManualDay < cutoff),
  )
}

/** "1 Sep": the day-first short date the app uses everywhere (dayMonthPht), from a stored YYYY-MM-DD. */
function shortDay(day: string): string {
  return dayMonthPht(`${day}T12:00:00Z`) ?? day
}

function daysAgoText(n: number): string {
  return n === 0 ? 'today' : n === 1 ? '1 day ago' : `${n} days ago`
}

/**
 * The one wording for "how fresh is this manual metric", shared by Manual Entry and the Daily Report:
 *   "Last entry 1 Sep (64 days ago)"                      a Manual Entry exists (the gap is in whole PHT days)
 *   "No Manual Entry yet — last sheet value 30 Apr"      only the encoded sheet ever carried it
 *   "Never filled"                                         neither did
 * Pure; `today` comes from the server (no clock read), and a day after `today` never reads as a negative gap.
 */
export function freshnessText(
  f: Pick<ManualFreshness, 'latestManualDay' | 'latestDay' | 'latestSource'>,
  today: string,
): string {
  if (f.latestManualDay) {
    const n = Math.max(0, diffDaysPHT(f.latestManualDay, today))
    return `Last entry ${shortDay(f.latestManualDay)} (${daysAgoText(n)})`
  }
  if (f.latestSource === 'sheet' && f.latestDay) {
    return `No Manual Entry yet — last sheet value ${shortDay(f.latestDay)}`
  }
  return 'Never filled'
}

/** A section header's summary of its stale metrics, so one fresh sibling never hides a stale one:
 *  "2 of 4 metrics have no entry in 7+ days". null when none is stale. */
export function staleSectionSummary(
  staleCount: number,
  metricCount: number,
  staleDays = MANUAL_STALE_DAYS,
): string | null {
  if (staleCount <= 0) return null
  if (metricCount <= 1) return `No entry in ${staleDays}+ days`
  return `${staleCount} of ${metricCount} metrics ${staleCount === 1 ? 'has' : 'have'} no entry in ${staleDays}+ days`
}
