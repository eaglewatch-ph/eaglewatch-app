// lib/sa-payroll/soundoff-guard-errors.ts  (client-safe, pure)
//
// The ONE parser for the refusals the sa_soundoffs guards raise (migration 20261020100001_sa_soundoff_guards.sql). Every
// app path that can hit them (submit, offline replay, Trash restore, employee delete, the duplicate actions) maps the PostgREST
// error through here, so the text a user reads is fixed copy and never the exception text (hard rule h34). The migration raises
//   RAISE EXCEPTION '<token>' USING ERRCODE = 'P0001' [, DETAIL = '<period code>']
// and PostgREST surfaces the token as `message`, the SQLSTATE as `code` and the DETAIL as `details`.

export const SA_SETTLED_WINDOW_ERROR = 'sa_settled_window'
export const SA_START_ALREADY_OPEN_ERROR = 'sa_start_already_open'
export const SA_DAY_OFF_OPEN_START_ERROR = 'sa_day_off_open_start'
export const SA_END_START_CHANGED_ERROR = 'sa_end_start_changed'
/** soundoff_delete_duplicate_copy: the row is not an interchangeable copy (a live Start/End of the other kind lies between it and its twin). */
export const SA_DUPLICATE_NOT_INTERCHANGEABLE_ERROR = 'sa_duplicate_not_interchangeable'

export type SoundoffGuardRefusal =
  | { kind: 'settled'; periodCode: string | null }
  | { kind: 'start_already_open' }
  | { kind: 'day_off_open_start' }
  | { kind: 'end_start_changed' }
  | { kind: 'not_interchangeable' }

// A period code is DB-derived ("2026-10-A", or a start date when the period has none). Only a short plain code is ever shown;
// anything else falls back to the generic wording rather than echoing a stray string.
const PERIOD_CODE = /^[A-Za-z0-9][A-Za-z0-9 ._/:-]{0,39}$/

/** The refusal an sa_soundoffs guard raised, or null when `error` is anything else (a different P0001 rule included). */
export function parseSoundoffGuardError(error: unknown): SoundoffGuardRefusal | null {
  const e = error as { code?: unknown; message?: unknown; details?: unknown } | null
  if (!e || typeof e !== 'object' || e.code !== 'P0001' || typeof e.message !== 'string') return null
  switch (e.message) {
    case SA_SETTLED_WINDOW_ERROR: {
      const d = typeof e.details === 'string' ? e.details.trim() : ''
      return { kind: 'settled', periodCode: PERIOD_CODE.test(d) ? d : null }
    }
    case SA_START_ALREADY_OPEN_ERROR: return { kind: 'start_already_open' }
    case SA_DAY_OFF_OPEN_START_ERROR: return { kind: 'day_off_open_start' }
    case SA_END_START_CHANGED_ERROR: return { kind: 'end_start_changed' }
    case SA_DUPLICATE_NOT_INTERCHANGEABLE_ERROR: return { kind: 'not_interchangeable' }
    default: return null
  }
}

const settledWhere = (periodCode: string | null): string => (periodCode ? `payroll period ${periodCode}, which is` : 'a payroll period that is')

/** A settled period's refusal copy (an edit, a restore, a submit or a duplicate clean-up that would change submitted pay). */
export function settledPeriodMessage(periodCode: string | null): string {
  return `This day is in ${settledWhere(periodCode)} already submitted — ask a reviewer to send it back, or request a correction.`
}

// The SA's own copy: they can undo their submission themselves while it is waiting for review, so say how. A DECIDED period cannot be
// withdrawn, hence the conditional wording and the reviewer fallback. The two own messages differ only in what the SA does next.
const ownSettledCopy = (subject: string, periodCode: string | null, thenStep: string): string =>
  `This ${subject} is in ${settledWhere(periodCode)} already submitted. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then ${thenStep}. Otherwise ask a reviewer to send it back, or request a correction.`

/** The same refusal for the SA's OWN sound-off filing: withdraw the submission, then file this again. */
export function ownSettledPeriodMessage(periodCode: string | null): string {
  return ownSettledCopy('day', periodCode, 'file this again')
}

/** The SA's OWN edit / Trash of a sound-off that sits in a submitted period: withdraw the submission, then change it. */
export function ownSubmittedChangeMessage(periodCode: string | null): string {
  return ownSettledCopy('sound-off', periodCode, 'change it')
}

/** A duplicate clean-up that would delete a real second duty, not a copy (Start 08:00, End 12:00, Start 16:00 are all real). */
export const DUPLICATE_NOT_INTERCHANGEABLE_MESSAGE =
  'These are not copies of each other: another Start or End sits between them, so deleting this one would break a real duty. Nothing was changed — fix the duty with a correction instead.'

/** The End a settled period refused leaves its Start open (overnight rule), so new duties are blocked until it is sorted out [F6]. */
export const SETTLED_END_SUFFIX = " You can't file new duties until it is done."

export const settledEndMessage = (periodCode: string | null): string => settledPeriodMessage(periodCode) + SETTLED_END_SUFFIX
export const ownSettledEndMessage = (periodCode: string | null): string => ownSettledPeriodMessage(periodCode) + SETTLED_END_SUFFIX

/** deleteEmployee: the cascade would remove settled sound-offs (migration freeze trigger) [F1]. */
export const EMPLOYEE_SETTLED_HISTORY_MESSAGE =
  'This employee has submitted SA payroll history and cannot be deleted — mark them resigned instead.'

const BREAKS: Record<string, string> = {
  unpaired_start: 'leave a Start of Duty open with no End (or split one duty in two)',
  orphan_end: 'leave an End of Duty with no Start',
  day_off_over_open_duty: 'put a Day-Off over a duty that is still open',
}

/** The duty engine refused an Edit / retag / Trash because it would create a NEW timeline problem (G3): fixed copy naming what it would break.
 *  `kinds` are the AnomalyKind values of the created anomalies; an unknown kind falls back to the generic wording. */
export function guardedChangeRefusalMessage(kinds: readonly string[]): string {
  const named = [...new Set(kinds.map((k) => BREAKS[k]).filter((x): x is string => !!x))]
  const what = named.length > 0 ? named.join(' and ') : 'leave this duty incomplete'
  return `This change would ${what}. Nothing was changed — file the missing Start or End first, or ask a reviewer for a correction.`
}
