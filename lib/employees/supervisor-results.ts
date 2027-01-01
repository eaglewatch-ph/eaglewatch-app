// lib/employees/supervisor-results.ts
// The result words of the database functions behind the Supervisors tab and HR > Supervisors, each with its fixed plain-English text.
// Client-safe. The words mirror supabase/migrations/20270328110100_supervisor_tab_functions.sql: change one, change both.

import type { WriteFailure } from '@/lib/ui/use-record-write'
import type { PeriodEdit } from './supervisor-periods'

/** Every word each function can answer. */
export interface SupervisorResultWords {
  save_supervisor_assignment:
    | 'saved' | 'stale' | 'departed' | 'not_assigned' | 'not_assignable' | 'invalid_position' | 'sa_taken' | 'reason_needed' | 'future'
    | 'before_joining' | 'before_previous' | 'overlap' | 'busy'
  remove_supervisor_assignment: 'saved' | 'stale' | 'reason_needed' | 'busy'
  save_supervisor_amounts: 'saved' | 'stale' | 'busy'
  set_supervisor_since: 'saved' | 'stale' | 'before_joining' | 'future' | 'busy'
  correct_position_periods: 'saved' | 'stale' | 'future' | 'overlap' | 'not_allowed' | 'busy'
  add_position_period: 'saved' | 'future' | 'overlap' | 'not_allowed' | 'busy'
  add_classification_reason: 'saved' | 'stale' | 'reason_needed' | 'given_at_time' | 'busy'
  save_promotion_signatories: 'saved' | 'stale' | 'name_needed' | 'role_needed' | 'busy'
}

/** The name of a database function whose answer has a text here. */
export type SupervisorFunction = keyof SupervisorResultWords

/** For an answer this file does not know, and for a database error (never show the error's own text). */
export const SUPERVISOR_RETRY_TEXT = 'Something went wrong. Reload the page, check what is saved, and try again.'

const STALE = 'Not saved. This was changed since you opened the page. Reload the page and check it.'
const BUSY = 'Not saved. Someone else is saving. Try again in a moment.'
const REASON = 'Not saved. Give a reason for this change.'
const FUTURE = 'Not saved. A date cannot be after today.'
const BEFORE_JOINING = 'Not saved. The date is before they joined Eaglewatch.'
const OVERLAP = 'Not saved. These dates overlap another position at this site.'

const TEXT: { [F in SupervisorFunction]: Record<Exclude<SupervisorResultWords[F], 'saved'>, string> } = {
  save_supervisor_assignment: {
    stale: STALE,
    busy: BUSY,
    reason_needed: REASON,
    future: FUTURE,
    before_joining: BEFORE_JOINING,
    overlap: OVERLAP,
    departed: 'Not saved. This person has left Eaglewatch.',
    not_assigned: 'Not saved. They are no longer on one of the ticked sites. Reload the page.',
    not_assignable: 'Not saved. Only a supervisor, a Security Assistant, a Safety Marshal or CCTV can be added.',
    invalid_position: 'Not saved. Choose a position from the list.',
    sa_taken: 'Not saved. This site already has a Security Assistant.',
    before_previous: 'Not saved. The date is before the start of their current position.',
  },
  remove_supervisor_assignment: {
    stale: 'Not removed. This was changed since you opened the page. Reload the page and check it.',
    busy: 'Not removed. Someone else is saving. Try again in a moment.',
    reason_needed: 'Not removed. Give a reason for removing them.',
  },
  save_supervisor_amounts: {
    stale: 'Nothing was saved. Someone on the list or an amount changed since you opened the page. Reload the page and check it.',
    busy: BUSY,
  },
  set_supervisor_since: { stale: STALE, busy: BUSY, future: FUTURE, before_joining: BEFORE_JOINING },
  correct_position_periods: {
    stale: STALE,
    busy: BUSY,
    future: FUTURE,
    overlap: OVERLAP,
    not_allowed: 'Not saved. The end cannot be before the start, and a current position cannot be given an end here.',
  },
  add_position_period: {
    busy: BUSY,
    future: FUTURE,
    overlap: OVERLAP,
    not_allowed: 'Not saved. An earlier position needs a position, a site and an end date after its start.',
  },
  add_classification_reason: {
    stale: STALE,
    busy: BUSY,
    reason_needed: 'Not saved. Type a reason.',
    given_at_time: 'Not saved. A reason given at the time cannot be changed.',
  },
  save_promotion_signatories: {
    stale: 'Not saved. The list was changed since you opened the page. Reload the page and check it.',
    busy: BUSY,
    name_needed: 'Not saved. Every signatory needs a name.',
    role_needed: 'Not saved. Every signatory needs a role.',
  },
}

/** The text to show for a function's answer: null when it saved; the general retry text for a word not known here. */
export function supervisorResultText(fn: SupervisorFunction, word: unknown): string | null {
  if (word === 'saved') return null
  const texts: Record<string, string> = TEXT[fn]
  return typeof word === 'string' && Object.hasOwn(texts, word) ? texts[word] : SUPERVISOR_RETRY_TEXT
}

/** Null when it saved. `reread` when the page shows something older than the database, or the answer is not known. */
export function supervisorFailure(fn: SupervisorFunction, word: unknown): WriteFailure | null {
  const text = supervisorResultText(fn, word)
  if (text === null) return null
  return word === 'stale' || word === 'not_assigned' || text === SUPERVISOR_RETRY_TEXT ? { error: text, reread: true } : { error: text }
}

/** One period that could not be saved. */
export interface PeriodFailure { id: number; error: string }

/** What a correction of position dates answers the screen: `failed` lists the periods that were not saved; the others are. */
export type CorrectionResult = { ok: true; data: { failed: PeriodFailure[]; reread: boolean } } | WriteFailure

/** correct_position_periods' answer, per period asked about. `coveredBy` is singleSidedCorrections'. */
export function correctionOutcome(edits: readonly PeriodEdit[], coveredBy: Record<number, number>, data: unknown) {
  const answers = new Map(((data ?? []) as { id: number; result?: unknown }[]).map((a) => [Number(a.id), a.result]))
  const outcomes = edits.map((e) => ({ id: e.id, failure: supervisorFailure('correct_position_periods', answers.get(coveredBy[e.id] ?? e.id)) }))
  return {
    failed: outcomes.flatMap((o) => (o.failure ? [{ id: o.id, error: o.failure.error }] : [])),
    saved: outcomes.filter((o) => !o.failure).map((o) => o.id),
    reread: outcomes.some((o) => o.failure?.reread),
  }
}
