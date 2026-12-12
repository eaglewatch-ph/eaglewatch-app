import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The retry queue's scheduling rules (#2288). Each case names the production failure it guards.

const h = vi.hoisted(() => ({ inserts: [] as Record<string, unknown>[], insertError: null as unknown, likes: [] as string[], queued: [] as { idempotency_key: string | null; to_email?: string }[], selectError: null as unknown }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({
    insert: async (row: Record<string, unknown>) => { h.inserts.push(row); return { error: h.insertError } },
    select: () => ({ like: (_c: string, p: string) => { h.likes.push(p); return { gt: async () => ({ data: h.queued, error: h.selectError }) } } }),
  }) }),
}))

import { enqueueEmailRetry, planEmailRetry, recipientsAlreadyQueued } from '../email-retry'

const args = { to: 'b@x.ph', subject: 's', html: '<p>h</p>', idempotencyKey: 'k:b:1', log: { source: 'admin', kind: 'x.kind' } }
const NOW = new Date('2026-12-05T10:00:00.000Z')
const who = (id: string) => ({ id, email: `${id}@x.ph` })

describe('planEmailRetry', () => {
  it('a daily-quota failure waits for the provider day to roll over: after the next UTC midnight, never sooner (no hammering on a quota-out day)', () => {
    for (const error of ['Resend 429: {"name":"daily_quota_exceeded"}', 'Resend 429: You have reached your daily email sending quota']) {
      const plan = planEmailRetry(error, 0, NOW, () => 0)
      expect(plan.retry).toBe(true)
      if (plan.retry) {
        expect(plan.at.getTime()).toBeGreaterThan(Date.parse('2026-12-06T00:00:00.000Z'))
        expect(plan.at.getTime()).toBeLessThanOrEqual(Date.parse('2026-12-06T00:11:00.000Z'))
      }
    }
  })
  it('a daily-quota failure just before midnight still lands on the NEXT midnight', () => {
    const plan = planEmailRetry('Resend 429: daily_quota_exceeded', 1, new Date('2026-12-05T23:59:30.000Z'), () => 0.5)
    expect(plan.retry && plan.at.toISOString().startsWith('2026-12-06T00:0')).toBe(true)
  })
  it('a monthly-quota failure is not retried: the account is out until the plan renews', () => {
    expect(planEmailRetry('Resend 429: monthly_quota_exceeded', 0, NOW)).toEqual({ retry: false })
  })
  it('any other failure backs off 15 min, then 1 h, then 4 h, and is abandoned on the 4th failed attempt', () => {
    const at = (n: number) => { const p = planEmailRetry('Resend 500: boom', n, NOW); return p.retry ? p.at.getTime() - NOW.getTime() : null }
    expect([at(0), at(1), at(2), at(3), at(4)]).toEqual([15 * 60_000, 3_600_000, 4 * 3_600_000, 4 * 3_600_000, null])
  })
})

