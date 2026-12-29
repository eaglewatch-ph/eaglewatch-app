// lib/training/invite-send.test.ts
// sendTrainingInviteEmail's { error } reaches the admin invite toast: a raw Postgres message must not.
import { describe, it, expect, vi, beforeEach } from 'vitest'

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
const sendEmail = vi.hoisted(() => vi.fn(async () => ({ ok: true })))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ insert: async () => ({ error: insertError }), select: () => countQuery(() => counted) }) }),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))

import { sendTrainingInviteEmail } from './invite-send'
import { getInviteFunnel } from './invite-funnel'

const opts = { employeeId: 'emp1', email: 'guard@example.test', guardName: 'Test Guard', invitedBy: 'u1' }

beforeEach(() => {
  insertError = null
  clickedReply = counted
  sendEmail.mockClear()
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
