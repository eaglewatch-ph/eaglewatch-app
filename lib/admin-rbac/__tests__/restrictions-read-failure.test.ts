import { describe, it, expect, vi, beforeEach } from 'vitest'

// A failed admin_section_restrictions read must NOT become an empty matrix: canViewSection admits every classified
// admin when nothing is restricted, so a swallowed error would open every restricted section (h19). getAdminAccess
// fails closed by throwing instead.

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const CLASSIFIED_ADMIN = {
  id: 'u1', full_name: 'A', email: 'a@x', roles: ['admin'], admin_classifications: ['operations'],
  manager_classifications: [], status: 'active',
}

const read = vi.hoisted(() => ({
  result: { data: null, error: null } as { data: unknown; error: unknown; status?: number },
  profile: null as unknown,
  calls: 0,
}))

vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => ({ id: 'u1' }),
  getMyProfile: async () => read.profile,
  getMyProfileRead: async () => ({ profile: read.profile, readFailed: false }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: async () => { read.calls += 1; return read.result } }),
  }),
}))

import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'

beforeEach(() => {
  read.result = { data: null, error: null }
  read.profile = CLASSIFIED_ADMIN
  read.calls = 0
})

describe('getAdminAccess — restriction read failure', () => {
  it('throws when the restrictions read errors, never returning an unrestricted snapshot', async () => {
    read.result = { data: null, error: { message: 'boom', code: '57014' } }
    await expect(getAdminAccess()).rejects.toThrow('Could not load the admin section restrictions.')
  })

  // A request that never got a response (network drop) comes back from supabase-js as { data: null, error: null, status: 0 } — no error object. It must not read as an empty matrix.
  it.each([
    ['a no-response read (status 0)', { data: null, error: null, status: 0 }],
    ['a non-array payload', { data: {}, error: null, status: 200 }],
  ])('throws on %s, never returning an unrestricted snapshot', async (_label, result) => {
    read.result = result
    await expect(getAdminAccess()).rejects.toThrow('Could not load the admin section restrictions.')
  })

  it('still builds the snapshot when the read succeeds', async () => {
    read.result = {
      data: [{ classification: 'operations', section_key: 'human-resources', restricted_action: 'all' }],
      error: null,
    }
    const access = await getAdminAccess()
    expect(canViewSection(access, 'human-resources')).toBe(false)
    expect(canViewSection(access, 'reports-admin')).toBe(true)
  })

  it('an empty matrix from a successful read is still an empty matrix', async () => {
    read.result = { data: [], error: null }
    expect(canViewSection(await getAdminAccess(), 'human-resources')).toBe(true)
  })

  // #1795: the matrix is only consulted per classification, so a profile with none (guard, SA, supervisor, an admin
  // without a classification) can never get a different answer from it. Such a request must not read it at all, and
  // so must not fail when the read would have errored.
  it.each([
    ['a guard', { roles: ['guard'], admin_classifications: [] }],
    ['a security assistant', { roles: ['sa'], admin_classifications: null }],
    ['an admin with no classification', { roles: ['admin'], admin_classifications: [] }],
  ])('%s skips the read, so a failing read cannot reject the request', async (_label, extra) => {
    read.profile = { ...CLASSIFIED_ADMIN, manager_classifications: [], ...extra }
    read.result = { data: null, error: { message: 'boom', code: '57014' } }
    const access = await getAdminAccess()
    expect(read.calls).toBe(0)
    expect(access?.restrictions.size).toBe(0)
    expect(canViewSection(access, 'human-resources')).toBe(false)
  })

  it('a classified admin still reads the matrix and still fails closed', async () => {
    read.result = { data: null, error: { message: 'boom', code: '57014' } }
    await expect(getAdminAccess()).rejects.toThrow('Could not load the admin section restrictions.')
    expect(read.calls).toBe(1)
  })
})
