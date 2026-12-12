// deleteOtherActivity / updateOtherActivity are admin-only through requireAdmin(),
// which is isAdminRole (admin | super_admin | department_manager). A caller whose
// roles carry ONLY department_manager or super_admin (no injected legacy 'admin')
// must pass; SAs and supervisors are still refused with 'Admin only.'
import { describe, it, expect, vi, beforeEach } from 'vitest'

let roles: string[] = []
const writes: string[] = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireUser: vi.fn(), findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: vi.fn(() => ({ message: 'slow down' })),
}))
vi.mock('@/lib/supabase/idempotency', () => ({ isDuplicateClientSubmission: vi.fn(() => false) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { roles, status: 'active' }, error: null }) }) }) }
      }
      return {
        delete: () => ({ eq: async () => { writes.push('delete'); return { error: null } } }),
        update: () => ({ eq: async () => { writes.push('update'); return { error: null } } }),
      }
    },
  }),
}))

import { deleteOtherActivity, updateOtherActivity } from '../actions'

function editFd() {
  const f = new FormData()
  f.set('category', 'cctv_review')
  f.set('activity_date', '2026-10-06')
  f.set('time_in', '08:00')
  f.set('time_out', '09:00')
  return f
}

beforeEach(() => { roles = []; writes.length = 0 })

describe('Other Activities admin-only actions — admin tier without the legacy admin role', () => {
  it.each([
    ['department_manager only', ['department_manager']],
    ['super_admin only', ['super_admin']],
  ])('%s: may delete an activity', async (_n, r) => {
    roles = r
    expect(await deleteOtherActivity('a1')).toEqual({})
    expect(writes).toEqual(['delete'])
  })

  it.each([
    ['department_manager only', ['department_manager']],
    ['super_admin only', ['super_admin']],
  ])('%s: may edit an activity', async (_n, r) => {
    roles = r
    // success ends in redirect() (mocked no-op): no error object comes back
    expect((await updateOtherActivity('a1', {}, editFd()))?.error).toBeUndefined()
    expect(writes).toEqual(['update'])
  })

  it.each([
    ['sa', ['sa']],
    ['supervisor', ['supervisor']],
  ])('a %s is refused for delete and edit', async (_n, r) => {
    roles = r
    expect(await deleteOtherActivity('a1')).toEqual({ error: 'Admin only.' })
    expect(await updateOtherActivity('a1', {}, editFd())).toEqual({ error: 'Admin only.' })
    expect(writes).toEqual([])
  })
})
