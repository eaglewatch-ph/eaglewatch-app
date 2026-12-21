// lib/notifications/email-retry-policy.ts
// Pure: the retry schedule of the notification email sweeps (process-notification-emails, seven-day-deliver). A hard send failure used to leave the row
// unstamped and first in line, so 50 permanently failing rows blocked every newer email. Now each failure counts (`notifications.email_attempts`) and
// pushes the next try out (`email_retry_at`); the 5th failure gives up (the row stays `email_sent_at is null`, is never selected again).

export const MAX_EMAIL_ATTEMPTS = 5

const MIN = 60_000
// the wait after failed attempt n (index n - 1): 30 min, 2 h, 6 h, 12 h
const RETRY_DELAYS_MS = [30 * MIN, 120 * MIN, 360 * MIN, 720 * MIN]

/** What to write on a row whose send just failed, given how many failed attempts it had BEFORE this one. */
export function nextEmailAttempt(previousAttempts: number, now: Date): { attempts: number; retryAt: string | null; gaveUp: boolean } {
  const attempts = Math.max(0, Math.floor(previousAttempts)) + 1
  if (attempts >= MAX_EMAIL_ATTEMPTS) return { attempts, retryAt: null, gaveUp: true }
  return { attempts, retryAt: new Date(now.getTime() + RETRY_DELAYS_MS[attempts - 1]).toISOString(), gaveUp: false }
}

/** The PostgREST `.or()` value that keeps rows due now (never tried, or the wait is over). ISO timestamps carry no comma or parenthesis. */
export function emailRetryDueFilter(now: Date): string {
  return `email_retry_at.is.null,email_retry_at.lte.${now.toISOString()}`
}

// How long a sweep's claim on a row lasts (claim-email-send.ts): far longer than one send, short enough that a claim a run abandoned by dying mid-send makes the row due
// again on a later run, with no attempt charged.
export const CLAIM_LEASE_MS = 10 * MIN
