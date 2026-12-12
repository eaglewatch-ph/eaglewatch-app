import { describe, it, expect, vi, beforeEach } from 'vitest'

// React's cache() is request-scoped; outside a request it does not memoise, so
// each call below re-reads. Stub it as identity to be explicit.
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const getAuthUser = vi.fn()
const maybeSingle = vi.fn()
const eq = vi.fn(() => ({ maybeSingle }))
const select = vi.fn(() => ({ eq }))
const from = vi.fn(() => ({ select }))
const createAdminClient = vi.fn(() => ({ from }))
vi.mock('@/lib/auth', () => ({ getAuthUser: () => getAuthUser() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => createAdminClient() }))

import { isActiveAccount } from './active'

beforeEach(() => {
  getAuthUser.mockReset(); maybeSingle.mockReset(); eq.mockClear(); select.mockClear(); from.mockClear(); createAdminClient.mockClear()
  getAuthUser.mockResolvedValue({ id: 'u1' })
})

describe('isActiveAccount', () => {
  it('true for status active', async () => {
    maybeSingle.mockResolvedValue({ data: { status: 'active' }, error: null })
    expect(await isActiveAccount()).toBe(true)
  })
  it('false for status pending', async () => {
    maybeSingle.mockResolvedValue({ data: { status: 'pending' }, error: null })
    expect(await isActiveAccount()).toBe(false)
  })
  it('fails closed on no row, a read error, or no signed-in user', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: null })
    expect(await isActiveAccount()).toBe(false)
    maybeSingle.mockResolvedValue({ data: { status: 'active' }, error: { message: 'boom' } })
    expect(await isActiveAccount()).toBe(false)
    getAuthUser.mockResolvedValue(null)
    maybeSingle.mockClear()
    expect(await isActiveAccount()).toBe(false)
    expect(maybeSingle).not.toHaveBeenCalled()
  })
  it('reads profiles by the signed-in user id on the ADMIN client (RLS must not decide)', async () => {
    maybeSingle.mockResolvedValue({ data: { status: 'active' }, error: null })
    await isActiveAccount()
    expect(createAdminClient).toHaveBeenCalledOnce()
    expect(from).toHaveBeenCalledWith('profiles')
    expect(select).toHaveBeenCalledWith('status')
    expect(eq).toHaveBeenCalledWith('id', 'u1')
  })
})
