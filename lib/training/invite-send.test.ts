// lib/training/invite-send.test.ts
// sendTrainingInviteEmail's { error } reaches the admin invite toast: a raw Postgres message must not.
import { describe, it, expect, vi, beforeEach } from 'vitest'

let insertError: { code?: string; message: string } | null = null
const sendEmail = vi.hoisted(() => vi.fn(async () => ({ ok: true })))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ insert: async () => ({ error: insertError }) }) }),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))

import { sendTrainingInviteEmail } from './invite-send'

const opts = { employeeId: 'emp1', email: 'guard@example.test', guardName: 'Test Guard', invitedBy: 'u1' }

beforeEach(() => {
  insertError = null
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
