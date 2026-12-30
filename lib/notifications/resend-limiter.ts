// lib/notifications/resend-limiter.ts
//
// Shared Resend API gate: paces every outgoing Resend call and retries on
// 429, so notification bursts drain at a safe rate instead of dropping.
//
// Why: the fan-out helpers send with Promise.all(emails.map(sendEmail)) —
// a ~106-recipient digest or a 60-admin nudge fires all requests at once,
// blowing straight through Resend's ~10 requests/second account limit.
// On Aug 5 Vercel logged 62× "Resend API error 429" and those emails were
// silently dropped (the 429 path logs status='failed' and gives up).
//
// Two layers, both process-local:
//   1. acquireResendSlot() — a FIFO pacing gate that guarantees a minimum
//      gap between Resend calls in this runtime instance. Reservation is
//      synchronous (single-threaded JS), so concurrent Promise.all callers
//      each get a distinct, ordered slot. Vercel Fluid Compute shares the
//      instance across concurrent requests, so one instance's bursts are
//      fully serialized; separate instances can still collide, which is
//      what the retry layer absorbs.
//   2. fetchResendWithRetry() — wraps fetch and retries ONLY on 429
//      (rate-limited requests were definitively not accepted, so retrying
//      can never duplicate an email — unlike 5xx, where the send may have
//      gone through and a retry could double-deliver). Honors Retry-After
//      when Resend supplies it, exponential backoff otherwise.
//
// The pace defaults to 8 req/s — safety margin under the 10 rps account
// limit — and is tunable without a deploy via RESEND_MAX_RPS.

const MAX_RPS = Number(process.env.RESEND_MAX_RPS) || 8
const MIN_GAP_MS = Math.ceil(1000 / MAX_RPS)
const MAX_ATTEMPTS = 4
// Defaults for a send that states no bound of its own (#3208): one provider reply must not outlive a 60-s cron route.
const DEFAULT_MAX_WAIT_MS = 10_000
const DEFAULT_ATTEMPT_TIMEOUT_MS = 20_000

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// Timestamp of the next free send slot. Module-level so every sender in the
// instance (notifications sendEmail + incident sendIncidentEmail) shares one
// budget — Resend's limit is per API key, not per code path.
let nextSlotAt = 0

/** Reserve the next send slot and wait until it arrives. With `notAfter`, a slot that would start at or after it is NOT reserved and nothing sleeps:
 *  resolves false (the caller is too late); resolves true once a slot is held. */
export async function acquireResendSlot(notAfter?: number): Promise<boolean> {
  const now = Date.now()
  const slot = Math.max(now, nextSlotAt)
  if (notAfter !== undefined && slot >= notAfter) return false
  nextSlotAt = slot + MIN_GAP_MS
  const wait = slot - now
  if (wait > 0) await sleep(wait)
  return true
}

/** Test-only: reset the pacing gate so tests don't inherit earlier slots. */
export function _resetResendSlotForTests(): void {
  nextSlotAt = 0
}

function retryDelayMs(response: Response, attempt: number): number {
  const retryAfter = Number(response.headers.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return retryAfter * 1000
  }
  // 1s, 2s, 4s + jitter so simultaneous instances don't re-collide in sync.
  return 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250)
}

/** Optional bounds for a send that holds a lease (the Critical Incident send claim) or must end before a route limit. A send with
 *  NO `notAfter` still gets defaults: a single Retry-After / backoff wait above 10 s returns the last 429 instead of sleeping,
 *  and each fetch aborts after 20 s unless `attemptTimeoutMs` says otherwise. */
export type ResendBounds = {
  /** Local epoch ms. No provider attempt STARTS at or after it; a Retry-After sleep that would cross it returns the last 429
   *  instead (a failed send). Before the FIRST attempt there is no response to return, so that case throws. */
  notAfter?: number
  /** Abort each provider fetch after this many ms (a hung connection must not outlive the lease). Default 20 s. Either one is
   *  shortened to the time left before `notAfter` when that is tighter. */
  attemptTimeoutMs?: number
}

/**
 * POST to the Resend API through the pacing gate, retrying on 429.
 * Returns the final Response (which may still be a 429 after MAX_ATTEMPTS —
 * callers keep their existing !response.ok failure handling). Network throws
 * propagate exactly as before; only rate-limit responses are retried.
 */
export async function fetchResendWithRetry(
  url: string,
  init: RequestInit,
  bounds: ResendBounds = {},
): Promise<Response> {
  const { notAfter, attemptTimeoutMs } = bounds
  let response: Response | undefined
  let attempt = 1
  for (;;) {
    const slotHeld = await acquireResendSlot(notAfter)
    if (!slotHeld || (notAfter !== undefined && Date.now() >= notAfter)) {
      if (response) return response
      throw new Error('Email send deadline passed before the provider call')
    }
    // Never past `notAfter`, also for a caller's own timeout: a retry that starts just before it must not outlive the action.
    const timeoutMs = Math.max(1, Math.min(attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS, notAfter === undefined ? Infinity : notAfter - Date.now()))
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    if (response.status !== 429 || attempt >= MAX_ATTEMPTS) return response
    const delay = retryDelayMs(response, attempt)
    if (notAfter !== undefined ? Date.now() + delay >= notAfter : delay > DEFAULT_MAX_WAIT_MS) return response
    await sleep(delay)
    attempt += 1
  }
}
