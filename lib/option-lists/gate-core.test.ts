import { describe, it, expect, vi, beforeEach } from 'vitest'

// The shared tail of the managed-list gates: active account -> rate gate (writes only) -> actor id.
const active = vi.fn()
const authUser = vi.fn()
const rate = vi.fn()
vi.mock('./active', () => ({ isActiveAccount: () => active() }))
vi.mock('@/lib/auth', () => ({ getAuthUser: () => authUser() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 5 }),
}))

import { activeAccountGateTail, chargeUserWrite, NOT_ACTIVE_MESSAGE } from './gate-core'

beforeEach(() => {
  active.mockReset().mockResolvedValue(true)
  authUser.mockReset().mockResolvedValue({ id: 'u1' })
  rate.mockReset().mockResolvedValue({ allowed: true })
})

describe('activeAccountGateTail', () => {
  it('a pending account is refused before the user is read or the rate limit charged', async () => {
    active.mockResolvedValue(false)
    expect(await activeAccountGateTail(true)).toEqual({ ok: false, error: NOT_ACTIVE_MESSAGE })
    expect(NOT_ACTIVE_MESSAGE).toBe('Your account is not active.')
    expect(authUser).not.toHaveBeenCalled()
    expect(rate).not.toHaveBeenCalled()
  })
  it('a write is charged one unit against the signed-in user and returns the actor', async () => {
    expect(await activeAccountGateTail(true)).toEqual({ ok: true, actor: 'u1' })
    expect(rate).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1' })
  })
  it('a denied rate limit is a refusal', async () => {
    rate.mockResolvedValue({ allowed: false })
    expect(await activeAccountGateTail(true)).toEqual({ ok: false, error: 'slow down (default_server_action)' })
  })
  it('a write with no signed-in user is refused before the rate limit', async () => {
    authUser.mockResolvedValue(null)
    expect(await activeAccountGateTail(true)).toEqual({ ok: false, error: 'Not authenticated' })
    expect(rate).not.toHaveBeenCalled()
  })
  it('a read is never charged and still returns the actor (null when nobody is signed in)', async () => {
    expect(await activeAccountGateTail(false)).toEqual({ ok: true, actor: 'u1' })
    authUser.mockResolvedValue(null)
    expect(await activeAccountGateTail(false)).toEqual({ ok: true, actor: null })
    expect(rate).not.toHaveBeenCalled()
  })
})

describe('chargeUserWrite', () => {
  it('charges one unit of default_server_action against the user', async () => {
    expect(await chargeUserWrite({ id: 'u1' })).toEqual({ ok: true })
    expect(rate).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1' })
  })
  it('a denied limit is the rate-limit copy', async () => {
    rate.mockResolvedValue({ allowed: false })
    expect(await chargeUserWrite({ id: 'u1' })).toEqual({ ok: false, error: 'slow down (default_server_action)' })
  })
  it('no user is refused before the rate limit', async () => {
    expect(await chargeUserWrite(null)).toEqual({ ok: false, error: 'Not authenticated' })
    expect(rate).not.toHaveBeenCalled()
  })
})
