// getMyProfileRead: a request that got no answer must read as a FAILED read, never as "no profile".
// Failure caught: a dead connection ({ data: null, error: null, status: 0 }) read as a missing profile makes every gate
// (and the Guard Guide offline route) answer "inactive account", which would wipe a phone's saved guide.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const read = vi.hoisted(() => ({ result: {} as Record<string, unknown> }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getClaims: async () => ({ data: { claims: { sub: 'u1', email: 'u1@example.test' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => read.result }) }) }),
  }),
}))

import { getMyProfileRead } from '../auth'

const ROW = {
  id: 'u1', full_name: 'Test Guard One', email: 'u1@example.test', roles: ['guard'],
  admin_classifications: null, manager_classifications: null, status: 'active',
}

beforeEach(() => {
  read.result = {}
})

describe('getMyProfileRead', () => {
  it('a no-response read (status 0, no error) is readFailed, not "no profile"', async () => {
    read.result = { data: null, error: null, status: 0 }
    expect(await getMyProfileRead()).toEqual({ profile: null, readFailed: true })
  })

  it('a Supabase error is readFailed', async () => {
    read.result = { data: null, error: { message: 'db down', code: '57014' }, status: 500 }
    expect(await getMyProfileRead()).toEqual({ profile: null, readFailed: true })
  })

  it('a real missing profile (status 406, no row) keeps its meaning: no profile, read did not fail', async () => {
    read.result = { data: null, error: null, status: 406 }
    expect(await getMyProfileRead()).toEqual({ profile: null, readFailed: false })
  })

  it('a row still reads normally, and a mock with no status field is unaffected', async () => {
    read.result = { data: ROW, error: null, status: 200 }
    expect((await getMyProfileRead()).profile?.roles).toEqual(['guard'])
    read.result = { data: ROW, error: null }
    expect((await getMyProfileRead()).readFailed).toBe(false)
  })
})
