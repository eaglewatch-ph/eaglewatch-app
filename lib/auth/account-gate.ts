// lib/auth/account-gate.ts
// One shared definition of "the server refused this send because of the account" for the offline-capable report forms
// (#716): accessibility report overdue, login turned off or pending, training hard lock. The sibling of ./signed-out.ts.
// Pure (no next/server, no 'use client'/'server-only'), so the middleware and the client-side queue can both import it.
//
// A queued or online server-action POST must not be redirected to the gate's page: Next's client cannot read what comes
// back and rejects with "An unexpected response was received from the server.", which failed a queued report for good.
// The middleware answers it with a 4xx/5xx `text/plain` body instead (as for signed out), which the client reducer
// throws as `new Error(body)` before any navigation. Each body is matched EXACTLY.

export const ACCESSIBILITY_DUE_BODY = 'Your accessibility report is due. File it first, then try again.'
export const LOGIN_NOT_ACTIVE_BODY = 'This login is not active. Ask the office to turn it on, then try again.'
export const TRAINING_LOCK_BODY = 'Finish your required training first, then try again.'
/** The middleware could not read the account (503): nothing is known to be wrong with it. */
export const ACCOUNT_UNREAD_BODY = 'Could not check your account just now. Try again in a moment.'

export type AccountGateBody =
  | typeof ACCESSIBILITY_DUE_BODY
  | typeof LOGIN_NOT_ACTIVE_BODY
  | typeof TRAINING_LOCK_BODY
  | typeof ACCOUNT_UNREAD_BODY

/** Why the report is still waiting, as the offline hub shows it (the pending list appends " Retrying automatically after <time>."). */
const QUEUE_TEXT: Record<AccountGateBody, string> = {
  [ACCESSIBILITY_DUE_BODY]: 'File your accessibility report first. This report is still saved on this phone.',
  [LOGIN_NOT_ACTIVE_BODY]: 'This login is not active. Ask the office to turn it on. This report is still saved on this phone.',
  [TRAINING_LOCK_BODY]: 'Finish your required training first. This report is still saved on this phone.',
  [ACCOUNT_UNREAD_BODY]: 'Could not check your account just now.',
}

/**
 * Is this stored queue text one of the answers that mean the ACCOUNT blocks the report (#724)? It is the queue wording, or the
 * gate body itself when an action returned it (the guard UIR filing gate). The account-unread answer is not: nothing is known
 * to be wrong with the account.
 */
export function isAccountBlockQueueText(text: string): boolean {
  return Object.entries(QUEUE_TEXT).some(([body, shown]) => body !== ACCOUNT_UNREAD_BODY && (shown === text || body === text))
}

/** The body, when `e` is the middleware's account-gate answer to a server-action call; else null. */
export function accountGateText(e: unknown): AccountGateBody | null {
  return e instanceof Error && Object.prototype.hasOwnProperty.call(QUEUE_TEXT, e.message) ? (e.message as AccountGateBody) : null
}

/** The offline queue's wording for the same answer; else null. */
export function accountGateQueueText(e: unknown): string | null {
  const body = accountGateText(e)
  return body === null ? null : QUEUE_TEXT[body]
}
