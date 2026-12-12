// lib/dashboard/anomalies/rules/exit-spike.ts
//
// O2 — days where guards left the workforce far faster than they normally do.
//
// Exits are the three routes out counted everywhere else on this page
// (`EXIT_METRICS`): resigned, dismissed, and AWOL-permanent. A day is flagged
// when its count is both ≥ EXITS_WATCH_LEVEL in absolute terms and ≥ 3x the
// mean of its own trailing 30 observed days — the judgement itself lives in
// lib/deployment-stats/exit-spike.ts, under test.
//
// It reads `deployment_stat_daily` rather than recomputing from the movement
// records, so the anomaly and the Statistics page can never disagree about
// how many people left on a given day — and that day is the day the exit
// took effect, not the day it was encoded (v_deployment_stat_events).
//
// SCOPE — `source='app'` from the metrics' `reliableFrom` onward only. The
// sheet era is a different hand counting the same words, and the ramp era is
// documented as live-but-not-in-use. Mixing either into a baseline is how a
// detector starts inventing alarms.
//
// EVERY DAY IS EVALUATED (weekly-import work, F9), but an awaiting day never enters a
// baseline. A day no import has covered yet may still RISE (sheet-dated exits arrive
// with the import and backdate recent days), so a flagged day in
// `deployment_stat_import_state` with awaiting = true is labelled "may still
// rise", and its stored count (often 0) is left out of the trailing mean of the days
// after it (stats-correctness plan, PR β). On a database without that table
// (migration not applied yet) nothing is marked or excluded.
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import { addDaysPHT } from '@/lib/datetime/pht'
import { EXIT_METRICS, EXIT_SPIKE } from '@/lib/deployment-stats/thresholds'
import { coverageFor } from '@/lib/deployment-stats/coverage'
import { detectExitSpikes, describeSpike, toExitDays, EXIT_SPIKE_AWAITING_NOTE } from '@/lib/deployment-stats/exit-spike'
import { MISSING_TABLE_CODES, hasCode } from '@/lib/deployment-stats/schema-errors'

const KEY = 'exit-spike'
const LABEL = 'Days with a spike in exits'
const DRILL = '/dashboard/admin/anomalies/exit-spike'
const CLASSIFICATION = 'deployment' as const

/** The first day every exit metric can be read at face value — the latest of
 *  the three `reliableFrom`s, so no metric contributes ramp-era rows. */
export function exitsReliableFrom(): string {
  return EXIT_METRICS.map((m) => coverageFor(m.metricKey)?.reliableFrom)
    .filter((d): d is string => !!d)
    .sort()
    .at(-1) ?? '2026-05-28'
}

const addDays = addDaysPHT

function unavailable(): AnomalyResult {
  return {
    key: KEY, label: LABEL, classification: CLASSIFICATION,
    count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true,
  }
}

export const exitSpikeRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    // Enough history for the newest candidate's own trailing window: the
    // lookback plus the trailing window, plus a day of slack.
    const windowStart = addDays(today, -(EXIT_SPIKE.lookbackDays + EXIT_SPIKE.trailingDays + 1))
    const reliableFrom = exitsReliableFrom()
    const from = windowStart > reliableFrom ? windowStart : reliableFrom

    // The dim filter is a coarse pre-cut (it would also admit a hypothetical
    // `dismissed.4th`); `toExitDays` still matches exact (metric, dim) pairs.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('deployment_stat_daily')
      .select('day, metric_key, dim, value')
      .eq('source', 'app')
      .in('metric_key', EXIT_METRICS.map((m) => m.metricKey))
      .in('dim', [...new Set(EXIT_METRICS.map((m) => m.dim))])
      .gte('day', from)
      .lt('day', today)

    if (error) return unavailable()

    // PostgREST returns `numeric` as a string — coerce, or the fold below
    // concatenates instead of adding.
    const rows = ((data ?? []) as Array<{ day: string; metric_key: string; dim: string; value: string | number }>)
      .map((r) => ({ ...r, value: typeof r.value === 'string' ? Number(r.value) : r.value }))

    // Days awaiting a roster import (marker table written with the numbers; a missing table = old schema = no
    // markers). Any other failure is not silently dropped: the "may still rise" caveat is part of the finding.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: stateData, error: stateError } = await (supabase as any)
      .from('deployment_stat_import_state')
      .select('day')
      .eq('awaiting', true)
      .gte('day', from)
      .lt('day', today)
    if (stateError && !hasCode(stateError, MISSING_TABLE_CODES)) return unavailable()
    const awaitingDays = stateError ? [] : ((stateData ?? []) as Array<{ day: string }>).map((r) => r.day)

    const spikes = detectExitSpikes(toExitDays(rows), { today, awaitingDays })

    const items: AnomalyItem[] = spikes.map((s) => ({
      id: s.day,
      name: s.day,
      subText: describeSpike(s),
      href: `/dashboard/admin/deployment/statistics/discipline?range=custom&from=${s.day}&to=${s.day}`,
      severity: (s.total >= EXIT_SPIKE.dangerAt ? 'danger' : 'warn') satisfies Severity,
    }))

    const count = items.length
    const worst = spikes[0]
    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count,
      severity: items.some((i) => i.severity === 'danger') ? 'danger' : count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      subtitle: worst
        ? `Worst: ${worst.total} exits on ${worst.day}, against a ${worst.baselineMean}/day average${
            worst.awaiting ? ` (${EXIT_SPIKE_AWAITING_NOTE})` : ''
          }`
        : undefined,
    }
  },
}
