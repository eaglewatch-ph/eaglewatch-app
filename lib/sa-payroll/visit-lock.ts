// lib/sa-payroll/visit-lock.ts
//
// "Will an SP inspection dated THIS day be refused because the SA's payroll period for it is locked?" Advance notice on the new McDonald's /
// Planet Sports inspection forms. The database guard (sp_inspection_visit_dates_guard, 20261104120000) and checkDmcOpenDetailed stay the authority;
// this only tells the SA before they fill the form in.
//
// The rule is the GUARD's, not the sound-off rule (today-lock.ts): locked = isDmcLocked (approved, or pending AND submitted). A denied DMC and a
// draft are NOT locked, and the date is the Visit Date the SA picks (window today-7..today), not today. A DMC of EITHER payroll_periods twin of
// the window locks the date; approved beats submitted for one date, because withdrawing cannot unlock an approved twin
// (withdrawPayrollSubmission only accepts pending + submitted). The admin tier is exempt from the guard: callers skip the read for them.
//
// The guard reads the DMC as SECURITY DEFINER, so a DMC hidden by RLS can never read as unlocked THERE; this read goes through the caller's
// own client (same choice as loadTodayLock), so an inactive profile reads zero rows and shows no banner: accepted, such an actor is forbidden
// anyway. A failed read is `unknown`, never `none`. Constant log lines only: no row data, no error text.
//
// Client-safe: the component side imports visitLockFor / resolveVisitLock from here, so nothing server-only may be imported.
import { readFailed } from './read-failed'
import { isDmcLocked } from './dmc-lock'
import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { VISIT_BACKDATE_DAYS } from '@/lib/sa-inspections/visit-span'
import type { LockRow } from './today-lock'

export type VisitLock =
  | { state: 'none' }
  | { state: 'unknown' }
  | { state: 'submitted' | 'approved'; periodLabel: string; periodId: string }

/** Plain, serializable data that crosses the RSC boundary: the SA's locked DMC rows overlapping the visit-date window, or unknown. */
export type VisitLockData = { state: 'unknown' } | { state: 'checked'; rows: LockRow[] }

const labelOf = (p: { start_date: string; end_date: string; period_code: string | null }): string =>
  p.period_code ?? `${formatShortDatePHT(p.start_date, { year: true })} to ${formatShortDatePHT(p.end_date, { year: true })}`

/** The lock a Visit Date would hit, from the SA's DMC rows. Pure. */
export function visitLockFor(rows: LockRow[], visitDate: string): VisitLock {
  let best: { approved: boolean; label: string; periodId: string } | null = null
  for (const r of rows) {
    const p = r.payroll_periods
    if (!p || !(p.start_date <= visitDate && visitDate <= p.end_date)) continue
    if (!isDmcLocked(r)) continue
    const hit = { approved: r.review_status === 'approved', label: labelOf(p), periodId: r.payroll_period_id }
    // Approved beats submitted; between equals the smaller label wins (twins report one deterministic code).
    if (!best || (hit.approved && !best.approved) || (hit.approved === best.approved && hit.label < best.label)) best = hit
  }
  if (!best) return { state: 'none' }
  return { state: best.approved ? 'approved' : 'submitted', periodLabel: best.label, periodId: best.periodId }
}

/** What the banner shows for the date currently typed: `null` = no lock data at all (admin, no SA record), so no banner. */
export function resolveVisitLock(data: VisitLockData | null | undefined, visitDate: string): VisitLock | null {
  if (!data) return null
  if (data.state === 'unknown') return { state: 'unknown' }
  return visitLockFor(data.rows, visitDate)
}

const UNKNOWN: VisitLockData = { state: 'unknown' }

/** Reads the SA's DMCs whose period overlaps [today - 7, today] (every date the form accepts). `today` is the request's PHT day. */
export async function loadVisitLock(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
  today: string,
): Promise<VisitLockData> {
  try {
    const res = await Promise.resolve(
      supabase
        .from('sa_payroll_dmcs')
        .select('payroll_period_id, submitted_at, review_status, payroll_periods!inner(start_date, end_date, period_code)')
        .eq('sa_id', saId)
        .lte('payroll_periods.start_date', today)
        .gte('payroll_periods.end_date', addDaysPHT(today, -VISIT_BACKDATE_DAYS))
        // A superset of the locked rows (approved or submitted); isDmcLocked below is the rule.
        .or('submitted_at.not.is.null,review_status.neq.pending'),
    )
    if (readFailed(res)) {
      console.error('[sa-payroll] visit lock: locked rows read failed')
      return UNKNOWN
    }
    if (!Array.isArray(res.data)) {
      console.error('[sa-payroll] visit lock: locked rows read returned no rows array')
      return UNKNOWN
    }
    return { state: 'checked', rows: (res.data as LockRow[]).filter((r) => isDmcLocked(r)) }
  } catch {
    console.error('[sa-payroll] visit lock: locked rows read threw')
    return UNKNOWN
  }
}

/**
 * Page-level entry: `sa` is resolveSaForLock's result. A failed employee lookup is unknown; no SA record is no banner (null).
 * Admin-tier callers must not call this at all (the guard exempts them).
 */
export async function visitLockForSa(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  sa: { saId: string | null; lookupFailed: boolean },
  today: string,
): Promise<VisitLockData | null> {
  if (sa.lookupFailed) return UNKNOWN
  if (!sa.saId) return null
  return loadVisitLock(supabase, sa.saId, today)
}
