// The sentences HR's address actions answer with, and the database-code mapping. Plain data, so a "use server" file does not export it and the
// tests can read the exact words. A code is never shown: every refusal goes through sentenceForCode.

export const NOT_ADMIN = 'Only an admin can do this.'
export const STALE_ADDRESS = "This guard's address changed since you opened the page. Refresh and try again."
export const BUSY = 'The guard list is being updated. Please try again in a minute.'
export const SAVE_FAILED = 'Could not save. Please try again.'

export type CaseRuling = 'keep_old' | 'accept_flagged' | 'typed' | 'address_correct'
export type DirectRuling = 'confirm' | 'keep_old' | 'typed'

const SQL_MESSAGES: Record<string, string> = {
  stale: STALE_ADDRESS,
  stale_decision: 'This update was already handled by someone else. Refresh the page.',
  bad_city: 'That city is not in the city list. Pick one from the list.',
  bad_ruling: "That choice isn't available for this case. Refresh the page and try again.",
  bad_input: 'Check the address you typed: the street is required, and each line must be short enough.',
  not_allowed: NOT_ADMIN,
  own_update: "You can't rule on your own address.",
  not_needs_hr: 'A supervisor can still check this update. Refresh the page.',
  not_found: 'This case was not found. Refresh the page.',
  wrong_status: 'This case was already closed. Refresh the page.',
  not_newest: 'The guard sent a newer update. Refresh the page.',
  case_open: 'This guard already has an open flag. Rule on it from the Open flags list.',
}

/** The three code families of a database refusal, as one sentence. A busy or deadlocked write is "busy"; anything unknown is a generic save failure. */
export function sentenceForCode(code: string | undefined): string {
  return (code && SQL_MESSAGES[code]) || SAVE_FAILED
}


/** Busy (lock timeout 55P03, statement timeout 57014) and deadlock (40P01) all read as "try again in a minute". */
export function isBusy(code: string | undefined): boolean {
  return code === '55P03' || code === '57014' || code === '40P01'
}
