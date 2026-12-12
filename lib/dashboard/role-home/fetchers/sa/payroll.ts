import type { SupabaseClient } from '@supabase/supabase-js'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { formatDeadlineCountdown } from '@/lib/payroll/periods'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { readFirstSoundoffDates } from '@/lib/sa-payroll/roster'
import { computeObligations, owedBySa, type DmcEvidence } from '@/lib/sa-payroll/obligations'

export type SaPayrollStatusReady = {
  /** Discriminant: absent/false on a real reading. */
  unavailable?: false
  status: 'not_started' | 'pending' | 'approved' | 'denied'
  /** Human-readable deadline label from formatDeadlineCountdown, or null if the
   *  period could not be resolved. */
  deadlineLabel: string | null
  submittedAt: string | null
  /** Elapsed periods with no submitted DMC (missing or abandoned draft),
   *  pre-data periods exempt — same math as the compliance matrix and the
   *  weekly reminder, so the card can never disagree with either. */
  owedCount: number
  /** ...of which past their DMC submission date. */
  owedOverdueCount: number
  /** Deep-link target for the oldest owed period (`?period=` on the SA payroll
   *  page), null when nothing is owed. */
  oldestOwedPeriodId: string | null
  oldestOwedPeriodCode: string | null
}

/** A failed read is unknown, never a zero and never "not started": the card says so instead of
 *  showing a status pill. Carries no status or owed numbers on purpose. */
export type SaPayrollStatusUnavailable = { unavailable: true }

export type SaPayrollStatus = SaPayrollStatusReady | SaPayrollStatusUnavailable

/** One shared, frozen instance: nothing can mutate the "could not read" answer for the next caller. */
const UNAVAILABLE: Readonly<SaPayrollStatusUnavailable> = Object.freeze({ unavailable: true as const })

const EMPTY: Omit<SaPayrollStatusReady, 'status' | 'deadlineLabel' | 'submittedAt'> = {
  owedCount: 0,
  owedOverdueCount: 0,
  oldestOwedPeriodId: null,
  oldestOwedPeriodCode: null,
}

/**
 * Resolve the current SA (B2) payroll period, read this SA's DMC row, and count
 * the elapsed periods they still owe.
 *
 * Periods come from the shared strict `readSaPeriods` reader (bi-monthly windows,
 * batch-2 twin preferred) — the same reader the SA payroll page uses, so the
 * `oldestOwedPeriodId` deep link resolves there instead of falling back to the
 * current period, and the current-period DMC lookup can be window-matched
 * rather than id-matched (every SA window exists twice in `payroll_periods`;
 * an id lookup against the wrong twin reads "not started" on a period the SA
 * has already submitted).
 *
 * Every read is strict: a failed periods / first-sound-off / DMC-evidence /
 * deadline read (supabase-js returns errors rather than throwing; status 0 =
 * network failure) or any throw (e.g. the 2027 B2 throw — invariant #14)
 * returns `{ unavailable: true }`. It must never fall back to `not_started`
 * or a zero owed count: the SA would read "you have not submitted" or "nothing
 * owed" off a check that did not run. A successful read that finds no periods
 * still returns `not_started`.
 */
export async function getSaPayrollStatus(
  supabase: unknown,
  saEmployeeId: string,
): Promise<SaPayrollStatus> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const periodsRead = await readSaPeriods(sb as SupabaseClient)
    if (!periodsRead.ok) return UNAVAILABLE
    const periods = periodsRead.periods
    if (periods.length === 0) {
      return { status: 'not_started', deadlineLabel: null, submittedAt: null, ...EMPTY }
    }

    const today = getRequestTodayPHT()
    const current = periods.find((p) => p.start_date <= today && today <= p.end_date) ?? periods[0]
    const deadlineLabel = formatDeadlineCountdown(current.end_date, today)

    const elapsed = periods.filter((p) => p.end_date < today)
    const relevantStarts = [current.start_date, ...elapsed.map((p) => p.start_date)]

    // One window-matched evidence read covers the current-period status AND the
    // owed computation. Matched by window, not period id — see the DmcEvidence
    // note in lib/sa-payroll/obligations.ts.
    const [dmcRead, deadlineRead, firstRead] = await Promise.all([
      sb.from('v_sa_payroll_dmc_rows')
        .select('id, sa_id, period_start, period_end, review_status, submitted_at')
        .eq('sa_id', saEmployeeId)
        .in('period_start', relevantStarts),
      elapsed.length > 0
        ? sb.from('payroll_periods')
            .select('id, dmc_submission_date').in('id', elapsed.map((p) => p.id))
        : Promise.resolve({ data: [], error: null, status: 200 }),
      readFirstSoundoffDates(sb as SupabaseClient, [saEmployeeId]),
    ])
    if (readFailed(dmcRead) || readFailed(deadlineRead)) return UNAVAILABLE
    if (!firstRead.ok) return UNAVAILABLE
    // Past the error checks both reads succeeded, so `data` is the row list; a null here is a bug and the catch below turns it
    // into "unavailable" rather than an empty list that reads as "nothing submitted / nothing owed".
    const evidence = dmcRead.data as DmcEvidence[]
    const deadlineRows = deadlineRead.data as { id: string; dmc_submission_date: string | null }[]
    const firstActivityBySa = firstRead.dates

    const owed = elapsed.length === 0 ? [] : owedBySa(
      computeObligations({
        saIds: [saEmployeeId],
        periods: elapsed,
        dmcs: evidence,
        deadlines: Object.fromEntries(
          deadlineRows.map((r) => [r.id, r.dmc_submission_date ?? null]),
        ),
        firstActivityBySa,
        today,
      }),
      saEmployeeId,
    )
    const owedInfo = {
      owedCount: owed.length,
      owedOverdueCount: owed.filter((c) => c.overdue).length,
      oldestOwedPeriodId: owed[0]?.period.id ?? null,
      oldestOwedPeriodCode: owed[0]?.period.period_code ?? null,
    }

    const dmcRow = evidence.find(
      (r) => r.period_start === current.start_date && r.period_end === current.end_date,
    )
    if (!dmcRow) {
      return { status: 'not_started', deadlineLabel, submittedAt: null, ...owedInfo }
    }

    const reviewStatus = dmcRow.review_status
    // `pending` with no submitted_at is an untouched draft — the SA has NOT
    // submitted, and telling them "pending review" would say the opposite.
    const status: SaPayrollStatusReady['status'] =
      reviewStatus === 'approved'
        ? 'approved'
        : reviewStatus === 'denied'
          ? 'denied'
          : reviewStatus === 'pending' && dmcRow.submitted_at
            ? 'pending'
            : 'not_started'

    return { status, deadlineLabel, submittedAt: dmcRow.submitted_at ?? null, ...owedInfo }
  } catch {
    // Period resolution failed (e.g. 2027 B2 throw) — unknown, not "not started".
    return UNAVAILABLE
  }
}
