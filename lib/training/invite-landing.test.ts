import { describe, it, expect } from 'vitest'
import { classifyInvite, mintInviteLink, INVITE_ACCOUNT_EXISTS_TEXT } from './invite-landing'

const NOW = Date.parse('2026-08-17T12:00:00Z')
const future = new Date(NOW + 60_000).toISOString()
const past = new Date(NOW - 60_000).toISOString()

describe('classifyInvite', () => {
  it('is invalid when the invite row is missing', () => {
    expect(classifyInvite(null, NOW)).toBe('invalid')
    expect(classifyInvite(undefined, NOW)).toBe('invalid')
  })
  it('is consumed when consumed_at is set — even if also expired', () => {
    expect(classifyInvite({ consumed_at: past, expires_at: past }, NOW)).toBe('consumed')
    expect(classifyInvite({ consumed_at: past, expires_at: future }, NOW)).toBe('consumed')
  })
  it('is expired when past expires_at', () => {
    expect(classifyInvite({ consumed_at: null, expires_at: past }, NOW)).toBe('expired')
  })
  it('is valid when unconsumed and unexpired', () => {
    expect(classifyInvite({ consumed_at: null, expires_at: future }, NOW)).toBe('valid')
  })
})

// R4-B1 / R4-F1 (#2580, owner decision 2026-11-24): a stranger can pre-register an employee's address with a password of their own (a self
// sign-up: Auth mailed it a confirmation, and it keeps a password). Replacing that password cannot dispossess someone who holds a live
// session on it, so the invite refuses the login before it mints any sign-in link or writes any password. Auth does not expose the
// password, so the self sign-up answer comes from auth_login_is_self_signup (the database marker the link triggers use).
describe('mintInviteLink', () => {
  function fakeAdmin(opts: { exists: boolean; selfSignup?: boolean; createError?: string; checkError?: boolean; checkData?: unknown }) {
    const calls: string[] = []
    const created: unknown[] = []
    const admin = {
      auth: {
        admin: {
          createUser: async (attrs: unknown) => {
            calls.push('createUser')
            created.push(attrs)
            if (opts.createError) return { error: { message: opts.createError } }
            return opts.exists ? { error: { message: 'A user with this email address has already been registered' } } : { error: null }
          },
          generateLink: async () => {
            calls.push('generateLink')
            return { data: { properties: { hashed_token: `h${calls.length}`, email_otp: '123456' } }, error: null }
          },
          // a password write must never happen: any attempt is recorded and shows in the calls assertions below
          updateUserById: async () => {
            calls.push('updateUserById')
            return { error: null }
          },
        },
      },
      rpc: async (fn: string, args: { p_email: string }) => {
        calls.push(`rpc:${fn}:${args.p_email}`)
        if (opts.checkError) return { data: null, error: { message: 'boom' } }
        return { data: 'checkData' in opts ? opts.checkData : (opts.selfSignup ?? false), error: null }
      },
    }
    return { admin, calls, created }
  }
  const EMAIL = 'guard@example.invalid'
  const INVITE_ID = '3f1c9a52-7d0e-4b8a-9c11-2a6e5d4f8b70'

  it('refuses a self sign-up (confirmed or not): fixed refusal, no link minted, no password written', async () => {
    const { admin, calls } = fakeAdmin({ exists: true, selfSignup: true })
    expect(await mintInviteLink(admin as never, EMAIL, INVITE_ID)).toEqual({ ok: false, reason: 'account_exists' })
    expect(calls).toEqual(['createUser', `rpc:auth_login_is_self_signup:${EMAIL}`])
    expect(INVITE_ACCOUNT_EXISTS_TEXT).toBe('An account with this email already exists. Ask an admin to sort it out before using this invite.')
  })
  // an app-created login (an earlier invite or code request, or an admin's createUser: generated password, never mailed) and a verified
  // Google sign-in that took over a mailed sign-up (password cleared) both answer false and must keep working
  it('allows an existing login that is not a self sign-up (app-created, or a Google takeover with its password cleared): one link, no write', async () => {
    const { admin, calls } = fakeAdmin({ exists: true, selfSignup: false })
    expect(await mintInviteLink(admin as never, EMAIL, INVITE_ID)).toEqual({ ok: true, properties: { hashed_token: 'h3', email_otp: '123456' } })
    expect(calls).toEqual(['createUser', `rpc:auth_login_is_self_signup:${EMAIL}`, 'generateLink'])
  })
  it('creates a new login and mints its link without asking about passwords', async () => {
    const { admin, calls } = fakeAdmin({ exists: false })
    expect(await mintInviteLink(admin as never, EMAIL, INVITE_ID)).toEqual({ ok: true, properties: { hashed_token: 'h2', email_otp: '123456' } })
    expect(calls).toEqual(['createUser', 'generateLink'])
  })
  // a failed or odd answer must not hand out a link that would adopt a stranger's login
  it('fails closed when the self sign-up check fails or answers something that is not a boolean: no link', async () => {
    for (const opts of [{ checkError: true }, { checkData: null }, { checkData: 'false' }]) {
      const { admin, calls } = fakeAdmin({ exists: true, ...opts })
      expect(await mintInviteLink(admin as never, EMAIL, INVITE_ID)).toEqual({ ok: false })
      expect(calls).toEqual(['createUser', `rpc:auth_login_is_self_signup:${EMAIL}`])
    }
  })
  it('fails on any other create error', async () => {
    const { admin, calls } = fakeAdmin({ exists: false, createError: 'database down' })
    expect(await mintInviteLink(admin as never, EMAIL, INVITE_ID)).toEqual({ ok: false })
    expect(calls).toEqual(['createUser'])
  })
  // Catches (#2983): createUser sent without the invite id, so the database trigger has nothing to re-check and a revoke that lands between
  // the route's re-read and the insert still yields a linked, active account.
  it('passes the invite id to createUser as app_metadata.training_invite_id', async () => {
    const { admin, created } = fakeAdmin({ exists: false })
    await mintInviteLink(admin as never, EMAIL, INVITE_ID)
    expect(created).toEqual([{ email: EMAIL, email_confirm: true, app_metadata: { training_invite_id: INVITE_ID } }])
  })
  // Catches (#2983): the database refusing a revoked invite (Auth passes the trigger's exception text through) being read as an existing account or
  // surfacing a reason: it must be the same silent { ok: false } as any other failure, with no self-sign-up lookup and no link minted.
  it('maps the insert guard refusal to a plain { ok: false }: no reason, no account lookup, no link', async () => {
    const { admin, calls } = fakeAdmin({ exists: false, createError: 'training invite is not valid' })
    const out = await mintInviteLink(admin as never, EMAIL, INVITE_ID)
    expect(out).toEqual({ ok: false })
    expect(out).not.toHaveProperty('reason')
    expect(calls).toEqual(['createUser'])
  })
})
