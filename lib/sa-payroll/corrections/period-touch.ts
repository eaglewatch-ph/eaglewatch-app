// lib/sa-payroll/corrections/period-touch.ts  (pure, no clock, no I/O)
// "Does this applied sound-off fix touch this payroll period?" - the ONE rule behind the queue's "fix applied" count (applied-counts.ts reads raw rows)
// and the DMC page's fixes card (history.ts list items). Spec: the fixes "whose duty falls in that DMC's period". A fix counts in a period iff the duty it
// changed has a Start or End whose PHT calendar date lies inside the period (currentSaPeriod, the shared "period holding this PHT date" test). The duty's
// instants are those the stored row holds: the target as it was at apply time (target_snapshot) and the COMMITTED time, which is the reviewer's when they
// approved with a different time (reviewer_proposed_at ?? proposed_at). For add_end / add_start that is the whole duty (S and T, or T and E); for correct_time it
// is the moved sound-off before and after; for trash / day off it is the target. It is NOT the padded fetch window (windows.ts affectedWindows answers "which
// grids must be re-read", not "whose duty is this"). Unreadable stored instants THROW (callers show "unknown").
import { phtDateOf } from '@/lib/datetime/pht'
import { currentSaPeriod, isBiMonthlyStart } from '../periods'

export type CommittedFix = { targetSnapshot: unknown; proposedAt: string | null; reviewerProposedAt: string | null }

const parseable = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v))

/** The instants of the duty a fix changed, as stored: the target's snapshot instant, plus the committed proposed time when the kind has one
 *  (the table CHECK sa_soundoff_corrections_time_kind makes proposed_at non-null exactly for correct_time / add_end / add_start). */
export function committedInstants(f: CommittedFix): string[] {
  const snap = (f.targetSnapshot as { submitted_at?: unknown } | null)?.submitted_at
  if (!parseable(snap)) throw new Error('fix instants: target snapshot instant unreadable')
  const effective = f.reviewerProposedAt ?? f.proposedAt   // the reviewer's time replaces the SA's
  if (effective === null) return [snap]
  if (!parseable(effective)) throw new Error('fix instants: committed time unreadable')
  return [snap, effective]
}

/** True when a Start or End of the fix's duty falls (by PHT date) inside `period`. Twins (same dates, different id) answer alike; a non-bi-monthly period never matches. */
export function fixTouchesPeriod(f: CommittedFix, period: { start_date: string; end_date: string }): boolean {
  const days = committedInstants(f).map(phtDateOf)   // read FIRST: an unreadable instant throws even for a period it could never touch
  if (!isBiMonthlyStart(period.start_date)) return false
  const p = { id: '', period_code: '', start_date: period.start_date, end_date: period.end_date }
  return days.some((d) => currentSaPeriod([p], d) !== null)
}

/** From a raw sa_soundoff_corrections row. */
export function fixOfRow(r: { target_snapshot: unknown; proposed_at: string | null; reviewer_proposed_at: string | null }): CommittedFix {
  return { targetSnapshot: r.target_snapshot, proposedAt: r.proposed_at, reviewerProposedAt: r.reviewer_proposed_at }
}
