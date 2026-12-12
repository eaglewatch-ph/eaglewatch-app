// Client-safe pieces of the SA "Submit for approval" result — the action file is
// 'use server' and may only export async functions, and the SA page's refusal
// panel renders from this shape (never from an audit read).

import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { formatShortDatePHT } from '@/lib/datetime/pht'

export type RefusedOpenDuty = {
  /** sa_soundoffs.id when the engine knows it — the "open the sound-off" link. */
  id: string | null
  kind: 'unpaired_start' | 'orphan_end'
  /** ISO instant of the unpaired sound-off. */
  at: string
  /** PHT date — the grid column to jump to. */
  workDate: string
}

/** The Start the SA is still on shift for (< 24h, can still pair): Submit is refused
 *  too — those hours would be lost — but it is not a fault. */
export type RefusedOnDutyNow = {
  id: string | null
  /** ISO instant of the Start. */
  at: string
  /** PHT date — the grid column to jump to. */
  workDate: string
}

export type SubmitResult = {
  ok?: true
  error?: string
  openDuties?: RefusedOpenDuty[]
  onDutyNow?: RefusedOnDutyNow
}

export const LEDGER_UNAVAILABLE_ERROR = "Couldn't check your duties right now — try again."

/** Shown for any failure that is not a named outcome (RPC error, unknown outcome, unexpected throw). */
export const SUBMIT_GENERIC_ERROR = 'Could not submit — try again.'

/** submit_sa_payroll_dmc outcomes other than 'submitted'. */
export const SUBMIT_OUTCOME_ERRORS: Record<string, string> = {
  already_submitted: 'This DMC is already submitted — it is waiting for review.',
  twin_submitted: 'Another copy of this period is already submitted or decided — refresh the page.',
  not_found: 'DMC not found.',
  no_period: 'This DMC has no payroll period attached — ask an admin to check it.',
}

export const REFUSAL_AUDIT_MAX_DUTIES = 20

export function openDutyRefusalMessage(n: number): string {
  return `${n} incomplete ${n === 1 ? 'duty' : 'duties'} in this period — every duty needs both a Start and an End sound-off before you can submit. Fix the sound-offs listed below and try again.`
}

export function onDutyNowRefusalMessage(at: string): string {
  return `You're on duty now (since ${formatPhtDateTime(at, 'monthDay')}). File End of Duty first, then submit.`
}

/**
 * The day the SA themself may first submit this period (its last day, PHT), or null when Submit is open. A submitted period is
 * settled: the DB guards then refuse every sound-off and inspection dated in it, so submitting before the period has ended would
 * lock the SA out of their own remaining days. An admin submitting on someone else's behalf is never gated. Pure: the caller
 * passes today (the clock is read in the action / page, never here).
 */
export function submitOpensOn({ periodEnd, today, onBehalf }: { periodEnd: string; today: string; onBehalf: boolean }): string | null {
  return !onBehalf && today < periodEnd ? periodEnd : null
}

export function submitTooEarlyMessage(periodEnd: string): string {
  return `This period runs through ${formatShortDatePHT(periodEnd)}. You can submit from that day, after your last duty. Submit once per cutoff, not after each duty.`
}
