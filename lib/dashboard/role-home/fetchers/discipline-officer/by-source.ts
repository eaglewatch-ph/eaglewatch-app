import type { DeviationCaseRow } from '@/app/dashboard/admin/discipline-cases/lib/types'

export type SourceTally = { source: string; count: number }

/**
 * Aggregates DeviationCaseRow[] by the `source` field and returns counts
 * sorted descending by count, then alphabetically for ties.
 *
 * DeviationCaseRow.source is one of:
 *   'biometric' | 'single_post' | 'arrival' | 'deviation_queue' | 'manual'
 * (set by sourceFromType() in queries.ts, matching the source_type DB column).
 */
export function tallyBySource(rows: DeviationCaseRow[]): SourceTally[] {
  const counts = new Map<string, number>()
  for (const r of rows) {
    counts.set(r.source, (counts.get(r.source) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source))
}
