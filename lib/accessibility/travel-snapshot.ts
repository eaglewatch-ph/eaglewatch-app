// lib/accessibility/travel-snapshot.ts
//
// Stamps today's Travel Grades world-state into travel_grade_snapshots.
// Idempotent (PK upsert on snapshot_date) — a cron retry the same day just
// overwrites with fresher numbers.

import { todayPHT } from '@/lib/datetime/pht'
import { loadTravelRows } from './travel-loader'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function snapshotTravelGrades(sb: any): Promise<{ date: string; flagged: number; graded: number }> {
  const { rows, stats } = await loadTravelRows({}, { client: sb, includeLastConfirmed: false })
  const date = todayPHT()
  const flaggedIds = rows.filter((r) => r.status === 'flagged').map((r) => r.id).sort()
  const { error } = await sb.from('travel_grade_snapshots').upsert({
    snapshot_date: date,
    band_counts: Object.fromEntries(stats.distribution.map((d) => [d.grade, d.count])),
    graded: stats.gradedCount,
    ungraded: stats.ungradedCount,
    flagged: stats.flaggedCount,
    coverage_pct: stats.coveragePct,
    flagged_ids: flaggedIds,
  }, { onConflict: 'snapshot_date' })
  if (error) throw new Error(`snapshot write failed: ${error.message}`)
  return { date, flagged: stats.flaggedCount, graded: stats.gradedCount }
}
