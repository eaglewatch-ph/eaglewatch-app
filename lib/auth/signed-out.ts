// lib/auth/signed-out.ts
// One shared definition of "the server found no signed-in user" for the offline-capable report forms (#2034, #2053).
// Pure (no next/server, no 'use client'/'server-only'), so the server actions, the middleware and the client-side queue
// can all import it.
//
// Why not redirect('/login'): Next's client reducer (server-action-reducer.js) rejects the action promise for an
// x-action-redirect AND THEN navigates, so the form unmounts and a guard's typed report is gone from the screen. Two
// answers carry "signed out" with no navigation:
//   - an action that throws an Error with a custom `digest` reaches the client as an Error carrying that digest
//     (create-error-handler.js keeps a user-set digest; the message is redacted in production);
//   - a 4xx `text/plain` response (what the middleware sends a server-action POST that has no session) makes the
//     reducer throw `new Error(await res.text())` before any navigation (server-action-reducer.js, "res.status >= 400").
// isSignedOut() accepts both, plus a legacy redirect('/login') digest (belt and braces).
//
// Two questions, two functions (#724):
//   - isSignedOutRejection(e): "did the server turn this call away before anything ran?" True for signed out AND for the
//     middleware's account-gate answer (./account-gate.ts: report overdue, login not active, training lock, account
//     unread). This is the re-read guard: skip the re-read, because it would land on /login or the gate's page and lose
//     what was typed. Show the sentence with actionFailureText (lib/ui/failure-text), never SIGNED_OUT_NOTE outright.
//   - isSignedOut(e): only "no signed-in user". For anything that says "you are signed out", shows the signed-out card,
//     stops as signed out, rethrows, or keeps a queued report with the sign-in reason.

import { accountGateText } from '@/lib/auth/account-gate'
import { isLoginRedirect } from '@/lib/http/redirect-digest'

/** The digest an action's signed-out Error carries. */
export const SIGNED_OUT_DIGEST = 'EW_SIGNED_OUT'

/** The plain-text body of the middleware's 401 for a signed-out server-action POST. Reads well if a generic surface shows it. */
export const SIGNED_OUT_BODY = 'You are signed out. Sign in again, then try again.'

/**
 * The wording every surface shows when an action was rejected as signed out and the page stays put (owner decision for
 * #2034 / R2-F2: nothing typed is lost, the user signs in in another tab and retries). Shown for ANY server action, not
 * just the offline forms: the middleware answers every session-less server-action POST with the 401 (see middleware.ts).
 */
export const SIGNED_OUT_NOTE = 'You are signed out. Sign in again in a new tab, then try again.'

/** The message of the Error throwSignedOut() throws. Server-side only (the client sees it redacted); Sentry ignores it by this text. */
export const SIGNED_OUT_ERROR_MESSAGE = 'Signed out.'

/** For a server action that found no signed-in user BEFORE writing anything. Never navigates the caller. */
export function throwSignedOut(): never {
  const e = new Error(SIGNED_OUT_ERROR_MESSAGE)
  ;(e as Error & { digest?: string }).digest = SIGNED_OUT_DIGEST
  throw e
}

/**
 * True when the server turned this server-action call away before anything ran (no signed-in user, or an account gate):
 * nothing was written, so do not re-read. NOT a licence to say "signed out": see isSignedOut.
 */
export function isSignedOutRejection(e: unknown): boolean {
  return isSignedOut(e) || accountGateText(e) !== null
}

/** True when `e` is the server saying "no signed-in user" for a server-action call. */
export function isSignedOut(e: unknown): boolean {
  if (e instanceof Error && e.message === SIGNED_OUT_BODY) return true // the middleware's text/plain 401
  if (e && typeof e === 'object' && (e as { digest?: unknown }).digest === SIGNED_OUT_DIGEST) return true
  return isLoginRedirect(e)
}
