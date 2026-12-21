import { describe, expect, it, vi } from 'vitest'
import { claimEmailSend, releaseEmailClaim } from '../claim-email-send'
import { CLAIM_LEASE_MS, emailRetryDueFilter } from '../email-retry-policy'

const NOW = new Date('2027-03-02T01:00:00.000Z')

// a notifications update chain that records every filter it was given and answers with the rows / error the test sets
function recordingSb(answer: { data: unknown; error: unknown }) {
  const calls: [string, ...unknown[]][] = []
  const q: Record<string, unknown> = {}
  for (const m of ['eq', 'is', 'or']) q[m] = (...a: unknown[]) => { calls.push([m, ...a]); return q }
  q.select = (...a: unknown[]) => { calls.push(['select', ...a]); return Promise.resolve(answer) }
  q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(answer).then(res, rej)
  let patch: unknown
  const sb = { from: vi.fn(() => ({ update: (p: unknown) => { patch = p; return q } })) }
  return { sb, calls, patch: () => patch }
}

describe('claimEmailSend', () => {
  // Catches: a claim missing one condition: without the attempts match a run that read an old count claims a row another run already charged; without the unsent / due match it claims a row
  // that was delivered or is parked, so the claim no longer tells the two overlapping runs apart
  it('is one update that sets the lease and matches the id, unsent, the attempts read and still due', async () => {
    const { sb, calls, patch } = recordingSb({ data: [{ id: 'n1' }], error: null })
    const out = await claimEmailSend(sb, { id: 'n1', email_attempts: 4 }, NOW)
    const lease = new Date(NOW.getTime() + CLAIM_LEASE_MS).toISOString()
    expect(out).toEqual({ status: 'claimed', lease })
    expect(sb.from).toHaveBeenCalledWith('notifications')
    expect(patch()).toEqual({ email_retry_at: lease })
    expect(calls).toEqual(expect.arrayContaining([['eq', 'id', 'n1'], ['is', 'email_sent_at', null], ['eq', 'email_attempts', 4], ['or', emailRetryDueFilter(NOW)], ['select', 'id']]))
  })

  // Catches: a row that has never failed (attempts null / absent) not matching `email_attempts = 0`, so every fresh row is "lost" and no email goes out
  it('claims a row without an attempt count at 0', async () => {
    const { sb, calls } = recordingSb({ data: [{ id: 'n1' }], error: null })
    await claimEmailSend(sb, { id: 'n1', email_attempts: null }, NOW)
    expect(calls).toContainEqual(['eq', 'email_attempts', 0])
  })

  // Catches: a claim that matched nothing being taken for a win (the row is sent by both runs)
  it('reports lost when no row matches', async () => {
    const { sb } = recordingSb({ data: [], error: null })
    expect(await claimEmailSend(sb, { id: 'n1', email_attempts: 0 }, NOW)).toEqual({ status: 'lost' })
  })

  // Catches: a claim write that errors being taken for a win (sent without a claim) or throwing (the whole sweep stops)
  it('reports error, logging only the id, when the write errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = recordingSb({ data: null, error: { code: 'XX000', message: 'private detail' } })
    expect(await claimEmailSend(sb, { id: 'n1', email_attempts: 0 }, NOW)).toEqual({ status: 'error' })
    expect(spy).toHaveBeenCalledWith(expect.any(String), { notificationId: 'n1' })
    spy.mockRestore()
  })
})

describe('releaseEmailClaim', () => {
  // Catches: a release that clears a lease it does not own (another run's claim taken over this run's, or a failure's backoff time wiped), or a delivered row touched
  it('resets the retry time only while the row still holds this lease, unsent and at the attempts read', async () => {
    const { sb, calls, patch } = recordingSb({ data: null, error: null })
    await releaseEmailClaim(sb, { id: 'n1', email_attempts: 2 }, '2027-03-02T01:10:00.000Z')
    expect(patch()).toEqual({ email_retry_at: null })
    expect(calls).toEqual(expect.arrayContaining([['eq', 'id', 'n1'], ['is', 'email_sent_at', null], ['eq', 'email_attempts', 2], ['eq', 'email_retry_at', '2027-03-02T01:10:00.000Z']]))
  })
})
