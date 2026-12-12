import { describe, it, expect, vi, beforeEach } from 'vitest'

const getUser = vi.hoisted(() => vi.fn())
const rpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser }, rpc }),
}))
const addBreadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb }))

import { assertActiveAccount, accountState } from '../active'

beforeEach(() => {
  vi.clearAllMocks()
  getUser.mockResolvedValue({ data: { user: { id: 'u1' } } })
  rpc.mockResolvedValue({ data: true, error: null })
})

describe('assertActiveAccount', () => {
  it('active user ⇒ ok with their id', async () => {
    expect(await assertActiveAccount()).toEqual({ ok: true, userId: 'u1' })
    expect(rpc).toHaveBeenCalledWith('is_active_user')
  })
  it('no session ⇒ refused, RPC never called', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect(await assertActiveAccount()).toMatchObject({ ok: false })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('inactive user (roles still present) ⇒ refused', async () => {
    rpc.mockResolvedValue({ data: false, error: null })
    expect(await assertActiveAccount()).toMatchObject({ ok: false })
  })
  it('RPC error ⇒ refused as UNAVAILABLE (fail closed), with the retry sentence and a breadcrumb', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await assertActiveAccount()).toEqual({ ok: false, error: "Couldn't check your account — try again.", reason: 'unavailable' })
    expect(addBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'account-check', message: 'unavailable' }))
  })
  it('RPC error alongside data:true ⇒ still refused as unavailable (an error is never read as active)', async () => {
    rpc.mockResolvedValue({ data: true, error: { message: 'boom' } })
    expect(await assertActiveAccount()).toMatchObject({ ok: false, reason: 'unavailable' })
  })
  it('a rejected RPC ⇒ unavailable too', async () => {
    rpc.mockRejectedValue(new Error('network'))
    expect(await assertActiveAccount()).toMatchObject({ ok: false, reason: 'unavailable' })
  })
  it('an inactive account keeps its own wording and leaves NO breadcrumb', async () => {
    rpc.mockResolvedValue({ data: false, error: null })
    expect(await assertActiveAccount()).toEqual({ ok: false, error: 'Your account is not active.', reason: 'inactive' })
    expect(addBreadcrumb).not.toHaveBeenCalled()
  })
  it('no session ⇒ signed_out, RPC never called, no breadcrumb', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect(await assertActiveAccount()).toEqual({ ok: false, error: 'Not authenticated.', reason: 'signed_out' })
    expect(rpc).not.toHaveBeenCalled(); expect(addBreadcrumb).not.toHaveBeenCalled()
  })
})

describe('accountState (the shared check, caller client in hand)', () => {
  it('a rejected RPC ⇒ unknown (never throws, never reads as active)', async () => {
    rpc.mockRejectedValue(new Error('network'))
    expect(await accountState({ rpc })).toBe('unknown')
  })
  it('an RPC error ⇒ unknown', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await accountState({ rpc })).toBe('unknown')
  })
  it('only a literal false is inactive; only a literal true is active; anything else is unknown', async () => {
    rpc.mockResolvedValue({ data: false, error: null }); expect(await accountState({ rpc })).toBe('inactive')
    rpc.mockResolvedValue({ data: true, error: null }); expect(await accountState({ rpc })).toBe('active')
    for (const data of [null, undefined, 'true', 1]) {
      rpc.mockResolvedValue({ data, error: null })
      expect(await accountState({ rpc })).toBe('unknown')
    }
  })
})
