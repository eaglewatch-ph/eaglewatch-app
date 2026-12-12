'use client'

// Browser side of the upload-token fallback (route: app/api/storage/upload-token/route.ts). A plain `fetch` that can
// be ABORTED, deliberately not a Server Action: Next runs actions through one client queue, so a hung action would
// hold up every later token request and the form's own Submit, and a timeout could only reject a wrapper around it.
//
// Single flight: concurrent callers (a multi-photo pick, the offline drain) share ONE in-flight request, PER expected
// user (shared phones: callers expecting different accounts never share a request, and a token whose verified userId
// is not the expected one is refused). Nothing is
// cached once it settles, so an account swap can never be handed the previous user's token. Each caller keeps its own
// timeout and abort for its OWN wait; the shared request is cancelled only when no caller is left waiting (or at
// SERVER_TOKEN_TIMEOUT_MS from its start, so a stuck request cannot be kept alive by late joiners).

import { addBreadcrumbLazy, getSentryAuthGeneration, setSentryUserIdIfUnknown } from '@/lib/monitoring/sentry-lazy'
import { reportUploadRecovery, type UploadRecoveryTag } from '@/lib/monitoring/report-upload-recovery'
import { getAuthLockHang, subscribeAuthLockHang } from '@/lib/supabase/auth-lock-health'
import { isBlankUserId, noteMissingUserId } from '@/lib/storage/missing-user-id'

export const SERVER_TOKEN_URL = '/api/storage/upload-token'
export const SERVER_TOKEN_TIMEOUT_MS = 15_000
// After getSession() has TIMED OUT the auth lock is likely stuck for a while: skip the browser lookup for this long
// (go straight to the server token) instead of making every upload / Retry wait the full session timeout again.
export const SESSION_SKIP_WINDOW_MS = 60_000

let skipSessionUntil = 0
export const shouldSkipBrowserSession = () => Date.now() < skipSessionUntil
// The window is closed in ONE place: on the falling edge of the auth-lock hang flag (every note withdrawn, i.e. every
// getSession() that caused one has settled, so it was only slow). Whoever records the hang (an upload, the return probe,
// a realtime feed) therefore needs no clean-up of its own, and the outcome does not depend on which note settles last.
// The same function reference makes the subscription idempotent, so every window opening can (re)assert it.
function closeWindowWhenFlagFalls(): void {
  if (!getAuthLockHang()) skipSessionUntil = 0
}
export const noteSessionTimedOut = () => {
  subscribeAuthLockHang(closeWindowWhenFlagFalls)
  skipSessionUntil = Date.now() + SESSION_SKIP_WINDOW_MS
}

export type ServerTokenResult = { token: string } | 'failed' | 'timeout' | 'aborted' | 'user-mismatch'
// INTERNAL only: fetch itself threw, so there was no response at all (cause undetermined), as opposed to 'failed' = the server (or a login
// redirect) answered with a refusal. Split by what the device itself reported: 'offline' = navigator.onLine was false (the phone says it has
// no connection); 'unreachable' = no response although the phone believed it was online (usually weak signal, but also DNS/TLS, a reset at
// the host or the page navigating away: a spike across many users means check the host). They exist to tag the three apart in Sentry
// (server_offline / server_unreachable vs server_failed, EWIAPP-3H); fetchServerToken still hands callers 'failed' for all, so no upload
// code changes behaviour.
type TokenOutcome = ServerTokenResult | 'offline' | 'unreachable'
type NoResponse = 'offline' | 'unreachable'

// `userId` = the server-verified account from the reply (a string, else undefined); internal, never handed to callers.
type TokenGrant = { token: string; userId?: string }

interface Flight {
  ac: AbortController
  waiters: number
  settled: boolean
  timedOut: boolean
  /** Sentry auth generation when the request STARTED: a sign-in/out since then voids seeding the reply's account. */
  authGen: number
  promise: Promise<TokenGrant | 'failed' | NoResponse | 'timeout' | 'user-mismatch'>
}

// Keyed by the caller's expected userId ('' = unknown, the pre-guard behaviour).
const flights = new Map<string, Flight>()

