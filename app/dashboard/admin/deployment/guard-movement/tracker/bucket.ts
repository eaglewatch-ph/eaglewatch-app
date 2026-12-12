// Pure bucketing for the Out Guards tracker. No React / Supabase / next deps —
// importable by the server page (page.tsx) and unit-tested directly. Keep it
// out of the 'use client' components (TrackerSection / TrackerTabContent) so it
// never gets pulled into the browser bundle.

import type { Row } from '@/lib/movements/types'
import { ON_LEAVE_SET, DISCIPLINE_SET, AWOL_NOTICE_SENT_SET } from './categories'

export type OutGuardBuckets = {
  returningToday: Row[]
  onLeave: Row[]
  overdue: Row[]
  noticeSent: Row[]
  discipline: Row[]
}

/** True when the employees.status is one of the states that outranks the latest report's type. */
function isStateStatus(status: string | undefined): status is string {
  return !!status && (DISCIPLINE_SET.has(status) || AWOL_NOTICE_SENT_SET.has(status) || status === 'awol_unverified')
}

/**
 * True when the latest report is an awol_unverified one but the guard's CURRENT status is a
 * leave (#2626: the AWOL was resolved and the guard put back on leave). The report is then only
 * history: the row groups and chips by the leave status, and is "Needs action" only when the
 * leave is genuinely overdue (v_overdue_movements). Status-only rows can't match: their
 * movement_type is the status itself.
 */
export function isStaleAwolReport(r: Pick<Row, 'movement_type' | 'current_status'>): boolean {
  return r.movement_type === 'awol_unverified' && !!r.current_status && ON_LEAVE_SET.has(r.current_status)
}

/**
 * Whether a row wears the AWOL (Unverified) chip: a real awol_unverified report that is not stale,
 * a genuinely overdue leave, or an employee status that is itself awol_unverified. ONE rule for the
 * desktop table and the phone cards (#2626).
 */
export function showsAwolChip(r: Pick<Row, 'movement_type' | 'current_status' | 'is_awol_unverified'>): boolean {
  return (r.movement_type === 'awol_unverified' && !isStaleAwolReport(r)) || !!r.is_awol_unverified || r.current_status === 'awol_unverified'
}

/**
 * The status used to group a row. employees.status is the truth about where the
 * guard is NOW; the latest report's type is only history (#2608: a sick-leave
 * report must not hide a guard whose notice has since been sent; #2626: nor must a
 * stale awol_unverified report hide a guard who is back on leave). Otherwise a leave
 * status (or an unknown one) keeps the report-type logic.
 */
export function groupingType(r: Pick<Row, 'movement_type' | 'current_status'>): string {
  if (isStaleAwolReport(r)) return r.current_status as string
  return isStateStatus(r.current_status) ? r.current_status : r.movement_type
}

/**
 * True when the row's CURRENT status differs from its latest report's type, so the
 * UI shows the current-status chip plus a "Latest report: <type>" line.
 */
export function statusDiffersFromReport(r: Pick<Row, 'movement_type' | 'current_status' | 'is_status_only'>): boolean {
  return !r.is_status_only && !!r.current_status && r.current_status !== r.movement_type
}

/**
 * "Needs action" = overdue / AWOL unverified. The ONE predicate behind the group
 * chip (via bucketOutGuards) and the tab badge (countOutGuardsNeedingAction), so
 * the two agree by construction: status `awol_unverified`, or a leave status that
 * is in v_overdue_movements.
 */
export function isNeedsActionStatus(status: string, inOverdueView: boolean): boolean {
  return status === 'awol_unverified' || (ON_LEAVE_SET.has(status) && inOverdueView)
}

/** The latest tracker report per guard (the tracker's movement-backed row source). */
export type LatestReport = { movement_type: string; review_status: string }

/**
 * How many guards need action, from the out-status population, the guard ids in
 * v_overdue_movements and each guard's latest tracker report. Runs the SAME bucketing as the
 * "Needs action" group (bucketOutGuards over rows built the way the tracker builds them), so a
 * leave whose return request was approved (the guard sits in Discipline) is not counted. A guard
 * with no entry in `latestByGuard` is a status-only row. For the Out Guards tab badge.
 */
export function countNeedsAction(
  employees: ReadonlyArray<{ id: string; status: string }>,
  overdueGuardIds: ReadonlySet<string>,
  latestByGuard: ReadonlyMap<string, LatestReport> = new Map(),
): number {
  const rows = employees.map((e) => {
    const rep = latestByGuard.get(e.id)
    return {
      guard_id: e.id,
      current_status: e.status,
      movement_type: rep?.movement_type ?? e.status,
      review_status: rep?.review_status ?? 'status_only',
      is_status_only: !rep,
      expected_return: null,
    } as unknown as Row
  })
  return bucketOutGuards(rows, new Set(overdueGuardIds), '').overdue.length
}

