import { beforeEach, describe, expect, it, vi } from 'vitest'

// #2932: the landing route stops before createUser when the clicked_at stamp fails (R2-B2) or when the invite is no longer valid at a
// re-read right before createUser (R3-B1: a stamp on a deleted invite matches zero rows with no error).
// Failures caught: createUser + a magic link for the cached address of an invite deleted/revoked/consumed/expired after the lookup.

const h = vi.hoisted(() => ({
  stampError: null as { message: string } | null,
  lookups: 0,
  reread: null as unknown,
  final: null as unknown,
  createUser: vi.fn(),
  generateLink: vi.fn(),
}))
const INVITE = { id: 'invite-1', employee_id: 'emp-1', sent_to: ' Guard@Example.invalid ', consumed_at: null, expires_at: '2999-01-01T00:00:00Z' }
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: ++h.lookups === 1 ? INVITE : h.lookups === 2 ? h.reread : h.final }) /* 1st: token lookup, 2nd: re-read before createUser, 3rd: final re-read before the link is handed out */ }) }),
      update: () => ({ eq: () => ({ is: async () => ({ error: h.stampError }) }) }),
    }),
    auth: { admin: { createUser: h.createUser, generateLink: h.generateLink } },
  })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })) }))

import { GET } from '../route'

const call = () => GET(new Request('https://app.invalid/auth/training-invite?invite=raw-token'))

describe('training-invite landing route — sign-up audit inputs', () => {
  beforeEach(() => {
    h.stampError = null
    h.lookups = 0
    h.reread = INVITE
    h.final = INVITE
    h.createUser.mockReset().mockResolvedValue({ error: null })
    h.generateLink.mockReset().mockResolvedValue({ data: { properties: { hashed_token: 'hash-1' } }, error: null })
  })

  it('a failed clicked_at stamp stops before createUser and shows the error page', async () => {
    h.stampError = { message: 'boom' }
    const res = await call()
    expect(h.createUser).not.toHaveBeenCalled()
    expect(res.headers.get('location')).toContain('state=error')
  })

  it('an invite deleted after the lookup (re-read finds nothing) stops before createUser', async () => {
    h.reread = null
    const res = await call()
    expect(h.createUser).not.toHaveBeenCalled()
    expect(h.generateLink).not.toHaveBeenCalled()
    expect(res.headers.get('location')).toContain('state=error')
  })

  it('an invite consumed after the lookup stops before createUser', async () => {
    h.reread = { ...INVITE, consumed_at: '2026-12-03T00:00:00Z' }
    await call()
    expect(h.createUser).not.toHaveBeenCalled()
  })

  it('an invite revoked after createUser/generateLink (final re-read finds nothing) hands out no token_hash redirect', async () => {
    h.final = null
    const res = await call()
    expect(h.generateLink).toHaveBeenCalled()
    expect(res.headers.get('location')).toContain('state=error')
    expect(res.headers.get('location')).not.toContain('token_hash')
  })

  it('a still-valid invite creates the user with its id in app_metadata only (server-set, never user_metadata: the label is not client-credited, #2983)', async () => {
    await call()
    expect(h.createUser).toHaveBeenCalledWith({ email: 'guard@example.invalid', email_confirm: true, app_metadata: { training_invite_id: 'invite-1' } })
  })

  // Catches (#2983): the database refusing the insert of a just-revoked invite (Auth passes the trigger's exception text through) being shown as "an account already
  // exists", or any link being handed out.
  it('a createUser refused by the insert guard shows the generic error page: not account_exists, no link', async () => {
    h.createUser.mockResolvedValue({ error: { message: 'training invite is not valid' } })
    const res = await call()
    expect(res.headers.get('location')).toContain('state=error')
    expect(res.headers.get('location')).not.toContain('token_hash')
    expect(h.generateLink).not.toHaveBeenCalled()
  })
})