async function requestToken(signal: AbortSignal, expectedUserId?: string): Promise<TokenGrant | 'failed' | NoResponse | 'user-mismatch'> {
  let res: Response
  try {
    res = await fetch(SERVER_TOKEN_URL, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      // A signed-out caller gets middleware's redirect to /login: never follow it, that is a failure.
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal,
    })
  } catch {
    // fetch threw (TypeError "Failed to fetch", or our own abort): no response at all; the device's own word on connectivity splits it
    return typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'unreachable'
  }
  try {
    if (res.type === 'opaqueredirect' || !res.ok) return 'failed'
    const body: unknown = await res.json() // a non-JSON reply (an HTML login page) throws -> failure
    const reply = body && typeof body === 'object' ? (body as { ok?: unknown; token?: unknown; userId?: unknown }) : null
    if (!(reply?.ok === true && typeof reply.token === 'string' && reply.token)) return 'failed'
    if (expectedUserId !== undefined && reply.userId !== expectedUserId) return 'user-mismatch'
    return { token: reply.token, userId: typeof reply.userId === 'string' && reply.userId ? reply.userId : undefined }
  } catch {
    return 'failed'
  }
}

function join(key: string, expectedUserId?: string): Flight {
  let flight = flights.get(key)
  if (!flight) {
    const ac = new AbortController()
    const f: Flight = { ac, waiters: 0, settled: false, timedOut: false, authGen: getSentryAuthGeneration(), promise: undefined as never }
    const timer = setTimeout(() => { f.timedOut = true; ac.abort() }, SERVER_TOKEN_TIMEOUT_MS)
    f.promise = requestToken(ac.signal, expectedUserId).then((r) => {
      clearTimeout(timer)
      f.settled = true
      if (flights.get(key) === f) flights.delete(key)
      // Our own timeout aborts fetch, which then throws: that is a timeout whether it surfaced as offline, unreachable or failed.
      return (r === 'failed' || r === 'offline' || r === 'unreachable') && f.timedOut ? 'timeout' : r
    })
    flight = f
    flights.set(key, f)
  }
  flight.waiters++
  return flight
}

const CRUMB = { failed: 'server:failed', offline: 'server:offline', unreachable: 'server:unreachable', timeout: 'server:timeout', 'user-mismatch': 'server:user-mismatch' } as const
// Same outcomes as a deduped Sentry warning (breadcrumbs alone never transmit); fixed enum, see report-upload-recovery.ts.
const RECOVERY_TAG: Record<keyof typeof CRUMB, UploadRecoveryTag> = {
  failed: 'server_failed', offline: 'server_offline', unreachable: 'server_unreachable', timeout: 'server_timeout', 'user-mismatch': 'user_mismatch',
}

/** Ask the server for the caller's own access token. Never rejects. `aborted` = the caller's `signal` fired.
 *  `expectedUserId` omitted = no account to check; passed but empty/blank fails closed ('failed', no request). */
export function fetchServerToken(signal?: AbortSignal, expectedUserId?: string): Promise<ServerTokenResult> {
  if (signal?.aborted) return Promise.resolve('aborted')
  if (isBlankUserId(expectedUserId)) {
    noteMissingUserId('server:missing-user-id')
    return Promise.resolve('failed')
  }
  const key = expectedUserId ?? ''
  const f = join(key, expectedUserId)
  return new Promise<ServerTokenResult>((resolve) => {
    let left = false
    const onAbort = () => leave('aborted')
    const timer = setTimeout(() => leave('timeout'), SERVER_TOKEN_TIMEOUT_MS)
    function leave(r: Exclude<TokenOutcome, { token: string }> | TokenGrant) {
      if (left) return
      left = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      // Last one out cancels the request (frees the connection); a settled flight needs no cancelling.
      if (--f.waiters === 0 && !f.settled) {
        if (flights.get(key) === f) flights.delete(key)
        f.ac.abort()
      }
      if (r !== 'aborted') {
        addBreadcrumbLazy('upload.token', typeof r === 'string' ? CRUMB[r] : 'server:ok')
        // The account for the event's user.id (#2206): the verified one after a grant, else the one the caller expected.
        reportUploadRecovery(typeof r === 'string' ? RECOVERY_TAG[r] : 'server_ok', typeof r === 'string' ? expectedUserId : r.userId ?? expectedUserId)
        if (typeof r !== 'string' && r.userId) setSentryUserIdIfUnknown(r.userId, f.authGen)
      }
      // callers never see the internal split, nor the verified id (their result stays `{ token }`)
      resolve(typeof r === 'string' ? (r === 'offline' || r === 'unreachable' ? 'failed' : r) : { token: r.token })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    void f.promise.then(leave)
  })
}

/** Test seam: forget any in-flight request and the skip window. */
export function resetUploadTokenState(): void {
  skipSessionUntil = 0
  for (const f of flights.values()) f.ac.abort()
  flights.clear()
}
