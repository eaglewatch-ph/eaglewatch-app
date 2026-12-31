// lib/offline/offline-save-error.ts
// Turns a submit failure into the sentence the guard actually needs.
//
// WHY THIS EXISTS. `enqueue()` can fail for three unrelated reasons (four
// with the account mismatch) and, until this file, none reached the guard. Every form calling
// submitWithOfflineFallback caught the throw in a generic handler and showed
// "Something went wrong. Please try again." — so a guard whose browser blocks
// site data filed a report, had it silently refused, and was invited to retry
// an action that can never succeed. (The older note in
// submit-with-offline-fallback.ts claimed callers surfaced a "Storage full"
// message. No caller ever did; grep QUEUE_FULL and the only hits were the
// throw and that note.)
//
// The causes need different advice (a transient failure that repeats, #2022, is the fifth case: see QUEUE_STUCK_MESSAGE):
//   • site data blocked → change a browser setting. Free space is irrelevant.
//   • quota exhausted   → free space, or get online and drain the queue.
//   • transient failure → nothing to change: the connection to the phone's
//     storage dropped and a second tap saves (#1983). Sending this guard to
//     browser settings would be wrong advice for a fault that is already gone.
//   • stuck             → the same transient failure twice or more in a row: some never clear until a reload, and a
//     reload offline can lose photos that are not in the draft, so the advice is to keep the page open and send the
//     report once there is signal (the online send never touches the phone's storage).
// Wording matches components/SiteDataBlockedBanner, which is already on screen
// (inline variant, app/dashboard/layout.tsx) whenever the first case is true —
// so the two agree instead of contradicting each other.

import { accountGateText } from '@/lib/auth/account-gate'
import { OfflineQueueError, type OfflineQueueFailure } from './queue'
import { SignedOutError } from './signed-out-error'

/** The generic fallback the forms already used — kept for non-queue failures. */
export const SUBMIT_FAILED_MESSAGE = 'Something went wrong. Please try again.'

/** Site data blocked: nothing can be saved on this phone until a setting changes. */
export const QUEUE_UNAVAILABLE_MESSAGE =
  'This browser is blocking Eaglewatch site data, so this report cannot be saved on the phone. ' +
  'Allow cookies and site data for this site (see “How to fix” in the amber notice at the top), then try again.'

/** Transient failure (a connection that was live dropped and its reopen failed): nothing is blocked, a second tap can save. */
export const QUEUE_RETRY_MESSAGE =
  'Could not save this report on the phone just now. Your report is still here, so try again.'

/** The transient failure came back (the second consecutive one onward, #2022): stop promising a tap will save; never say reload. */
export const QUEUE_STUCK_MESSAGE =
  "This phone still can't save the report. Your report is still here: keep this page open and send it when you have signal."

/** Real quota failure: the phone is out of room. */
export const QUEUE_FULL_MESSAGE =
  'This phone has no room left to save the report. ' +
  'Connect to the internet to send the reports already saved here, or free up space, then try again.'

/** The item names another account than the one signed in on this phone (A7): nothing was saved. */
export const NOT_SIGNED_IN_AS_OWNER_MESSAGE =
  'This report belongs to a different account than the one signed in on this phone, so it was not saved. ' +
  'Connect to the internet, sign in again and re-open the form.'

/** The online send was redirected to sign-in (#2034): the server saved nothing and the report is still on the form. */
export const SIGNED_OUT_MESSAGE =
  'You are signed out, so this report was not sent. Your report is still here: keep this page open, sign in again in a new tab, then come back and send it.'

/**
 * Message for a submit that threw. Anything that is not an
 * {@link OfflineQueueError} keeps the generic text the form showed before —
 * pass `fallback` where a form words that differently (the guard sound-off
 * form says "Your sound-off couldn't be sent"), so this change stays confined
 * to the cases it can actually explain.
 */
export function offlineSaveErrorMessage(
  err: unknown,
  fallback: string = SUBMIT_FAILED_MESSAGE,
): string {
  if (err instanceof SignedOutError) return SIGNED_OUT_MESSAGE
  const gate = accountGateText(err) // the online send was refused because of the account (#716): say which
  if (gate) return gate
  if (err instanceof OfflineQueueError) {
    // Every reason is listed: a new one must be worded here (the `never` check fails the build otherwise), not
    // fall into the quota text by default.
    const reason: OfflineQueueFailure = err.reason
    switch (reason) {
      case 'NOT_SIGNED_IN_AS_OWNER': return NOT_SIGNED_IN_AS_OWNER_MESSAGE
      case 'QUEUE_UNAVAILABLE': return QUEUE_UNAVAILABLE_MESSAGE
      case 'QUEUE_RETRY': return QUEUE_RETRY_MESSAGE
      case 'QUEUE_STUCK': return QUEUE_STUCK_MESSAGE
      case 'QUEUE_FULL': return QUEUE_FULL_MESSAGE
      default: {
        const unreachable: never = reason
        return unreachable
      }
    }
  }
  return fallback
}
