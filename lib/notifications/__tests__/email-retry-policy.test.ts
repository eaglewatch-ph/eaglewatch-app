import { describe, expect, it } from 'vitest'
import { emailRetryDueFilter, MAX_EMAIL_ATTEMPTS, nextEmailAttempt } from '../email-retry-policy'

const NOW = new Date('2027-03-02T01:00:00.000Z')

describe('email retry schedule', () => {
  // failure caught: a wrong wait (a retry storm against a provider that is down, or a wait so long that a mail goes out a day late) or a 6th attempt
  it.each([
    [0, 1, 30, false],
    [1, 2, 120, false],
    [2, 3, 360, false],
    [3, 4, 720, false],
    [4, 5, null, true],
    [9, 10, null, true],
  ])('after %i earlier failures the failure counts as attempt %i, waits %s minutes, gives up: %s', (prev, attempts, waitMin, gaveUp) => {
    const r = nextEmailAttempt(prev, NOW)
    expect(r.attempts).toBe(attempts)
    expect(r.gaveUp).toBe(gaveUp)
    expect(r.retryAt).toBe(waitMin === null ? null : new Date(NOW.getTime() + waitMin * 60_000).toISOString())
  })
  it('limits to 5 attempts and filters on due rows with a comma-free timestamp', () => {
    expect(MAX_EMAIL_ATTEMPTS).toBe(5)
    expect(emailRetryDueFilter(NOW)).toBe('email_retry_at.is.null,email_retry_at.lte.2027-03-02T01:00:00.000Z')
  })
})
