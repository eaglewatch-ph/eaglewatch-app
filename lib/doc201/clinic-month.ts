// lib/doc201/clinic-month.ts
//
// Month-end supervisor nudge: "N of your guards are due for APE / Chest PA
// next month". Fires from the SAME weekly cron as the medical digest, normally
// on the last run of each month — so supervisors get one heads-up per month
// with roughly a month of lead time, never a weekly drip.
//
// Hinging on one run a month meant a single missed run (outage, failed deploy)
// skipped the month in silence, so planClinicNudge also offers an early
// next-month catch-up. See CLINIC_CATCHUP_MAX_DAY for why that window and the
// claim TTL have to be chosen together.
//
// No Supabase, no React — vitest-covered.

import { addDaysPHT } from '@/lib/datetime/pht'

const MAX_NAMES = 10
// Plan draft assumed `/dashboard/supervisors-portal?tab=201-files`, which does
// not exist. The real page is `expiring-files/page.tsx`, whose `tab` param
// only accepts 'expired' | 'renewed' | 'pending' (defaulting to 'expiring').
// These guards are due NEXT month (not yet overdue), so 'expiring' is the
// correct tab — spelled out explicitly rather than relying on the default so
// this link keeps working if that default ever changes.
const PORTAL = '/dashboard/supervisors-portal/expiring-files?tab=expiring'

/** True when the next weekly run (run date + 7 days) falls in a later month —
 *  i.e. this is the final run of the current month. */
export function isLastRunOfMonth(runDate: string): boolean {
  return addDaysPHT(runDate, 7).slice(0, 7) !== runDate.slice(0, 7)
}

/** CAS claim key so a manual re-fire of the cron cannot double-send. One claim
 *  per (source, target month); the caller pairs it with an interval of ~21
 *  days, comfortably longer than a month's worth of weekly runs but shorter
 *  than the gap to the next month's legitimate send. */
export function clinicMonthClaimKey(source: 'supervisor' | 'admin', targetMonth: string): string {
  return `clinic-month:${source}:${targetMonth}`
}

/** How long the month's claim is held. Lives here, beside the window that
 *  depends on it, rather than in the cron route — the two are coupled. */
export const CLINIC_CLAIM_DAYS = 21
export const CLINIC_CLAIM_SECONDS = CLINIC_CLAIM_DAYS * 24 * 3600

/**
 * Last day-of-month on which a catch-up may still fire.
 *
 * Two independent limits happen to meet at the same number:
 *  1. **Correctness.** The catch-up tells the scheduled send already happened
 *     by finding its claim still held. A scheduled run lands in the final 7
 *     days of the previous month, so the claim outlives day
 *     `CLINIC_CLAIM_DAYS - 7` of this month at the earliest. Firing after that
 *     could re-claim an EXPIRED key and double-notify every supervisor.
 *  2. **Usefulness.** "Book your guards this month" past the midpoint is not
 *     much of a heads-up.
 * Widening this without also raising CLINIC_CLAIM_DAYS reintroduces the
 * double-send — the pairing is asserted in clinic-month.test.ts.
 */
export const CLINIC_CATCHUP_MAX_DAY = CLINIC_CLAIM_DAYS - 7

export interface ClinicNudgePlan {
  /** 'YYYY-MM' cohort to notify about. */
  targetMonth: string
  /** `scheduled` = the intended month-end send (a month of lead time).
   *  `catch-up` = that run was missed; chase the current month instead. */
  mode: 'scheduled' | 'catch-up'
}

/**
 * What (if anything) this weekly run should send.
 *
 * The two windows cannot overlap: a last-run-of-month date always sits in the
 * final 7 days, and the shortest month is 28 days, so the earliest such date is
 * the 22nd — well past CLINIC_CATCHUP_MAX_DAY.
 *
 * A catch-up is OFFERED on every early-month run; the caller's CAS claim is
 * what makes it a no-op when the scheduled send already went out. That is
 * deliberate — it means any one of the first two runs of the month can cover a
 * missed month-end, not just the first.
 */
export function planClinicNudge(runDate: string): ClinicNudgePlan | null {
  if (isLastRunOfMonth(runDate)) {
    // Same expression isLastRunOfMonth just proved lands in the next month.
    return { targetMonth: addDaysPHT(runDate, 7).slice(0, 7), mode: 'scheduled' }
  }
  if (Number(runDate.slice(8, 10)) <= CLINIC_CATCHUP_MAX_DAY) {
    return { targetMonth: runDate.slice(0, 7), mode: 'catch-up' }
  }
  return null
}

/** "September" from "2026-09" — noon-anchored date-only render (lint:tz idiom). */
function monthName(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'long', timeZone: 'UTC',
  })
}

export function buildClinicMonthMessage(
  targetMonth: string,
  guardNames: string[],
): { title: string; body: string } | null {
  if (guardNames.length === 0) return null
  const name = monthName(targetMonth)
  const count = guardNames.length
  const shown = guardNames.slice(0, MAX_NAMES)
  const more = count - shown.length
  const list = shown.join(', ') + (more > 0 ? `, …and ${more} more` : '')

  return {
    title: `${count} of your guards ${count === 1 ? 'is' : 'are'} due for APE / Chest PA in ${name}`,
    body:
      `Schedule them with the clinic before ${name} ends so their 201 files stay current: ${list}. ` +
      `Your detachment's 201 Files tab has the per-guard detail: ${PORTAL}`,
  }
}
