import { beforeEach, describe, expect, it, vi } from 'vitest'

// #2932: same guards as the landing route, for the code-request fallback: a failed clicked_at stamp, or an invite no longer valid at the
// re-read right before createUser (R3-B1), must stop before createUser.

const h = vi.hoisted(() => ({
  stampError: null as { message: string } | null,
  lookups: 0,
  reread: null as unknown,
  final: null as unknown,
  createUser: vi.fn(),
  generateLink: vi.fn(),
}))
const INVITE = { id: 'invite-2', employee_id: 'emp-2', sent_to: 'Guard2@Example.invalid', consumed_at: null, expires_at: '2999-01-01T00:00:00Z' }
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: table === 'employees' ? { full_name: 'Juan Test' } : ++h.lookups === 1 ? INVITE : h.lookups === 2 ? h.reread : h.final }) /* invites: 1st token lookup, 2nd re-read before createUser, 3rd final re-read before the code is handed out */ }) }),
      update: () => ({ eq: () => ({ is: async () => ({ error: h.stampError }) }) }),
    }),
    auth: { admin: { createUser: h.createUser, generateLink: h.generateLink } },
  })),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: vi.fn(() => ({ message: 'rate limited' })),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/training/invite-consume', () => ({ consumeTrainingInvite: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

import { sendEmail } from '@/lib/notifications/email'
import { requestTrainingCode } from '../actions'

const call = () => {
  const fd = new FormData()
  fd.set('invite', 'raw-token')
  return requestTrainingCode({}, fd)
}

describe('requestTrainingCode — sign-up audit inputs', () => {
  beforeEach(() => {
    h.stampError = null
    h.lookups = 0
    h.reread = INVITE
    h.final = INVITE
    vi.mocked(sendEmail).mockClear()
    h.createUser.mockReset().mockResolvedValue({ error: null })
    h.generateLink.mockReset().mockResolvedValue({ data: { properties: { email_otp: '123456' } }, error: null })
  })

  it('a failed clicked_at stamp stops before createUser and returns the generic error', async () => {
    h.stampError = { message: 'boom' }
    const res = await call()
    expect(h.createUser).not.toHaveBeenCalled()
    expect(res).toEqual({ error: 'Could not prepare your account. Ask HR for help.' })
  })

  it('an invite deleted after the lookup (re-read finds nothing) stops before createUser', async () => {
    h.reread = null
    const res = await call()
    expect(h.createUser).not.toHaveBeenCalled()
    expect(h.generateLink).not.toHaveBeenCalled()
    expect(res).toEqual({ error: 'Could not prepare your account. Ask HR for help.' })
  })

  it('an invite expired after the lookup stops before createUser', async () => {
    h.reread = { ...INVITE, expires_at: '2000-01-01T00:00:00Z' }
    await call()
    expect(h.createUser).not.toHaveBeenCalled()
  })

  it('an invite revoked after createUser/generateLink (final re-read finds nothing) returns no code and sends no email', async () => {
    h.final = null
    const res = await call()
    expect(h.generateLink).toHaveBeenCalled()
    expect(res).toEqual({ error: 'Could not prepare your account. Ask HR for help.' })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('a still-valid invite creates the user with its id in app_metadata only (server-set, never user_metadata: the label is not client-credited, #2983)', async () => {
    const res = await call()
    expect(res).toEqual({ sent: true })
    expect(h.createUser).toHaveBeenCalledWith({ email: 'guard2@example.invalid', email_confirm: true, app_metadata: { training_invite_id: 'invite-2' } })
  })
})
