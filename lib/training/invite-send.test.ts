// lib/training/invite-send.test.ts
// sendTrainingInviteEmail's { error } reaches the admin invite toast: a raw Postgres message must not.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

let insertError: { code?: string; message: string } | null = null
type CountReply = { count: number | null; error: { message: string } | null; status: number }
const counted: CountReply = { count: 7, error: null, status: 200 }
let clickedReply = counted
/** A head-count query: `.or()` is only on the clicked count, so one of the four can be answered apart. */
function countQuery(reply: () => CountReply) {
  const q = {
    or: () => countQuery(() => clickedReply), not: () => q, is: () => q, lt: () => q,
    then: (resolve: (value: CountReply) => unknown) => Promise.resolve(reply()).then(resolve),
  }
  return q
}
const sendEmail = vi.hoisted(() => vi.fn(async (): Promise<{ ok: boolean; error?: string; suppressed?: string }> => ({ ok: true })))
const inserted = vi.hoisted(() => vi.fn())
const expired = vi.hoisted(() => vi.fn())

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({
    insert: async (row: unknown) => { inserted(row); return { error: insertError } },
    update: (patch: unknown) => ({ eq: async (column: string, value: unknown) => { expired(patch, column, value); return { error: null } } }),
    select: () => countQuery(() => counted),
  }) }),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))

import { sendTrainingInviteEmail } from './invite-send'
import { getInviteFunnel } from './invite-funnel'

const opts = { employeeId: 'emp1', email: 'guard@example.test', guardName: 'Test Guard', invitedBy: 'u1' }

beforeEach(() => {
  insertError = null
  clickedReply = counted
  sendEmail.mockClear()
  inserted.mockClear()
  expired.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('sendTrainingInviteEmail — insert error text', () => {
  it('replaces a raw Postgres error with the fixed fallback, logs it, and sends nothing', async () => {
    insertError = { code: '23505', message: 'duplicate key value violates unique constraint "training_invites_token_hash_key"' }
    expect(await sendTrainingInviteEmail(opts)).toEqual({ ok: false, error: 'Could not record the invite. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[training-invite] invite insert failed', { employeeId: 'emp1', error: insertError })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('a P0001 business message still passes through', async () => {
    insertError = { code: 'P0001', message: 'This guard already has an active invite.' }
    expect(await sendTrainingInviteEmail(opts)).toEqual({ ok: false, error: 'This guard already has an active invite.' })
  })

  it('success still emails the guard', async () => {
    const r = await sendTrainingInviteEmail(opts)
    expect(r.ok).toBe(true)
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })
})

describe('sendTrainingInviteEmail — the e-mail did not go', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  // The failure caught: a held or refused send leaves a live row, so the person reads "Invited, waiting" for 7 days.
  it.each([
    ['held by the daily reserve', { ok: false, error: 'Email held: daily limit reserved for important email', suppressed: 'daily_reserve' }],
    ['refused by the provider', { ok: false, error: 'Resend 422: invalid recipient' }],
  ])('expires only its own row when the send is %s', async (_what, reply) => {
    vi.stubEnv('NODE_ENV', 'production')
    sendEmail.mockResolvedValueOnce(reply)
    const r = await sendTrainingInviteEmail(opts)
    expect(r).toMatchObject({ ok: false, error: reply.error })
    expect(r.indeterminate).toBeFalsy()
    const [patch, column, value] = expired.mock.calls[0]
    expect([column, value]).toEqual(['token_hash', inserted.mock.calls[0][0].token_hash])
    expect(Date.parse((patch as { expires_at: string }).expires_at)).toBeLessThanOrEqual(Date.now())
  })

  // The failure caught: a lost reply kills the link in an e-mail that was in fact delivered.
  it.each([
    'This operation was aborted',
    'Resend 503: request rejected',
  ])('keeps the link when nobody knows whether the e-mail went (%s)', async (error) => {
    vi.stubEnv('NODE_ENV', 'production')
    sendEmail.mockResolvedValueOnce({ ok: false, error })
    // Marked unknown, so the screens do not call it "Failed" (#634).
    expect(await sendTrainingInviteEmail(opts)).toMatchObject({ ok: false, indeterminate: true })
    expect(expired).not.toHaveBeenCalled()
  })
})

describe('getInviteFunnel', () => {
  it('returns the four counts', async () => {
    expect(await getInviteFunnel()).toEqual({ sent: 7, clicked: 7, linked: 7, expiredUnclicked: 7 })
  })

  // The failure caught: one lost count showed as "0 clicked (0%)" beside the real sent figure.
  it.each([
    ['an error', { count: null, error: { message: 'boom' }, status: 500 }],
    ['no reply from the server', { count: null, error: null, status: 0 }],
  ])('rejects when a count comes back as %s', async (_what, reply) => {
    clickedReply = reply
    await expect(getInviteFunnel()).rejects.toThrow('invite figures')
  })
})
