// The words the viewer sees for a refused 7th-day write, keyed by the SQLSTATE the seven_day_* functions raise on purpose.
// Everything else (and every network failure) gets the generic retry sentence; nothing from the database is echoed (h34).

export const SEVEN_DAY_GENERIC_ERROR = 'Could not save. Try again.'
export const SEVEN_DAY_REASON_ERROR = 'Reason must be 10–1000 characters.'
export const SEVEN_DAY_NOTE_ERROR = 'Note must be 10–1000 characters.'

const ERROR_TEXT: Readonly<Record<string, string>> = {
  '42501': "You can't do this for this case.",
  P0403: 'You submitted this reason — another approver must decide.',
  P0002: 'This case is no longer available. Refresh and try again.',
  P0409: 'This case changed since you opened it. Refresh and try again.',
  '22023': SEVEN_DAY_REASON_ERROR,
}

export function sevenDayErrorText(code: unknown): string {
  return typeof code === 'string' && Object.hasOwn(ERROR_TEXT, code) ? ERROR_TEXT[code] : SEVEN_DAY_GENERIC_ERROR
}

export const SEVEN_DAY_NOTHING_APPROVED = 'Nothing was approved.'
export const SEVEN_DAY_NOTHING_RETURNED = 'Nothing was returned.'
export const SEVEN_DAY_TICK_CHANGED = 'Changed since you ticked it. Check it and tick it again.'

const APPROVE_REFUSALS: Readonly<Record<string, string>> = {
  '42501': ERROR_TEXT['42501'],
  P0403: ERROR_TEXT.P0403,
  P0002: ERROR_TEXT.P0002,
  P0409: SEVEN_DAY_TICK_CHANGED,
  '22023': SEVEN_DAY_TICK_CHANGED,
}

/** The words for a case of a bulk approve or bulk return the database refused (nothing of it was saved). Null = not a code it raises on purpose: the case may have been saved. */
export function sevenDayApproveRefusal(code: unknown): string | null {
  return typeof code === 'string' && Object.hasOwn(APPROVE_REFUSALS, code) ? APPROVE_REFUSALS[code] : null
}

export const SEVEN_DAY_NOTHING_SENT = 'Nothing was sent.'
export const SEVEN_DAY_ALREADY_SENT = 'Changed since you opened it, or already sent. Check it in the list.'
export const SEVEN_DAY_CANT_FILE = "You can't file a reason for this case."

const FILE_REFUSALS: Readonly<Record<string, string>> = {
  '42501': SEVEN_DAY_CANT_FILE,
  P0002: ERROR_TEXT.P0002,
  P0409: SEVEN_DAY_ALREADY_SENT,
  '22023': SEVEN_DAY_ALREADY_SENT,
}

/** The same for a case of a bulk filing. */
export function sevenDayFileRefusal(code: unknown): string | null {
  return typeof code === 'string' && Object.hasOwn(FILE_REFUSALS, code) ? FILE_REFUSALS[code] : null
}
