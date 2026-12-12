// lib/sa-payroll/day-review-gate.ts
//
// The approve-time day check, shared by all three approve paths (detail page, queue row, bulk). It reuses the STRICT ledger that
// verifyBeforeApprove just verified (VerifiedLedger), loads the day visit rows and the DMC's ticks ONCE, and runs the pure
// checkDayReviews for the APPROVER's own ticks. Fails CLOSED: no ledger, an unreadable source or an unreadable reviews table all block
// the approval ("days_unavailable") - never "nothing to check". Every block is audited as sa_payroll.approve_blocked.
// Service-role client, AFTER the caller's decision gate. Never throws.
//
// CALL-ORDER CONTRACT (all three approve paths): call this ONLY after gateApproval / verifyBeforeApprove returned ok. The collected ledgers
// also include rows whose inputs `changed` (or are legacy / unavailable); those must be refused by gateApproval and never reach this gate,
// otherwise the day check would pass against a ledger the input re-check already rejected. The caller then adds
// `.eq('day_review_rev', rev)` (the rev returned here) to its approving UPDATE and treats 0 rows as APPROVE_RACE_ERROR. Deny / send back /
// cover-up / delete never call this gate. Exactly ONE audit row (sa_payroll.approve_blocked) is written per blocked call.

import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { eachDayPHT } from '@/lib/datetime/pht'
import type { VerifiedLedger } from './approval-check'
import { loadDayVisits } from './day-data'
import { checkDayReviews, dayReviewBlockedMessage, dayReviewSkipReason } from './day-review-check'
import { loadDayReviewSnapshot } from './day-reviews-read'
import { saPayrollDmcHref } from './hrefs'

export type DayGate =
  | { ok: true; rev: number }
  | { ok: false; reason: 'days_not_reviewed' | 'days_unavailable'; message: string; skipReason: string; href: string }

export async function gateDayReviews(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  args: { dmcId: string; approverUserId: string; ledger: VerifiedLedger | undefined; source: 'queue' | 'bulk' | 'detail' },
): Promise<DayGate> {
  const { dmcId, approverUserId, ledger, source } = args
  const href = saPayrollDmcHref(dmcId)
  const audit = (metadata: Record<string, unknown>) => logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.approve_blocked, resourceType: 'sa_payroll_dmcs', resourceId: dmcId, metadata,
  })
  const unavailable = async (): Promise<DayGate> => {
    await audit({ reason: 'days_unavailable', source })
    return { ok: false, reason: 'days_unavailable', message: "Couldn't verify the day reviews — try again.", skipReason: "Couldn't verify day reviews — try again", href }
  }
  if (!ledger) return unavailable()
  try {
    // loadDayReviewSnapshot reads day_review_rev BEFORE the reviews (spec 2.1a); the rev travels out in { ok: true, rev } for the caller's CAS.
    const [visits, { rev, reviews }] = await Promise.all([
      loadDayVisits(admin, { saId: ledger.saId, periodStart: ledger.periodStart, periodEnd: ledger.periodEnd }),
      loadDayReviewSnapshot(admin, dmcId),
    ])
    if (!visits.ok) return unavailable()
    // Fable plan pass P2: eachDayPHT returns [] for start > end or a malformed date, and checkDayReviews([]) would be
    // vacuously ok — a bad payroll_periods row must never approve with zero ticks. Fail closed.
    const periodDays = eachDayPHT(ledger.periodStart, ledger.periodEnd)
    if (periodDays.length === 0) {
      return unavailable()
    }
    const result = checkDayReviews({
      reviews, approverUserId, summary: ledger.summary, visitsByDay: visits.byDay,
      periodDays,
    })
    if (result.ok) return { ok: true, rev }
    await audit({ reason: 'days_not_reviewed', missing: result.missing.length, stale: result.stale.length, source })
    return {
      ok: false, reason: 'days_not_reviewed', href,
      message: dayReviewBlockedMessage(result.missing, result.stale),
      skipReason: dayReviewSkipReason(result.missing, result.stale),
    }
  } catch (e) {
    console.error('[sa-payroll] day review check unavailable', e)
    return unavailable()
  }
}
