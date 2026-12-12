// lib/sa-payroll/nudge-outcome.ts
//
// What `nudgeSaAllOwed` can answer, as data. The server action and the bulk "Remind SAs with open duties" loop (a client
// component that can only see the action's { ok, message | error } text) both read these strings from HERE, so the loop's
// summary ("5 reminded, 1 already reminded today, 1 has no app account") cannot drift from the copy the action returns.
// Pure and dependency-light on purpose: a 'use client' file imports it.

import { USER_MESSAGES } from '@/lib/rate-limit/limits'

export const NUDGE_TEXT = {
  unavailable: 'Reminders are not available right now — try again later.',
  noElapsedPeriod: 'No elapsed payroll period to chase yet.',
  nothingOutstanding: 'This SA has nothing outstanding.',
  alreadyToday: 'Already nudged today — one reminder per day.',
  noAccount: 'This SA has no app account to notify — they have to be reached directly.',
  optedOut: 'This SA has turned this reminder off in their notification settings.',
  registryDisabled: 'Payroll reminders are switched off in Notification Settings.',
  /** The payroll periods / roster / sound-off / DMC reads failed, so nothing was checked and nothing was sent. Same sentence as the exports. */
  inputsUnavailable: "Couldn't load payroll data right now — try again in a moment.",
  /** The send itself broke (a lost notification-table read, a failed insert). Part of it may already have gone out. */
  failed: 'Reminder failed — try again in a moment. It may already have been sent.',
} as const

/** The hourly cap (`sa_payroll_nudge`, 30/h): the message nudgeSaAllOwed returns once it is hit. */
export const NUDGE_RATE_LIMIT_TEXT = USER_MESSAGES.sa_payroll_nudge ?? ''

export type NudgeOutcome =
  | 'sent' | 'already_today' | 'no_account' | 'opted_out' | 'nothing_outstanding'
  | 'rate_limited' | 'switched_off' | 'inputs_unavailable' | 'failed'

export function classifyNudgeResult(res: { ok: true } | { ok: false; error: string }): NudgeOutcome {
  if (res.ok) return 'sent'
  switch (res.error) {
    case NUDGE_TEXT.alreadyToday: return 'already_today'
    case NUDGE_TEXT.noAccount: return 'no_account'
    case NUDGE_TEXT.optedOut: return 'opted_out'
    case NUDGE_TEXT.nothingOutstanding:
    case NUDGE_TEXT.noElapsedPeriod: return 'nothing_outstanding'
    case NUDGE_TEXT.registryDisabled:
    case NUDGE_TEXT.unavailable: return 'switched_off'
    case NUDGE_TEXT.inputsUnavailable: return 'inputs_unavailable'
    case NUDGE_RATE_LIMIT_TEXT: return 'rate_limited'
    default: return 'failed'
  }
}

/** Outcomes that apply to EVERY remaining SA too: the bulk loop stops instead of burning through the roster. */
export const NUDGE_STOPS_LOOP: ReadonlySet<NudgeOutcome> = new Set<NudgeOutcome>(['rate_limited', 'switched_off', 'inputs_unavailable'])

const STOP_REASON: Partial<Record<NudgeOutcome, string>> = {
  rate_limited: 'the hourly reminder limit was reached',
  switched_off: 'reminders are switched off or unavailable right now',
  inputs_unavailable: 'payroll data could not be loaded',
}

/** "5 reminded, 1 already reminded today, 1 has no app account" (+ a stop note). Zero counts are left out. */
export function summarizeBulkNudge(tally: Partial<Record<NudgeOutcome, number>>, stoppedBy: NudgeOutcome | null, notAttempted: number): string {
  const n = (k: NudgeOutcome) => tally[k] ?? 0
  const parts: string[] = []
  if (n('sent')) parts.push(`${n('sent')} reminded`)
  if (n('already_today')) parts.push(`${n('already_today')} already reminded today`)
  if (n('no_account')) parts.push(`${n('no_account')} ${n('no_account') === 1 ? 'has' : 'have'} no app account`)
  if (n('opted_out')) parts.push(`${n('opted_out')} turned reminders off`)
  if (n('nothing_outstanding')) parts.push(`${n('nothing_outstanding')} had nothing outstanding`)
  if (n('failed')) parts.push(`${n('failed')} failed`)
  let text = parts.length > 0 ? parts.join(', ') : 'No reminders sent'
  if (stoppedBy && STOP_REASON[stoppedBy]) text += `. Stopped early — ${STOP_REASON[stoppedBy]}; ${notAttempted} not reminded`
  return text
}
