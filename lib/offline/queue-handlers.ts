// lib/offline/queue-handlers.ts
// Per-form replay-handler registry (spec §4.4). Server actions are
// `'use server'` exports callable from client modules, so each Phase-form's
// wiring (PR3b/PR3c) imports its action and registers a handler keyed by
// formId. The handler is the adapter that absorbs submit-shape diversity
// (redirect-FormData vs typed-object client-success vs dedup actions).
//
// PR3a ships the registry + the two error classifiers ONLY — no concrete
// handler is registered until a form is wired.

import type { QueueItem } from './queue'
import { accountGateQueueText } from '@/lib/auth/account-gate'

export type ReplayResult =
  | { ok: true; note?: string }                      // confirmed filed (incl. a caught NEXT_REDIRECT);
  //   `note` = nothing new was saved but the user should know why (e.g. the
  //   sound-off was already filed) — the runner keeps it as a 'noted' item
  | { ok: false; transient: true; error: string; retryAfterMs?: number; rateLimited?: true }   // network / 5xx / rate-limit — retry later; retryAfterMs = the server's own deadline, relative (#2491); rateLimited = the server refused with its rate-limit answer (the runner then holds the account's other rows of that form, #304)
  // validation / auth / dedup-rejected — stop, surface. confirmStart = the server asks which duty this queued End belongs to.
  | { ok: false; transient: false; error: string; confirmStart?: { id: string; submitted_at: string } }

/** Longest wait a server-named retry deadline may impose on a queued row (a bad or hostile value never parks it for good). */
export const MAX_SERVER_RETRY_MS = 60 * 60_000

/** A server `retryAfter` (seconds) as the runner's relative `retryAfterMs`, capped at MAX_SERVER_RETRY_MS; undefined when it is not a positive finite number. */
export function serverRetryMs(sec: unknown): number | undefined {
  return typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? Math.min(sec * 1000, MAX_SERVER_RETRY_MS) : undefined
}

/** `{ rateLimited: true }` only for the server's real rate-limit refusal (lib/rate-limit/wrap.ts rateLimitError: error 'rate_limit_exceeded'; the SA sound-off keeps its readable text in `error` and carries the same value in `code`) that names a usable deadline; "could not verify", network and signed-out answers never set it. */
export function rateLimitedFlag(res: { error?: string; code?: string } | null | undefined, retryAfterMs: number | undefined): { rateLimited?: true } {
  return (res?.error === 'rate_limit_exceeded' || res?.code === 'rate_limit_exceeded') && retryAfterMs !== undefined ? { rateLimited: true } : {}
}

/**
 * What the runner tells a handler about its own attempt. `isCurrent()` is false once the runner has stopped waiting for
 * this call (it timed out), the signed-in account is no longer the item's owner (or a sign-out is under way), or the
 * attempt's claim is no longer this tab's. A handler that would DISPATCH A SECOND REQUEST after its first answer (today
 * only soundoff's confirm re-submit) must ask first and return a transient failure instead: a detached handler still runs
 * to completion, and a second submit then would file under whatever cookie is current by then.
 */
export interface ReplayContext { isCurrent(): boolean }

/** `uploadedUrls` maps a PendingPhoto.field → the public URLs the runner just uploaded. */
export type QueueHandler = (
  item: QueueItem,
  uploadedUrls: Record<string, string[]>,
  ctx?: ReplayContext,
) => Promise<ReplayResult>

const handlers = new Map<string, QueueHandler>()

export function registerQueueHandler(formId: string, h: QueueHandler): void {
  handlers.set(formId, h)
}

export function getQueueHandler(formId: string): QueueHandler | undefined {
  return handlers.get(formId)
}

/** Test-only. */
export function _clearHandlersForTests(): void {
  handlers.clear()
}

/**
 * A thrown NEXT_REDIRECT. It usually means the action succeeded and called redirect() to the list page, BUT a redirect
 * to /login (a legacy no-user answer, #2034) saved nothing: check isSignedOutRejection (lib/auth/signed-out) first, and
 * treat only the rest as a save.
 */
export function isNextRedirect(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null &&
    typeof (e as { digest?: unknown }).digest === 'string' &&
    ((e as { digest: string }).digest).startsWith('NEXT_REDIRECT')
  )
}

/** Why a queued item the server answered 'signed out' stays queued: it is retried (on the backoff) once the phone is signed in again. */
export const SIGNED_OUT_REPLAY_ERROR = 'Signed out — will retry after you sign in.'

/**
 * The replay result for the middleware's account-gate answer (lib/auth/account-gate.ts, #716): nothing was saved, so the
 * item stays queued with its reason until the user or the office clears the block. Null for any other rejection.
 */
export function accountGateResult(e: unknown): ReplayResult | null {
  const error = accountGateQueueText(e)
  return error === null ? null : { ok: false, transient: true, error, retryAfterMs: 60_000 }
}

/** A network failure (offline / dropped mid-flight) — retry, don't surface as permanent. */
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof TypeError)) return false
  const m = e.message.toLowerCase()
  return (
    m.includes('failed to fetch') ||
    m.includes('networkerror') ||
    m.includes('load failed') ||      // Safari's wording
    m.includes('network request failed')
  )
}
