// lib/supabase/action-failure.ts
//
// Server half of house rule S for a write that can fail two ways at once:
//   DEFINITE   the database refused the statement (a code on a real response): nothing changed, the page
//              needs no repaint, and the sentence may say why when the refusal is a deliberate business rule
//              (userFacingDbError passes P0001 / EWTnn / SGnnn, redacts the rest).
//   UNCERTAIN  the connection died around a write that may have COMMITTED (status 0, no code, 08xxx / 57Pxx /
//              PGRST00x — isDefiniteRefusal's complement) or the action threw after the write was issued: the
//              sentence says "It may already be <done>." and the result carries `uncertain: true` so the client
//              repaints exactly once (no revalidate ran on this path).
// An exception that is a known gate denial becomes the permission sentence; a NEXT_REDIRECT is rethrown; any
// other exception becomes the fixed sentence — never err.message.
//
// Breadcrumbs go straight to @sentry/nextjs (server) — NOT addBreadcrumbLazy, which is the browser SDK's lazy
// loader (see lib/supabase/user-facing-error.ts).
import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { failedText, maybeDoneText } from '@/lib/ui/failure-text'

export type ActionFailure = { error: string; uncertain?: true }

export const PERMISSION_DENIED = "You don't have permission to do that."

// The exact messages the lib/auth.ts gate family THROWS (a gate that RETURNS { ok: false, error } already hands the
// action a fixed sentence): requireAdmin / getAdminContext / requireUserEditPermission (admin role required, only
// the Super Admin can edit admin accounts), requireSupervisorOrAdmin, requireSaOrAdmin and the SA/supervisor/admin
// gate. Exact match only: a lookalike message is an ordinary exception and gets the fixed failure sentence.
// Kept in step with the file by lib/supabase/__tests__/gate-denials-census.test.ts, which reads every
// `throw new Error('Forbidden…')` literal in lib/auth.ts.
export const GATE_DENIALS: ReadonlySet<string> = new Set([
  'Forbidden: admin role required',
  'Forbidden: only the Super Admin can edit admin accounts',
  'Forbidden: supervisor or admin role required',
  'Forbidden: SA or admin role required',
  'Forbidden: SA, supervisor, or admin role required',
])

// The wording lives in the client-safe module so client components share it; re-exported so every server import keeps working.
export { failedText, maybeDoneText }

function note(category: string, message: string): void {
  try {
    Sentry.addBreadcrumb({ category, message, level: 'warning' })
  } catch {
    // Best-effort — this runs on an error path and must never turn a failure into a throw.
  }
}

/** Classify a returned `{ error, status }` from a WRITE. `refused` is the fixed sentence for a definite refusal. */
export function writeFailure(
  error: { code?: string; message?: string },
  status: number | undefined,
  o: { verb: string; done: string; refused: string },
): ActionFailure {
  if (isDefiniteRefusal(error, status)) return { error: userFacingDbError(error, o.refused) }
  note('action.uncertain', typeof error?.code === 'string' && error.code ? error.code : 'unknown')
  return { error: maybeDoneText(o.verb, o.done), uncertain: true }
}

/** Classify an exception caught by an action's `catch`. `wrote` = the first write has been ISSUED. */
export function thrownFailure(e: unknown, o: { verb: string; done: string; wrote: boolean }): ActionFailure {
  const err = e as { digest?: unknown; message?: unknown } | null | undefined
  if (typeof err?.digest === 'string' && err.digest.startsWith('NEXT_REDIRECT')) throw e
  // A no-user throw (throwSignedOut) is control flow, not a failure: rethrow so the client reads "signed out" (#2034).
  if (isSignedOutRejection(e)) throw e
  if (typeof err?.message === 'string' && GATE_DENIALS.has(err.message)) return { error: PERMISSION_DENIED }
  note('action.threw', o.wrote ? 'after-write' : 'before-write')
  return o.wrote ? { error: maybeDoneText(o.verb, o.done), uncertain: true } : { error: failedText(o.verb) }
}
