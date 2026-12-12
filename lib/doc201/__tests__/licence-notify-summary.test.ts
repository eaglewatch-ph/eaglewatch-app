import { describe, expect, it } from 'vitest'
import { summarizeNotifyNow, type NotifyNowResult, type NotifyNowStatus } from '../licence-notify-summary'

const r = (status: NotifyNowStatus, over: Partial<NotifyNowResult> = {}): NotifyNowResult => ({ employeeId: `e-${Math.random()}`, status, ...over })

describe('summarizeNotifyNow', () => {
  it('a mix: sent (o=3, g=2) + recently_sent + not_eligible, in the table order', () => {
    const out = summarizeNotifyNow([
      r('sent', { oversightDelivered: true, guardDelivered: true }), r('sent', { oversightDelivered: true, guardDelivered: true }),
      r('sent', { oversightDelivered: true }), r('recently_sent'), r('not_eligible'),
    ])
    expect(out).toBe("Sent for 3 guards (3 to the supervisor or HR, 2 on the guard's own account). 1 already notified in the last 24 hours. 1 not eligible (renewal in review or licence not due).")
  })

  it('one guard is singular', () => {
    expect(summarizeNotifyNow([r('sent', { guardDelivered: true })])).toBe("Sent for 1 guard (0 to the supervisor or HR, 1 on the guard's own account).")
  })

  const single: Array<[Exclude<NotifyNowStatus, 'sent'>, string]> = [
    ['queued', '2 still sending — will go out with the next daily run (8 am).'],
    ['failed', '2 could not be sent — try again tomorrow.'],
    ['recently_sent', '2 already notified in the last 24 hours.'],
    ['already_queued', '2 already waiting for the next daily run (8 am).'],
    ['not_eligible', '2 not eligible (renewal in review or licence not due).'],
    ['not_sent', '2 not sent (no account or email to reach for this notice).'],
    ['no_recipient', '2 with no one to notify (no account, no supervisor and no HR).'],
    ['out_of_scope', '2 not in your detachments.'],
    ['disabled', '2 skipped — licence notices are switched off.'],
  ]
  for (const [status, line] of single) {
    it(`${status}`, () => { expect(summarizeNotifyNow([r(status), r(status)])).toBe(line) })
  }

  it('nothing at all is an empty line', () => { expect(summarizeNotifyNow([])).toBe('') })
})
