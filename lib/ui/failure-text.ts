// lib/ui/failure-text.ts
//
// Client-safe wording for house rule S (fixed, actionable failure sentences — never a caught value's text).
// Only the pure signed-out and account-gate modules are imported, no server-only: client components and the server half
// (lib/supabase/action-failure.ts, which re-exports the first two) share ONE source for the wording.
import { accountGateText } from '@/lib/auth/account-gate'
import { SIGNED_OUT_NOTE, isSignedOutRejection } from '@/lib/auth/signed-out'

/** A write/action that failed before it could have landed, or a non-write action. */
export const failedText = (verb: string): string => `${verb} failed — check your connection and try again.`

/** A write whose server-action call REJECTED (network drop, deploy, timeout) and may have landed. */
export const maybeDoneText = (verb: string, done: string): string => `${failedText(verb)} It may already be ${done}.`

/** A load/read that failed. */
export const loadFailedText = (what: string): string => `Couldn't load ${what} — reload and try again.`

/**
 * The sentence for a caught server-action rejection. A signed-out rejection (the middleware's 401 or a thrown signed-out
 * Error, lib/auth/signed-out.ts) gets the signed-out note, because "check your connection and try again" would send the
 * user round in circles. The middleware's account-gate answer (lib/auth/account-gate.ts, #716) says what is blocking,
 * from its own fixed list. Everything else keeps the caller's fixed `fallback` (house rule S: never the error's own text).
 */
export const actionFailureText = (err: unknown, fallback: string): string =>
  isSignedOutRejection(err) ? SIGNED_OUT_NOTE : accountGateText(err) ?? fallback
