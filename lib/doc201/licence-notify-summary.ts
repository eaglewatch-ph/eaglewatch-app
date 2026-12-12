// lib/doc201/licence-notify-summary.ts
//
// The client-safe half of "Notify now" (the licence lists): the cap, the per-guard statuses and the one result line the admin / supervisor
// reads after confirming. No server imports, so LicencesTable (a client component) can use the cap and the server action can build the line.

export const MAX_NOTIFY_NOW = 50

export type NotifyNowStatus =
  | 'sent' | 'queued' | 'failed' | 'not_eligible' | 'not_sent'
  | 'recently_sent' | 'already_queued' | 'out_of_scope' | 'no_recipient' | 'disabled'

export type NotifyNowResult = {
  employeeId: string
  status: NotifyNowStatus
  /** `sent` only: the guard's own account was reached. */
  guardDelivered?: boolean
  /** `sent` only: the supervisor or HR was reached. */
  oversightDelivered?: boolean
}

export const NOTIFY_NOW_BUSY_MESSAGE = 'The daily notice run is busy. Try again in a minute.'
export const NOTIFY_NOW_TOO_MANY_MESSAGE = `Notify at most ${MAX_NOTIFY_NOW} guards at a time.`
export const NOTIFY_NOW_FAILED_MESSAGE = 'Could not send the notices. Try again in a minute.'
/** Shown by the table when the call itself was rejected (network drop, deploy): fixed text, never the exception text (h34). */
export const NOTIFY_NOW_RETRY_TEXT = 'Could not send the notices — check your connection and try again. Nothing is sent twice within 24 hours.'

/** Statuses decided before anything was queued: the guard was refused (not an outcome of delivery). */
const REFUSED: readonly NotifyNowStatus[] = ['recently_sent', 'already_queued', 'not_eligible', 'out_of_scope', 'no_recipient', 'disabled']
export const isRefusedStatus = (s: NotifyNowStatus): boolean => REFUSED.includes(s)

const LINES: Array<[Exclude<NotifyNowStatus, 'sent'>, (n: number) => string]> = [
  ['queued', (n) => `${n} still sending — will go out with the next daily run (8 am).`],
  ['failed', (n) => `${n} could not be sent — try again tomorrow.`],
  ['recently_sent', (n) => `${n} already notified in the last 24 hours.`],
  ['already_queued', (n) => `${n} already waiting for the next daily run (8 am).`],
  ['not_eligible', (n) => `${n} not eligible (renewal in review or licence not due).`],
  ['not_sent', (n) => `${n} not sent (no account or email to reach for this notice).`],
  ['no_recipient', (n) => `${n} with no one to notify (no account, no supervisor and no HR).`],
  ['out_of_scope', (n) => `${n} not in your detachments.`],
  ['disabled', (n) => `${n} skipped — licence notices are switched off.`],
]

/** The non-empty parts, in a fixed order, joined by a space. */
export function summarizeNotifyNow(results: readonly NotifyNowResult[]): string {
  const parts: string[] = []
  const sent = results.filter((r) => r.status === 'sent')
  if (sent.length > 0) {
    const o = sent.filter((r) => r.oversightDelivered).length
    const g = sent.filter((r) => r.guardDelivered).length
    parts.push(`Sent for ${sent.length} guard${sent.length === 1 ? '' : 's'} (${o} to the supervisor or HR, ${g} on the guard's own account).`)
  }
  for (const [status, line] of LINES) {
    const n = results.filter((r) => r.status === status).length
    if (n > 0) parts.push(line(n))
  }
  return parts.join(' ')
}
