// lib/doc201/promise-dates.ts
// Client-safe, pure: the hard-copy promise date rules (plan R6-1, owner table rev 5). A promise is dated today..today+30 in PHT and
// defaults to today+7. `today` is ALWAYS a parameter (the server's PHT day, invariant #5): the dialogs get it as a prop, the server
// re-validates against its own clock. The database re-checks the same window (doc201_hard_copy_check_promise, drs_hard_copy_promise_chk).

import { addDaysPHT } from '@/lib/datetime/pht'

export const PROMISE_DEFAULT_DAYS = 7
export const PROMISE_MAX_DAYS = 30
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** What the submitter chose for the paper copy, as it travels from a dialog to a submit action. */
export type HardCopyChoice =
  | { kind: 'none' }
  /** "Guard will pass the original by <date>" (supervisor dialog) / "I'll bring the original by <date>" (guard). Promiser = the guard. */
  | { kind: 'guard_will_pass'; promisedBy: string }
  /** "Original collected — I'll hand it to HR by <date>" (supervisor only). Promiser = the supervisor, collected today. */
  | { kind: 'collected'; promisedBy: string; /** HR's renewal submit only: the supervisor (profiles.id) who holds the paper. A supervisor's own session is always the promiser. */ supervisorUserId?: string }

export function defaultPromiseDate(today: string): string {
  return addDaysPHT(today, PROMISE_DEFAULT_DAYS)
}

export function promiseBounds(today: string): { min: string; max: string } {
  return { min: today, max: addDaysPHT(today, PROMISE_MAX_DAYS) }
}

export type PromiseDateProblem = 'format' | 'past' | 'too_far'

/** null = fine. A real calendar day in [today, today+30]. */
export function promiseDateProblem(promisedBy: unknown, today: string): PromiseDateProblem | null {
  if (typeof promisedBy !== 'string' || !ISO_DATE.test(promisedBy)) return 'format'
  // Round-trip through the PHT day helper: rejects 2026-02-30 and friends (it rolls over to another day).
  if (addDaysPHT(promisedBy, 0) !== promisedBy) return 'format'
  const { min, max } = promiseBounds(today)
  if (promisedBy < min) return 'past'
  if (promisedBy > max) return 'too_far'
  return null
}

/** The fixed sentence for a date problem (never raw input). */
export function promiseDateMessage(problem: PromiseDateProblem): string {
  switch (problem) {
    case 'format': return 'Enter the date the original will be handed in.'
    case 'past': return 'The hand-in date cannot be in the past.'
    default: return `The hand-in date can be at most ${PROMISE_MAX_DAYS} days from today.`
  }
}

export const HARD_COPY_NONE: HardCopyChoice = { kind: 'none' }
