import { describe, it, expect, vi, beforeEach } from 'vitest'

// The DMC roster actions gate on the caller's own profile roles. A deactivated / pending / rejected profile keeps its
// stored roles, so it must be refused exactly like a role-less user ('Forbidden.'), and an active one is unchanged.

const state = vi.hoisted(() => ({ roles: ['admin'] as string[], status: 'active' }))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/dmc/roster-scope', () => ({ rosterScope: vi.fn(async () => 'all') }))
// A closed period is the first thing an admitted caller meets after the role gate: it proves the gate let them through.
vi.mock('@/lib/dtr-scope', () => ({ periodLockMessage: vi.fn(() => null), periodLockState: vi.fn(async () => 'closed') }))
vi.mock('@/lib/dmc/dar-site-guard', () => ({ darWholePeriodRefusal: vi.fn(async () => null) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) q[m] = () => q
      q.single = async () => ({ data: { roles: state.roles, status: state.status }, error: null })
      return q
    },
  }),
}))

import { addGuardToDmc } from '@/lib/dmc-add-guard'

const CLOSED = 'Payroll period is closed — cannot add a guard to a locked DMC.'

describe('addGuardToDmc role gate', () => {
  beforeEach(() => { state.roles = ['admin']; state.status = 'active' })

  it('an active admin passes the role gate (stopped later by the closed period)', async () => {
    expect(await addGuardToDmc('det-1', 'g-1', '2026-06-01', '2026-06-15')).toEqual({ error: CLOSED })
  })
  it.each([['inactive'], ['pending'], ['rejected']])('a %s profile that still stores admin / supervisor / sa roles is refused like a role-less user', async (status) => {
    for (const roles of [['admin'], ['super_admin'], ['department_manager'], ['supervisor'], ['sa']]) {
      state.roles = roles; state.status = status
      expect(await addGuardToDmc('det-1', 'g-1', '2026-06-01', '2026-06-15')).toEqual({ error: 'Forbidden.' })
    }
    state.roles = []; state.status = 'active'
    expect(await addGuardToDmc('det-1', 'g-1', '2026-06-01', '2026-06-15')).toEqual({ error: 'Forbidden.' })
  })
})
