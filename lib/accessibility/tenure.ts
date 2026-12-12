// Tenure helpers for the Travel Grades expanded row + CSV.
// - formatTenure: pure "3 y 5 m" renderer (date-only strings, PHT-safe: both
//   sides are bare YYYY-MM-DD, no timezone math involved).
// - loadAtSiteSince: earliest non-cancelled movement to each guard's CURRENT
//   detachment. Movement history is left-censored — null means the posting
//   predates the movement log, NOT day-one tenure (same caveat as
//   lib/fit/data.ts:earliestMovementToDetachment).

import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export function formatTenure(startDate: string | null | undefined, asOf: string): string | null {
  if (!startDate) return null
  const start = new Date(startDate + 'T12:00:00Z')
  const end = new Date(asOf + 'T12:00:00Z')
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return null
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth())
  if (end.getUTCDate() < start.getUTCDate()) months -= 1
  if (months < 1) return 'under a month'
  const y = Math.floor(months / 12)
  const m = months % 12
  if (y === 0) return `${m} m`
  if (m === 0) return `${y} y`
  return `${y} y ${m} m`
}

type MovementRow = { guard_id: string; detachment_id: string; effective_date: string }

/** employeeId -> earliest effective_date at THAT guard's current detachment
 *  (null entry = predates the movement log). */
export async function loadAtSiteSince(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  pairs: Array<{ employeeId: string; detachmentId: string | null }>,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>(pairs.map((p) => [p.employeeId, null]))
  const wanted = new Map(pairs.filter((p) => p.detachmentId).map((p) => [p.employeeId, p.detachmentId as string]))
  if (wanted.size === 0) return out
  const rows = await selectAllInChunks<MovementRow>(
    [...wanted.keys()],
    (chunk) => client
      .from('guard_movement_reports')
      .select('guard_id, detachment_id, effective_date')
      .in('guard_id', chunk)
      .not('review_status', 'in', '(cancelled,withdrawn)')
      .not('effective_date', 'is', null),
    { tiebreak: 'id' },
  )
  for (const r of rows) {
    if (wanted.get(r.guard_id) !== r.detachment_id) continue
    const prev = out.get(r.guard_id)
    if (prev === null || prev === undefined || r.effective_date < prev) out.set(r.guard_id, r.effective_date)
  }
  return out
}