/**
 * Partition the (already searched, sorted) tracker rows into the five Out-Guards
 * buckets. Evaluated top-down — the first match wins, so each guard lands in
 * exactly one bucket:
 *
 *   Where the row carries `current_status` and it is a discipline / notice /
 *   awol_unverified state, that status decides the group (see groupingType);
 *   otherwise the latest report's type does.
 *
 *   1. discipline   — filed/confirmed discipline + return-to-duty worklist.
 *                     Includes `suspended` (moved from On Leave — disciplinary).
 *                     Wins even when the guard is also overdue.
 *   2. noticeSent   — `awol_notice_sent` (violet bucket, split from Discipline).
 *   3. overdue      — derived "AWOL Unverified": a leave past expected_return
 *                     (overdueGuardIds) or the explicit `awol_unverified` type.
 *   4. returningToday — on leave, expected_return === today (PHT). Disjoint from
 *                     overdue because v_overdue_movements is strict `< today`.
 *   5. onLeave      — on leave (8 leave types), not returning today.
 *
 * Status-only rows (is_status_only, id='') bucket by their synthesized
 * movement_type (= employees.status) and their review_status='status_only'
 * (not 'approved_back_to_duty'), so they flow through the same branches as
 * movement-backed rows without triggering the discipline review-status check.
 *
 * @param overdueGuardIds guard_ids currently in v_overdue_movements
 * @param today PHT date, YYYY-MM-DD
 */
export function bucketOutGuards(
  rows: Row[],
  overdueGuardIds: Set<string>,
  today: string,
): OutGuardBuckets {
  const buckets: OutGuardBuckets = {
    returningToday: [],
    onLeave: [],
    overdue: [],
    noticeSent: [],
    discipline: [],
  }

  for (const r of rows) {
    const type = groupingType(r)
    const stateWins = isStateStatus(r.current_status)
    const clearedToReturn = r.review_status === 'approved_back_to_duty' && (!stateWins || DISCIPLINE_SET.has(type))
    if (clearedToReturn || DISCIPLINE_SET.has(type)) {
      buckets.discipline.push(r)
    } else if (AWOL_NOTICE_SENT_SET.has(type)) {
      buckets.noticeSent.push(r)
    } else if (isNeedsActionStatus(type, overdueGuardIds.has(r.guard_id)) || overdueGuardIds.has(r.guard_id)) {
      buckets.overdue.push(r)
    } else if (ON_LEAVE_SET.has(type) && r.expected_return === today) {
      buckets.returningToday.push(r)
    } else if (ON_LEAVE_SET.has(type)) {
      buckets.onLeave.push(r)
    }
    // No else: status-first sourcing guarantees every row has a movement_type
    // matching one of the branches above (EMPLOYEE_OUT_GUARD_TRACKER_STATUSES
    // = ON_LEAVE + DISCIPLINE + OVERDUE + AWOL_NOTICE_SENT).
  }

  return buckets
}

/**
 * Whole days a leave is past its expected return, or null when not overdue /
 * undated. PHT-safe: both dates are anchored to noon UTC so the day count is
 * stable regardless of the runtime timezone (server vs browser).
 */
export function daysOverdue(expectedReturn: string | null, today: string): number | null {
  if (!expectedReturn) return null
  const er = new Date(expectedReturn + 'T12:00:00Z').getTime()
  const t = new Date(today + 'T12:00:00Z').getTime()
  if (er >= t) return null
  return Math.round((t - er) / 86_400_000)
}

/**
 * Whole days until a leave's expected return (forward-looking), or null when
 * the date is today/past/undated. Drives the "Returns in Nd" badge on On Leave.
 */
export function daysUntil(expectedReturn: string | null, today: string): number | null {
  if (!expectedReturn) return null
  const er = new Date(expectedReturn + 'T12:00:00Z').getTime()
  const t = new Date(today + 'T12:00:00Z').getTime()
  if (er <= t) return null
  return Math.round((er - t) / 86_400_000)
}

export type OverdueTier = 'low' | 'high' | 'critical'

/**
 * Urgency tier for an overdue leave. 1–2 days = low (just slipped), 3–6 = high
 * (chase now), 7+ = critical (escalate). Pure so it's unit-tested; the colour
 * mapping lives in OVERDUE_TIER_TEXT.
 */
export function overdueTier(days: number): OverdueTier {
  if (days >= 7) return 'critical'
  if (days >= 3) return 'high'
  return 'low'
}

/** tier → text-colour class for the "Nd overdue" badge (desktop + mobile). */
export const OVERDUE_TIER_TEXT: Record<OverdueTier, string> = {
  low:      'text-amber-600',
  high:     'text-orange-600',
  critical: 'text-red-700',
}

/** Short label for the "from <X> request →" link (origin_request.type). */
export const REQUEST_TYPE_SHORT: Record<string, string> = {
  vacation_leave:      'VL',
  swap_day_off:        'Swap DO',
  consecutive_day_off: 'Consec DO',
  transfer:            'Transfer',
}
