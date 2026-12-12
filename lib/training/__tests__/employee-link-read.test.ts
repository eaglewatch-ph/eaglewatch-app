// #2196: a failed employees read must never read as "this admin has no employee row". ensureAdminTrainingProfile would INSERT a
// second (office) employee for an admin who already has one; syncMyEnrollments reaches it through the same lookup.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  link: { employeeId: null as string | null, readFailed: false },
  insert: vi.fn(),
  ensure: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => {
  const client = () => ({ from: () => ({ insert: (...a: unknown[]) => { h.insert(...a); return { select: () => ({ single: async () => ({ data: { id: 'new-office' }, error: null }) }) } } }) })
  return { createAdminClient: client, createAdminClientAs: client }
})
vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => ({ id: 'u1', email: 'a@x.test' }),
  getMyProfile: async () => ({ full_name: 'Synthetic Admin', email: 'a@x.test', roles: ['admin'], status: 'active' }),
  activeRoles: () => ['admin'],
  findEmployeeIdForUser: async () => null,
  findEmployeeIdForUserRead: async () => h.link,
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }) }))
vi.mock('@/lib/training/enroll', () => ({
  enrollInTargetedCurricula: async () => ({ ok: true }),
  enrollmentSyncIsFresh: async () => true,
  stampEnrollmentSync: async () => {},
}))

import { ensureAdminTrainingProfile } from '@/lib/training/office-staff'

beforeEach(() => {
  vi.clearAllMocks()
  h.link = { employeeId: null, readFailed: false }
})

describe('ensureAdminTrainingProfile', () => {
  it('a failed employee-link read returns null and inserts NO office record', async () => {
    h.link = { employeeId: null, readFailed: true }
    expect(await ensureAdminTrainingProfile()).toBeNull()
    expect(h.insert).not.toHaveBeenCalled()
  })
  it('an admin already linked to an employee reuses it (no insert)', async () => {
    h.link = { employeeId: 'emp-1', readFailed: false }
    expect(await ensureAdminTrainingProfile()).toBe('emp-1')
    expect(h.insert).not.toHaveBeenCalled()
  })
  it('a genuine no-link admin still gets an office record', async () => {
    expect(await ensureAdminTrainingProfile()).toBe('new-office')
    expect(h.insert).toHaveBeenCalledTimes(1)
  })
})

describe('syncMyEnrollments', () => {
  it('a failed employee-link read answers "could not verify" and never provisions an office record', async () => {
    h.link = { employeeId: null, readFailed: true }
    const { syncMyEnrollments } = await import('@/lib/training/sync-my-enrollments')
    expect(await syncMyEnrollments()).toEqual({ ok: false, error: 'Could not verify your account right now. Please try again.' })
    expect(h.insert).not.toHaveBeenCalled()
  })
})