describe('enqueueEmailRetry', () => {
  beforeEach(() => {
    h.inserts = []
    h.insertError = null
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    vi.stubEnv('RESEND_API_KEY', 're_test_synthetic')
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  it('queues a failed send with its exact fields and the first backoff', async () => {
    await enqueueEmailRetry({ ...args, from: 'f@x.ph', replyTo: ['r@x.ph'] }, { ok: false, error: 'Resend 500: boom' })
    expect(h.inserts).toHaveLength(1)
    expect(h.inserts[0]).toMatchObject({ to_email: 'b@x.ph', subject: 's', html: '<p>h</p>', from_email: 'f@x.ph', reply_to: ['r@x.ph'], idempotency_key: 'k:b:1', source: 'admin', kind: 'x.kind' })
  })
  it('does not queue a suppressed result: a throttle or pause drop is deliberate and retrying it would defeat the throttle', async () => {
    await enqueueEmailRetry(args, { ok: false, error: 'Email throttled', suppressed: 'throttled' })
    await enqueueEmailRetry(args, { ok: false, error: 'Email paused', suppressed: 'paused' })
    expect(h.inserts).toEqual([])
  })
  it('does not queue an accepted send, an unlabelled send, an attachment send, or a monthly-quota failure', async () => {
    await enqueueEmailRetry(args, { ok: true })
    await enqueueEmailRetry({ ...args, log: undefined }, { ok: false, error: 'x' })
    await enqueueEmailRetry({ ...args, attachments: [{ filename: 'a.ics', content: 'QQ==' }] }, { ok: false, error: 'x' })
    await enqueueEmailRetry(args, { ok: false, error: 'Resend 429: monthly_quota_exceeded' })
    expect(h.inserts).toEqual([])
  })
  it('does not queue while the email channel is off (re-enabling it later must not flush a stale backlog)', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'false')
    await enqueueEmailRetry(args, { ok: false, error: 'Email notifications disabled by feature flag' })
    expect(h.inserts).toEqual([])
  })
  // R1-B5: a lead alert older than its instant window is never sent (the digest covers it), so a queued copy must not outlive that window.
  it('with a delivery deadline the row expires then, and a retry that would first run at or after it is not queued', async () => {
    const soon = new Date(Date.now() + 60 * 60_000)
    await expect(enqueueEmailRetry(args, { ok: false, error: 'Resend 500: boom' }, { expiresAt: soon })).resolves.toBe(true)
    expect(h.inserts[0]).toMatchObject({ expires_at: soon.toISOString() })
    h.inserts = []
    await expect(enqueueEmailRetry(args, { ok: false, error: 'Resend 500: boom' }, { expiresAt: new Date(Date.now() + 5 * 60_000) })).resolves.toBe(true)
    expect(h.inserts).toEqual([])
  })
  it('never throws: a failed insert (error result or rejection) only logs a constant message', async () => {
    h.insertError = { code: '42P01' }
    await expect(enqueueEmailRetry(args, { ok: false, error: 'x' })).resolves.toBe(false)
    expect(console.error).toHaveBeenCalledWith('[email-retry] enqueue failed', expect.objectContaining({ kind: 'x.kind' }))
  })
})

// #3172: a replay of a keyed notice must find the recipient's queued copy by key prefix; a wrong pattern either misses it (a duplicate email)
// or matches another notice's rows (a recipient never emailed).
describe('recipientsAlreadyQueued', () => {
  beforeEach(() => {
    h.likes = []
    h.queued = []
    h.selectError = null
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('escapes LIKE wildcards in the base (a "_" or "%" in a notice key must not match other keys) and finds only the recipients holding a row', async () => {
    h.queued = [{ idempotency_key: 'doc_201:W1:u1:aaaaaaaaaaaaaaaa', to_email: 'u1@x.ph' }, { idempotency_key: 'doc_201:W1:u22:bbbbbbbbbbbbbbbb', to_email: 'u22@x.ph' }, { idempotency_key: null, to_email: 'u3@x.ph' }]
    const found = await recipientsAlreadyQueued('doc_201:W1', [who('u1'), who('u2'), who('u22')])
    expect(h.likes).toEqual(['doc\\_201:W1:%'])
    expect([...found].sort()).toEqual(['u1', 'u22'])
  })
  it('a key containing a percent sign and a backslash is escaped too', async () => {
    await recipientsAlreadyQueued('a%b\\c', [who('u1')])
    expect(h.likes).toEqual(['a\\%b\\\\c:%'])
  })
  it('a failed read answers "none queued" (the notice is sent as before) and never throws', async () => {
    h.selectError = { message: 'boom' }
    h.queued = [{ idempotency_key: 'k:W1:u1:aaaaaaaaaaaaaaaa', to_email: 'u1@x.ph' }]
    expect((await recipientsAlreadyQueued('k:W1', [who('u1')])).size).toBe(0)
  })
  // R4-B1: a row stored for an address the recipient no longer has is not their copy (the worker drops it: no profile has that address).
  it('a row stored for the recipient\'s old address does not count; one for the current address does', async () => {
    h.queued = [{ idempotency_key: 'k:W1:u1:aaaaaaaaaaaaaaaa', to_email: 'old@x.ph' }, { idempotency_key: 'k:W1:u2:bbbbbbbbbbbbbbbb', to_email: 'u2@x.ph' }]
    expect([...(await recipientsAlreadyQueued('k:W1', [who('u1'), who('u2')]))]).toEqual(['u2'])
  })
})
